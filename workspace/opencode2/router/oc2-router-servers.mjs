// Starts, watches, replaces and stops the OpenCode 2 servers of one database.
import { request as httpRequest } from "node:http"
import { join } from "node:path"
import { SessionContexts } from "../../scripts/oc-context.mjs"
import {
  Liveness,
  StartBackoff,
  acquireLock,
  authHeaders,
  bounded,
  checkServer,
  envMs,
  errorText,
  freePort,
  log,
  passwordFor,
  pidAlive,
  readJson,
  runsCommand,
  runtimeBase,
  signalPid,
  terminate,
  waitUntilHealthy,
  waitUntilSettled,
  writeJsonAtomic,
} from "./oc2-router-lib.mjs"
import { currentPolicy, LOCK_TIMEOUT_MS, serverEnv, spawnLogged } from "./oc2-router-start.mjs"
import { START_TIMEOUT_MS, waitForPolicy } from "./oc2-router-start.mjs"

function serverRuns(entry) {
  return Boolean(entry) && runsCommand(entry.pid, ["serve", "--port", String(entry.port)])
}

export class ServerPool {
  constructor({ home, db, binary }) {
    Object.assign(this, { home, db, binary })
    this.dir = runtimeBase(home)
    this.password = passwordFor(home)
    this.stuckMs = envMs("OC2_ROUTER_STUCK_MS", 180_000)
    this.startWaitMs = envMs("OC2_ROUTER_START_WAIT_MS", 20_000)
    this.liveness = new Liveness({
      stuckMs: this.stuckMs,
      check: async (entry, timeoutMs) => (await checkServer(entry, this.password, timeoutMs)).ok,
      stop: (entry) => terminate(entry.pid),
      log,
    })
    this.backoff = new StartBackoff()
    this.contexts = new SessionContexts(this.path("contexts"))
    this.control = undefined
    this.controlTask = undefined
    this.owners = new Map()
    this.ownerTasks = new Map()
    // Servers without a role yet. They are saved, so a crash never leaks them.
    this.starting = new Set()
    this.usage = new Map()
    this.streams = new Map()
    this.upstreams = new Map()
  }

  path(name) {
    return join(this.dir, `${this.db}.${name}.json`)
  }

  save() {
    writeJsonAtomic(this.path("owners"), Object.fromEntries(this.owners))
    writeJsonAtomic(this.path("servers"), { control: this.control, starting: [...this.starting] })
  }

  // Servers outlive a crashed router, so a new one takes them over. A slow one counts too:
  // dropping it while it runs would start a second one for the same work.
  async adoptServers() {
    const { control, starting = [] } = readJson(this.path("servers"), {})
    await Promise.all(starting.filter(serverRuns).map((entry) => terminate(entry.pid)))
    for (const [sessionID, entry] of Object.entries(readJson(this.path("owners"), {}))) {
      if (!serverRuns(entry)) continue
      this.owners.set(sessionID, entry)
      // Not awaited, because a slow server must not delay the router. It retries on its own.
      this.attachUpstream(entry)
    }
    if (serverRuns(control)) {
      this.control = control
      this.attachUpstream(control)
    }
    this.save()
  }

  watchServers() {
    this.liveness.watch(() => [...this.owners.values(), this.control].filter(Boolean))
  }

  /** The new server stays in `starting` until the caller has given it a role and saved. */
  async startServer(kind, key, cwd, context) {
    const policy = currentPolicy()
    const port = await freePort()
    const logPath = join(this.home, "logs", `${kind}-${key}.log`)
    const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)]
    const child = spawnLogged(this.binary, args, logPath, { cwd, env: serverEnv(this.home, this.db, policy, context) })
    const entry = { pid: child.pid, port, directory: cwd, startedAt: new Date().toISOString(), policyVersion: policy.version }
    this.starting.add(entry)
    this.save()
    try {
      await waitUntilHealthy(checkServer, entry, this.password, this.stuckMs)
      if (!(await waitUntilSettled(port, cwd, this.password, START_TIMEOUT_MS))) {
        log(`${kind} ${key} is up, but its configuration is still loading`)
      }
      await waitForPolicy(port, cwd, this.password, policy, START_TIMEOUT_MS)
    } catch (error) {
      await terminate(child.pid)
      this.starting.delete(entry)
      this.save()
      throw new Error(`${kind} server failed to start: ${errorText(error)}; see ${logPath}`)
    }
    log(`started ${kind} ${key} pid=${entry.pid} port=${port}`)
    return entry
  }

  async ensureControl() {
    if (!this.controlTask) {
      this.controlTask = this.findOrStartControl().finally(() => {
        this.controlTask = undefined
      })
      this.controlTask.catch((error) => log(`control unavailable: ${errorText(error)}`))
    }
    return bounded(this.controlTask, "the control role", this.startWaitMs)
  }

  async findOrStartControl() {
    const previous = this.control
    const current = previous?.policyVersion === currentPolicy().version
    if (current && (await this.liveness.isLive("the control role", previous))) return previous
    const entry = await this.backoff.run("control", () => this.startServer("control", this.db, this.home))
    this.control = entry
    this.starting.delete(entry)
    this.save()
    await this.attachUpstream(entry)
    if (previous) {
      this.detachUpstream(previous)
      if (serverRuns(previous)) await terminate(previous.pid)
    }
    return entry
  }

  liveOwner(sessionID) {
    const owner = this.owners.get(sessionID)
    if (!owner) return undefined
    if (serverRuns(owner)) return owner
    log(`owner ${owner.pid} for ${sessionID} is gone`)
    this.forgetOwner(sessionID, owner)
    return undefined
  }

  forgetOwner(sessionID, owner) {
    if (this.owners.get(sessionID) !== owner) return
    this.owners.delete(sessionID)
    this.usage.delete(sessionID)
    this.detachUpstream(owner)
    this.save()
  }

  /** One start per session at a time, so that parallel requests always share one owner. */
  async ensureOwner(root) {
    return bounded(this.ownerTask(root), `session ${root.sessionID}`, this.startWaitMs)
  }

  /** Settles only when the start is over, however long it takes. */
  ownerTask({ sessionID, directory }) {
    let task = this.ownerTasks.get(sessionID)
    if (!task) {
      task = this.findOrStartOwner(sessionID, directory).finally(() => this.ownerTasks.delete(sessionID))
      this.ownerTasks.set(sessionID, task)
      task.catch((error) => log(`owner unavailable for ${sessionID}: ${errorText(error)}`))
    }
    return task
  }

  async findOrStartOwner(sessionID, directory) {
    const existing = this.liveOwner(sessionID)
    if (existing && (await this.liveness.isLive(`session ${sessionID}`, existing))) return existing
    if (existing) this.forgetOwner(sessionID, existing)
    const release = await acquireLock(join(this.dir, `${this.db}.owner-${sessionID}`), LOCK_TIMEOUT_MS)
    try {
      const context = this.contexts.key(sessionID)
      const limits = this.contexts.get(sessionID)
      const entry = await this.backoff.run(sessionID, () => this.startServer("owner", sessionID, directory, limits))
      entry.context = context
      this.owners.set(sessionID, entry)
      this.starting.delete(entry)
      this.save()
      await this.attachUpstream(entry)
      return entry
    } finally {
      await release()
    }
  }

  signalServers() {
    for (const entry of [...this.owners.values(), this.control, ...this.starting]) {
      if (!serverRuns(entry)) continue
      this.detachUpstream(entry)
      signalPid(entry.pid, "SIGTERM")
    }
  }

  forwardFrame(frame) {
    const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n")
    if (!data) return
    let type
    try {
      type = JSON.parse(data).type
    } catch (error) {
      log(`dropping malformed event frame: ${errorText(error)}`)
      return
    }
    if (type === "server.connected" || type === "server.heartbeat") return
    for (const [stream, types] of this.streams) {
      if (types.size === 0 || types.has(type)) stream.write(frame)
    }
  }

  // Resolves once the stream is open, so no event of the first request is missed.
  attachUpstream(entry) {
    const state = { closed: false, delay: 250, request: undefined }
    this.upstreams.set(entry.pid, state)
    return new Promise((opened) => {
      const retry = (reason) => {
        opened()
        if (state.closed) return
        if (!pidAlive(entry.pid)) {
          this.upstreams.delete(entry.pid)
          return
        }
        log(`event stream of ${entry.pid} dropped (${reason}); retrying in ${state.delay} ms`)
        state.timer = setTimeout(connect, state.delay)
        state.delay = Math.min(state.delay * 2, 5000)
      }
      const connect = () => {
        let ended = false
        const end = (reason) => {
          if (ended) return
          ended = true
          retry(reason)
        }
        const headers = { accept: "text/event-stream", ...authHeaders(this.password) }
        const options = { hostname: "127.0.0.1", port: entry.port, path: "/api/event", headers }
        state.request = httpRequest(options, (res) => {
          if (res.statusCode !== 200) {
            res.resume()
            end(`status ${res.statusCode}`)
            return
          }
          state.delay = 250
          opened()
          let buffer = ""
          res.setEncoding("utf8")
          res.on("data", (chunk) => {
            const frames = (buffer + chunk).split("\n\n")
            buffer = frames.pop()
            for (const frame of frames) this.forwardFrame(`${frame}\n\n`)
          })
          res.on("error", (error) => log(`event stream error from ${entry.pid}: ${errorText(error)}`))
          res.on("close", () => end("closed"))
        })
        state.request.on("error", (error) => end(errorText(error)))
        state.request.end()
      }
      connect()
    })
  }

  detachUpstream(entry) {
    const state = this.upstreams.get(entry.pid)
    if (!state) return
    state.closed = true
    clearTimeout(state.timer)
    state.request.destroy()
    this.upstreams.delete(entry.pid)
  }
}
