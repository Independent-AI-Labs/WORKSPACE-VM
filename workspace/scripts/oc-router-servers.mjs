// Starts, watches, replaces and stops the OpenCode servers of one database.
import { spawn } from 'node:child_process'
import { closeSync, openSync, statSync } from 'node:fs'
import path from 'node:path'
import { SessionContexts, withContext } from './oc-context.mjs'
import { applyPolicy, loadPolicy, policyViolations } from './oc-policy.mjs'
import { Liveness, StartBackoff, Unavailable, bounded, envMs } from './oc-process.mjs'
import { EventHub } from './oc-router-events.mjs'
import {
  contextFile,
  dbFileKey,
  readServers,
  registryFile,
  serverRuns,
  stopServer,
  writeServers,
} from './oc-router-files.mjs'
import { fetchJson, health, serverAuthorization, sleep, withFreePort } from './oc-router-http.mjs'

const POLICY_CHECK_TIMEOUT_MS = 60_000
const VALIDATE_TIMEOUT_MS = 10_000
const START_RETRY_MS = 150
const OWNER_IDLE_REAP_MS = 30 * 60 * 1000
const OWNER_MIN_LIFETIME_MS = 2 * 60 * 1000
// OpenCode reports this on every prompt after an abort interrupted its first load.
const BROKEN_LOAD_MESSAGE = 'All fibers interrupted without error'

function saved(entry) {
  const { reset, ...data } = entry
  return data
}

function isBusy(statuses) {
  return Object.values(statuses).some((s) => s?.type === 'busy' || s?.type === 'retry')
}

function isStatusReply(reply) {
  return reply.status === 200 && reply.parsed && typeof reply.parsed === 'object' && !Array.isArray(reply.parsed)
}

/** Asks a new server which permissions are really in force, because project config can add rules. */
async function verifyPolicy(port, directory, policy) {
  const headers = serverAuthorization()
  const url = `http://127.0.0.1:${port}/agent?directory=${encodeURIComponent(directory)}`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(POLICY_CHECK_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`policy check on port ${port} returned HTTP ${res.status}`)
  const names = policyViolations(await res.json(), policy)
  if (names.length > 0) {
    throw new Error(`policy forbids subagents, but these agents in ${directory} can start them: ${names.join(', ')}`)
  }
}

export class ServerPool {
  constructor({ db, opencode, dir, policyFile, log, onPayload }) {
    this.db = db
    this.opencode = opencode
    this.dir = dir
    this.policyFile = policyFile
    this.log = log
    this.stuckMs = envMs('OC_ROUTER_STUCK_MS', 180_000)
    this.startWaitMs = envMs('OC_ROUTER_START_WAIT_MS', 20_000)
    this.liveness = new Liveness({
      stuckMs: this.stuckMs,
      check: (entry, timeoutMs) => health(entry.port, timeoutMs),
      stop: stopServer,
      log,
    })
    this.backoff = new StartBackoff()
    this.contexts = new SessionContexts(contextFile(dir, db))
    this.owners = new Map()
    this.control = undefined
    // Servers that are starting or stopping. They are saved, so a crash never leaks them.
    this.unassigned = new Set()
    this.lastUsed = new Map()
    this.ownerTasks = new Map()
    this.controlTask = undefined
    this.events = new EventHub(log, (payload, sessionID) => {
      if (sessionID) this.trackLoad(sessionID, payload)
      onPayload(payload, sessionID)
    })
  }

  /** Takes over the servers of an earlier router for this database. */
  async load() {
    const { owners, control, starting } = readServers(this.dir, this.db)
    await Promise.all(starting.filter(serverRuns).map(stopServer))
    for (const [sessionID, entry] of Object.entries(owners)) {
      if (!serverRuns(entry)) continue
      // Owners saved by an older router have no turnStarted. They count as loaded.
      this.owners.set(sessionID, { ...entry, turnStarted: entry.turnStarted ?? true })
      // The last use is not stored, so a new router gives each owner a full idle period.
      this.lastUsed.set(sessionID, Date.now())
      this.events.attach(`owner:${sessionID}`, entry.port, sessionID)
    }
    if (serverRuns(control)) {
      this.control = control
      this.events.attach('control', control.port)
    }
    this.save()
  }

  save() {
    writeServers(this.dir, this.db, {
      owners: Object.fromEntries([...this.owners].map(([sessionID, entry]) => [sessionID, saved(entry)])),
      control: this.control && saved(this.control),
      starting: [...this.unassigned].map(saved),
    })
  }

  startTimers() {
    this.liveness.watch(() => [...this.owners.values(), this.control].filter(Boolean))
    setInterval(() => this.reap(), 60_000).unref()
  }

  /** Stops a server in the background. It stays in the saved file until it is gone. */
  retire(entry) {
    this.unassigned.add(entry)
    this.save()
    stopServer(entry)
      .then(() => {
        this.unassigned.delete(entry)
        this.save()
      })
      .catch((err) => this.log(`stop failed pid=${entry.pid}: ${err.message}`))
  }

  /** The new server stays in `unassigned` until the caller has given it a role and saved. */
  spawnServer(cwd, sessionEnv, context) {
    return withFreePort((port) => this.startServer(port, cwd, sessionEnv, context))
  }

  async startServer(port, cwd, sessionEnv, context) {
    const policy = loadPolicy(this.policyFile)
    const isDirectory = cwd && statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
    const cwdPath = isDirectory ? cwd : process.cwd()
    const fd = openSync(path.join(this.dir, `oc-serve-${dbFileKey(this.db)}-${port}.log`), 'a', 0o600)
    // A router started from a session's shell inherits these, but only owners may have them.
    const { OC_ROUTER_REGISTRY, OC_ROUTER_SESSION, ...inherited } = process.env
    const child = spawn(this.opencode, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: cwdPath,
      env: applyPolicy(withContext({ ...inherited, ...sessionEnv, OPENCODE_DB: this.db }, context), policy),
      detached: true,
      stdio: ['ignore', fd, fd],
    })
    closeSync(fd)
    let failure
    // A failed spawn is only reported as an event, and an unhandled one stops the router.
    child.on('error', (err) => {
      failure ??= new Error(`cannot start ${this.opencode}: ${err.message}`)
    })
    child.on('exit', (code, signal) => {
      const error = new Error(`opencode serve on port ${port} exited (${signal ?? code})`)
      failure ??= Object.assign(error, { exited: true })
    })
    child.unref()
    const entry = { pid: child.pid, port, policyVersion: policy.version }
    if (child.pid) {
      this.unassigned.add(entry)
      this.save()
    }
    try {
      const deadline = performance.now() + this.stuckMs
      while (!(await health(port))) {
        if (failure) throw failure
        if (performance.now() >= deadline) throw new Error(`opencode serve did not become healthy on port ${port}`)
        await sleep(START_RETRY_MS)
      }
      await verifyPolicy(port, cwdPath, policy)
      if (failure) throw failure
    } catch (err) {
      if (child.pid) this.retire(entry)
      throw failure ?? err
    }
    return entry
  }

  async ensureControl() {
    if (!this.controlTask) {
      this.controlTask = this.findOrStartControl().finally(() => {
        this.controlTask = undefined
      })
      this.controlTask.catch((err) => this.log(`control unavailable: ${err.message}`))
    }
    return bounded(this.controlTask, 'the control role', this.startWaitMs)
  }

  async findOrStartControl() {
    const previous = this.control
    const current = previous?.policyVersion === loadPolicy(this.policyFile).version
    if (current && (await this.liveness.isLive('the control role', previous))) return previous
    const entry = await this.backoff.run('control', () => this.spawnServer())
    this.control = entry
    this.unassigned.delete(entry)
    this.save()
    this.events.detach('control')
    this.events.attach('control', entry.port)
    if (previous) this.retire(previous)
    return entry
  }

  trackOwnerTask(sessionID, task) {
    const tracked = task.finally(() => this.ownerTasks.delete(sessionID))
    this.ownerTasks.set(sessionID, tracked)
    tracked.catch((err) => this.log(`owner unavailable session=${sessionID}: ${err.message}`))
    return tracked
  }

  /** One start per session at a time, so that parallel requests always share one owner. */
  async ensureOwner(sessionID, directory, validateSession = false) {
    await this.owners.get(sessionID)?.reset
    const task =
      this.ownerTasks.get(sessionID) ??
      this.trackOwnerTask(sessionID, this.findOrStartOwner(sessionID, directory, validateSession))
    return bounded(task, `session ${sessionID}`, this.startWaitMs)
  }

  /**
   * Restarts the idle owner of one session. Requests that arrive meanwhile wait for the new owner.
   * Returns false when the owner is busy. It is kept then, and beforeStart does not run.
   */
  async restartOwner(sessionID, directory, reason, sessionEnv, beforeStart = () => {}) {
    const previous = this.owners.get(sessionID)
    const restart = async () => {
      if (previous) {
        this.queueReset(sessionID, previous, reason)
        await previous.reset
        if (this.owners.get(sessionID) === previous) return previous
      }
      beforeStart()
      return this.findOrStartOwner(sessionID, directory, true, sessionEnv)
    }
    return (await this.trackOwnerTask(sessionID, restart())) !== previous
  }

  async ownerSettled(sessionID) {
    while (this.ownerTasks.has(sessionID)) await this.ownerTasks.get(sessionID)
  }

  /** The moderator reads the replay request from its environment when it loads. */
  async runModerator(sessionID, directory, force) {
    await this.ownerSettled(sessionID)
    const sessionEnv = { AGENTCI_RUN_MOD: '1', AGENTCI_RUN_MOD_SESSION: sessionID }
    if (force) sessionEnv.AGENTCI_RUN_MOD_FORCE = '1'
    return this.restartOwner(sessionID, directory, 'moderator replay requested', sessionEnv)
  }

  /** A session without a server has nothing to reboot. Its next request starts a new one. */
  async rebootOwner(sessionID, directory) {
    await this.ownerSettled(sessionID)
    if (!this.owners.has(sessionID)) return true
    return this.restartOwner(sessionID, directory, 'reboot requested')
  }

  /** OpenCode reads context limits only when it starts. */
  async setContext(sessionID, directory, config) {
    await this.ownerSettled(sessionID)
    const before = this.contexts.get(sessionID)
    const wanted = this.contexts.merged(sessionID, config)
    if (this.owners.get(sessionID)?.context === JSON.stringify(wanted)) return true
    const save = () => this.contexts.set(sessionID, wanted)
    try {
      return await this.restartOwner(sessionID, directory, 'context size changed', undefined, save)
    } catch (err) {
      this.contexts.set(sessionID, before)
      throw err
    }
  }

  async findOrStartOwner(sessionID, directory, validateSession, sessionEnv) {
    const existing = this.owners.get(sessionID)
    if (existing && (await this.liveness.isLive(`session ${sessionID}`, existing))) {
      this.lastUsed.set(sessionID, Date.now())
      this.log(`load owner-reuse session=${sessionID} pid=${existing.pid} port=${existing.port}`)
      return existing
    }
    if (existing) this.dropOwner(sessionID, existing)
    const sessionDirectory = validateSession ? await this.findDirectory(sessionID, directory) : directory
    const began = Date.now()
    this.log(`load owner-spawn-start session=${sessionID} directory=${directory ?? ''}`)
    const limits = this.contexts.get(sessionID)
    const context = this.contexts.key(sessionID)
    // The todo timer runs in owners only, and finds the router's current port in the registry.
    const timerEnv = { OC_ROUTER_REGISTRY: registryFile(this.dir), OC_ROUTER_SESSION: sessionID }
    const ownerEnv = { ...sessionEnv, ...timerEnv }
    const entry = await this.backoff.run(sessionID, () => this.spawnServer(sessionDirectory, ownerEnv, limits))
    const place = { directory: directory ?? '', sessionDirectory }
    const owner = { ...entry, ...place, context, startedAt: Date.now(), turnStarted: false }
    this.owners.set(sessionID, owner)
    this.unassigned.delete(entry)
    this.lastUsed.set(sessionID, Date.now())
    this.save()
    this.events.attach(`owner:${sessionID}`, owner.port, sessionID)
    this.log(`load owner-spawn-ready session=${sessionID} pid=${owner.pid} port=${owner.port} ms=${Date.now() - began}`)
    return owner
  }

  /** Fails when the session does not exist, so that no server is started for it. */
  async findDirectory(sessionID, directory) {
    const control = await this.ensureControl()
    const search = directory ? `?directory=${encodeURIComponent(directory)}` : ''
    const target = `/session/${encodeURIComponent(sessionID)}${search}`
    const check = await fetchJson(control.port, target, 'GET', undefined, VALIDATE_TIMEOUT_MS)
    this.log(`load validate session=${sessionID} status=${check.status}`)
    if (check.status === 404) {
      throw Object.assign(new Error(`session not found: ${sessionID}`), { response: check })
    }
    if (check.status === 502) throw new Unavailable(`the control server (pid ${control.pid}) did not answer`)
    return typeof check.parsed?.directory === 'string' ? check.parsed.directory : directory
  }

  dropOwner(sessionID, owner) {
    if (this.owners.get(sessionID) !== owner) return
    this.owners.delete(sessionID)
    this.lastUsed.delete(sessionID)
    this.events.detach(`owner:${sessionID}`)
    this.save()
  }

  stopOwner(sessionID, owner) {
    this.unassigned.add(owner)
    this.dropOwner(sessionID, owner)
    this.retire(owner)
  }

  /**
   * OpenCode reports status per directory, and an owner may have started in another one.
   * A failed lookup is returned as it is, so callers never mistake it for an idle session.
   */
  async ownerStatus(sessionID, owner) {
    if (!owner.sessionDirectory) {
      const session = await fetchJson(owner.port, `/session/${encodeURIComponent(sessionID)}`)
      if (typeof session.parsed?.directory === 'string') {
        owner.sessionDirectory = session.parsed.directory
        if (this.owners.get(sessionID) === owner) this.save()
      } else if (session.status !== 404) {
        this.log(`directory lookup failed session=${sessionID} status=${session.status}`)
        return { status: 502, parsed: undefined }
      }
    }
    const search = owner.sessionDirectory ? `?directory=${encodeURIComponent(owner.sessionDirectory)}` : ''
    return fetchJson(owner.port, `/session/status${search}`)
  }

  async aggregateStatus() {
    const control = await this.ensureControl()
    const results = await Promise.all([
      fetchJson(control.port, '/session/status'),
      ...[...this.owners].map(([sessionID, owner]) => this.ownerStatus(sessionID, owner)),
    ])
    return Object.assign({}, ...results.filter(isStatusReply).map((reply) => reply.parsed))
  }

  /** A started model step proves that the owner finished loading. */
  trackLoad(sessionID, payload) {
    const owner = this.owners.get(sessionID)
    if (!owner) return
    if (payload.type === 'message.part.updated' && payload.properties?.part?.type === 'step-start') {
      if (owner.turnStarted) return
      owner.turnStarted = true
      this.save()
      return
    }
    if (payload.type !== 'session.error' || owner.reset) return
    const message = payload.properties?.error?.data?.message
    if (typeof message === 'string' && message.includes(BROKEN_LOAD_MESSAGE)) {
      this.queueReset(sessionID, owner, 'broken load reported')
    }
  }

  /**
   * An abort during the first load can leave OpenCode failing every later prompt. Disposing
   * the instance does not always repair it, so the idle owner is stopped and the next request
   * starts a new one. ensureOwner waits for this.
   */
  queueReset(sessionID, owner, reason, after) {
    const task = this.resetOwner(sessionID, owner, reason, Promise.all([owner.reset, after]))
      .catch((err) => this.log(`reset failed session=${sessionID}: ${err?.message ?? err}`))
      .finally(() => {
        if (owner.reset === task) owner.reset = undefined
      })
    owner.reset = task
  }

  /** Work must not start under old rules. A busy owner is kept and replaced at a later prompt. */
  replaceOutdatedOwner(sessionID) {
    const owner = this.owners.get(sessionID)
    if (!owner || owner.policyVersion === loadPolicy(this.policyFile).version) return
    this.queueReset(sessionID, owner, 'policy changed since this owner started')
  }

  async resetOwner(sessionID, owner, reason, after) {
    await after
    await this.stopIdleOwner(sessionID, owner, `reset (${reason})`)
  }

  /** Any running session counts as busy, because subagents run in the same owner. */
  async stopIdleOwner(sessionID, owner, action) {
    const status = await this.ownerStatus(sessionID, owner)
    if (!isStatusReply(status)) {
      this.log(`${action} skipped session=${sessionID}: status check failed (${status.status})`)
      return
    }
    if (isBusy(status.parsed)) {
      this.log(`${action} skipped session=${sessionID}: owner is busy`)
      return
    }
    if (this.owners.get(sessionID) !== owner) return
    this.log(`${action} session=${sessionID} pid=${owner.pid}`)
    this.stopOwner(sessionID, owner)
  }

  reap() {
    const now = Date.now()
    for (const [sessionID, owner] of [...this.owners]) {
      if (!serverRuns(owner)) {
        this.dropOwner(sessionID, owner)
        continue
      }
      const last = this.lastUsed.get(sessionID) ?? owner.startedAt
      if (now - owner.startedAt < OWNER_MIN_LIFETIME_MS || now - last < OWNER_IDLE_REAP_MS) continue
      this.stopIdleOwner(sessionID, owner, 'reap').catch((err) =>
        this.log(`reap failed session=${sessionID}: ${err.message}`),
      )
    }
  }

  /** The stop command waits for these servers and kills any that ignore the signal. */
  signalAll() {
    for (const entry of [...this.owners.values(), this.control, ...this.unassigned]) {
      if (!serverRuns(entry)) continue
      try {
        process.kill(entry.pid, 'SIGTERM')
      } catch (err) {
        if (err.code !== 'ESRCH') this.log(`shutdown failed for ${entry.pid}: ${err.message}`)
      }
    }
  }
}
