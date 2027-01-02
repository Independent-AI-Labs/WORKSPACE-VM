#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { closeSync, openSync, statSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { contextConfig } from './oc-context.mjs'
import { loadPolicy, policyPath } from './oc-policy.mjs'
import { Unavailable, acquireLock, runsCommand, waitForLive } from './oc-process.mjs'
import {
  dbFileKey,
  lockFile,
  readRouters,
  routerCommandWords,
  runtimeDir,
  stopProcess,
  stopSavedServers,
  writeRouters,
} from './oc-router-files.mjs'
import {
  allocatePort,
  clientAuthorization,
  fetchJson,
  forwardRequest,
  isAbort,
  isPrompt,
  isSessionCreate,
  isStatusPath,
  listKind,
  readBody,
  requestIdFromPath,
  requestJson,
  routerReady,
  sendJson,
  sendReply,
  sessionIdFromPath,
  sleep,
  withFreePort,
} from './oc-router-http.mjs'
import { ServerPool } from './oc-router-servers.mjs'
import { databaseFile, readChanges, saveTimes } from './oc-router-todos.mjs'

const LOCK_TIMEOUT_MS = 60_000
const LIVE_TIMEOUT_MS = 15_000
const ROUTER_START_TIMEOUT_MS = 20_000
const SETTING_PATHS = new Set(['/__oc/run-mod', '/__oc/context', '/__oc/restart'])
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE_ROOT = path.resolve(SCRIPT_DIR, '..', '..')

function opencodeBin(explicit) {
  if (explicit) return explicit
  if (process.env.OC_OPENCODE_BIN) return process.env.OC_OPENCODE_BIN
  return path.join(WORKSPACE_ROOT, '.boot-linux', 'bin', 'opencode')
}

// Owners inherit this environment, and their plugins need WORKSPACE_ROOT. It is not derived
// from this file's location, because VM copies of this script run from /tmp.
function requireWorkspaceRoot() {
  const root = process.env.WORKSPACE_ROOT
  const hint = 'set WORKSPACE_ROOT to the workspace root in the environment that starts the router'
  if (!root) throw new Error(`WORKSPACE_ROOT is not set; ${hint}`)
  if (!path.isAbsolute(root)) throw new Error(`WORKSPACE_ROOT is not an absolute path: ${root}; ${hint}`)
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`WORKSPACE_ROOT is not a directory: ${root}; ${hint}`)
  }
}

class Router {
  constructor(db, opencode, dir, policyFile) {
    this.db = db
    this.requestOwners = new Map()
    this.pool = new ServerPool({
      db,
      opencode,
      dir,
      policyFile,
      log: (message) => this.log(message),
      onPayload: (payload, sessionID) => this.trackRequest(payload, sessionID),
    })
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => this.sendError(req, res, err))
    })
  }

  log(message) {
    const line = `${new Date().toISOString()} [oc-router ${this.db} pid=${process.pid}] ${message}\n`
    try {
      process.stderr.write(line)
    } catch (err) {
      if (err?.code !== 'EPIPE' && err?.code !== 'EIO') console.error('oc-router log write failed', err)
    }
  }

  sendError(req, res, err) {
    this.log(`request failed ${req.method} ${req.url}: ${err?.message ?? err}`)
    if (res.headersSent) return
    if (err?.response) {
      sendReply(res, err.response)
      return
    }
    if (err instanceof Unavailable) {
      const body = { error: 'session server unavailable', reason: err.message }
      sendJson(res, 503, body, { 'retry-after': String(err.retryAfter) })
      return
    }
    sendJson(res, 500, { error: 'router request failed' })
  }

  /** Remembers which session asked a permission or question, so that the reply reaches it. */
  trackRequest(payload, sessionID) {
    const event = payload.type?.match(/^(?:permission|question)\.(?:v2\.)?(asked|replied|rejected)$/)?.[1]
    if (!event) return
    const { id, requestID } = payload.properties ?? {}
    const key = event === 'asked' ? (id ?? requestID) : (requestID ?? id)
    if (typeof key !== 'string') return
    if (event !== 'asked') this.requestOwners.delete(key)
    else if (sessionID) this.requestOwners.set(key, sessionID)
  }

  sendOwners(res) {
    const { control, events, owners } = this.pool
    const clients = events.clients.size
    sendJson(res, 200, {
      db: this.db,
      routerPid: process.pid,
      controlPid: control?.pid,
      controlPort: control?.port,
      // Older routers pass an unknown restart request on to OpenCode, so callers check this first.
      canRestart: true,
      clients,
      owners: [...owners].map(([sessionID, { pid, port, directory }]) => ({
        sessionID,
        pid,
        port,
        directory,
        status: 'unknown',
        clients,
      })),
    })
  }

  /** Requests that restart the idle server of one session with other settings. */
  async handleSessionSetting({ pathname, searchParams }, res) {
    const sessionID = searchParams.get('session')
    if (!sessionID) return sendJson(res, 400, { error: 'session is required' })
    const directory = searchParams.get('directory') ?? undefined
    let apply = () => this.pool.runModerator(sessionID, directory, searchParams.get('force') === '1')
    if (pathname === '/__oc/restart') apply = () => this.pool.rebootOwner(sessionID, directory)
    if (pathname === '/__oc/context') {
      let config
      try {
        config = contextConfig(searchParams)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      apply = () => this.pool.setContext(sessionID, directory, config)
    }
    try {
      if (await apply()) return sendJson(res, 200, { sessionID })
      return sendJson(res, 409, { error: `session ${sessionID} is busy; try again when it is idle` })
    } catch (err) {
      this.log(`${pathname} failed session=${sessionID}: ${err.message}`)
      return sendJson(res, err.response?.status === 404 ? 404 : 502, { error: err.message })
    }
  }

  /** The todo timer in a session's server sends new elapsed times here once a minute. */
  async handleTodoTimes(req, { searchParams }, res) {
    const sessionID = searchParams.get('session')
    const directory = searchParams.get('directory')
    if (!sessionID || !directory) return sendJson(res, 400, { error: 'session and directory are required' })
    let changes
    try {
      changes = readChanges(await readBody(req))
    } catch (err) {
      return sendJson(res, 400, { error: err.message })
    }
    const { saved, todos } = await saveTimes(databaseFile(this.db), sessionID, changes)
    if (saved > 0) this.pool.events.publish('todo.updated', { sessionID, todos }, directory)
    sendJson(res, 200, { saved })
  }

  async handleList(kind, req, url, res) {
    const api = url.pathname.startsWith('/api/')
    const control = await this.pool.ensureControl()
    // Asking an owner about another directory makes it load that whole project first.
    const wanted = url.searchParams.get('directory')
    const owners = [...this.pool.owners.values()].filter(
      (o) => !wanted || !o.sessionDirectory || path.resolve(o.sessionDirectory) === path.resolve(wanted),
    )
    const target = `${api ? `/api/${kind}/request` : `/${kind}`}${url.search}`
    const ask = ({ port }) => fetchJson(port, target, 'GET', undefined, undefined, clientAuthorization(req))
    const results = await Promise.all([control, ...owners].map(ask))
    const merged = new Map()
    for (const { status, parsed } of results) {
      if (status !== 200) continue
      const items = [parsed, parsed?.data].find(Array.isArray) ?? []
      for (const item of items) {
        const id = item?.id ?? item?.requestID
        if (typeof id === 'string' && !merged.has(id)) merged.set(id, item)
      }
    }
    const items = [...merged.values()]
    sendJson(res, 200, api ? { data: items } : items)
  }

  async handleCreate(req, url, res) {
    const limit = req.headers['x-oc-context']
    const config = limit && contextConfig(new URLSearchParams(limit))
    const control = await this.pool.ensureControl()
    const body = await readBody(req)
    const target = `${url.pathname}${url.search}`
    const result = await fetchJson(control.port, target, 'POST', body, undefined, clientAuthorization(req))
    const session = result.parsed?.data ?? result.parsed
    if (result.status >= 200 && result.status < 300 && typeof session?.id === 'string') {
      if (config) this.pool.contexts.set(session.id, config)
      const directory = session.directory ?? url.searchParams.get('directory') ?? undefined
      // The session exists now, so its next request can start the owner if this fails.
      await this.pool
        .ensureOwner(session.id, directory)
        .catch((err) => this.log(`owner start failed ${session.id}: ${err.message}`))
    }
    sendReply(res, result)
  }

  async handleSession(sessionID, req, url, res) {
    const { pathname, search } = url
    const directory = url.searchParams.get('directory') ?? undefined
    const startedAt = Date.now()
    this.log(`load request-start session=${sessionID} ${req.method} ${pathname}${search}`)
    if (isPrompt(req.method, pathname)) this.pool.replaceOutdatedOwner(sessionID)
    const owner = await this.pool.ensureOwner(sessionID, directory, true)
    this.pool.lastUsed.set(sessionID, Date.now())
    const forwarded = forwardRequest(req, res, owner.port, `${pathname}${search}`)
    if (isAbort(req.method, pathname) && !owner.turnStarted) {
      this.pool.queueReset(sessionID, owner, 'abort during first load', forwarded)
    }
    const status = await forwarded
    const deleted = req.method === 'DELETE' && pathname.endsWith(`/session/${sessionID}`) && status < 300
    if (deleted) this.pool.contexts.set(sessionID, undefined)
    this.log(`load request-done session=${sessionID} status=${status} ms=${Date.now() - startedAt}`)
  }

  /** Sends a permission or question reply to the owner that asked. */
  async handleReply(requestID, req, url, res) {
    const target = `${url.pathname}${url.search}`
    const known = this.pool.owners.get(this.requestOwners.get(requestID))
    if (known) {
      await forwardRequest(req, res, known.port, target)
      return
    }
    const body = await readBody(req)
    const ask = ({ port }) => fetchJson(port, target, req.method, body, undefined, clientAuthorization(req))
    for (const owner of this.pool.owners.values()) {
      const result = await ask(owner)
      if (result.status >= 200 && result.status < 300) {
        sendReply(res, result)
        return
      }
    }
    const control = await this.pool.ensureControl()
    sendReply(res, await ask(control))
  }

  async handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const { pathname } = url
    if (pathname === '/__oc/owners') return this.sendOwners(res)
    if (req.method === 'POST' && SETTING_PATHS.has(pathname)) return this.handleSessionSetting(url, res)
    if (req.method === 'POST' && pathname === '/__oc/todo-times') return this.handleTodoTimes(req, url, res)
    if (pathname === '/global/health' && !this.pool.control) return sendJson(res, 200, { healthy: true })
    if (req.method === 'GET') {
      if (pathname === '/global/event') return this.pool.events.serve(req, res)
      if (isStatusPath(pathname)) return sendJson(res, 200, await this.pool.aggregateStatus())
      const kind = listKind(pathname)
      if (kind) return this.handleList(kind, req, url, res)
    }
    if (isSessionCreate(req.method, pathname)) return this.handleCreate(req, url, res)
    const sessionID = sessionIdFromPath(pathname)
    if (sessionID) return this.handleSession(sessionID, req, url, res)
    const requestID = requestIdFromPath(pathname)
    if (requestID && (req.method === 'POST' || req.method === 'DELETE')) {
      return this.handleReply(requestID, req, url, res)
    }
    const control = await this.pool.ensureControl()
    await forwardRequest(req, res, control.port, `${pathname}${url.search}`)
  }

  async listen(port) {
    process.on('SIGTERM', () => this.shutdown())
    process.on('SIGINT', () => this.shutdown())
    await this.pool.load()
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', resolve)
    })
    this.pool.startTimers()
    this.log(`listening port=${port}`)
    await this.pool.ensureControl().catch((err) => this.log(`control start failed: ${err.message}`))
  }

  shutdown() {
    this.pool.signalAll()
    this.server.close()
    process.exit(0)
  }
}

function parseArgs(argv) {
  const args = { command: argv[0], db: undefined, opencode: undefined, port: 0, foreground: false }
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--db') args.db = argv[++i]
    else if (arg === '--opencode') args.opencode = argv[++i]
    else if (arg === '--port') args.port = Number(argv[++i])
    else if (arg === '--foreground') args.foreground = true
    else if (arg === '--policy') args.policy = argv[++i]
    else if (arg === '--url') args.url = argv[++i]
    else if (arg === '--session') args.session = argv[++i]
    else if (arg === '--directory') args.directory = argv[++i]
    else if (arg === '--force') args.force = true
  }
  return args
}

function policyFile(args) {
  return args.policy ?? policyPath(process.env.WORKSPACE_ROOT)
}

async function ensureRouter(args) {
  const dir = runtimeDir()
  const db = args.db
  if (!db) throw new Error('--db is required')
  const opencode = opencodeBin(args.opencode)
  const release = await acquireLock(lockFile(dir, 'routers'), LOCK_TIMEOUT_MS)
  try {
    const data = readRouters(dir)
    const existing = data.entries[db]
    const isLive = () =>
      waitForLive(
        `the router for ${db}`,
        existing.pid,
        routerCommandWords(db),
        () => routerReady(existing.port),
        LIVE_TIMEOUT_MS,
      )
    if (existing && (await isLive())) return `http://127.0.0.1:${existing.port}`
    requireWorkspaceRoot()
    const file = policyFile(args)
    loadPolicy(file)
    const start = (port) => startRouter({ dir, db, opencode, file, port, data })
    return await (args.port ? start(args.port) : withFreePort(start))
  } finally {
    await release()
  }
}

async function startRouter({ dir, db, opencode, file, port, data }) {
  const fd = openSync(path.join(dir, `router-${dbFileKey(db)}.log`), 'a', 0o600)
  const script = fileURLToPath(import.meta.url)
  const child = spawn(
    process.execPath,
    [script, 'serve', '--db', db, '--opencode', opencode, '--port', String(port), '--policy', file],
    { env: { ...process.env }, detached: true, stdio: ['ignore', fd, fd] },
  )
  closeSync(fd)
  child.unref()
  if (!child.pid) throw new Error('router daemon could not be started')
  // Saved before it is ready, so that a slow router is found again and not started twice.
  data.entries[db] = { pid: child.pid, port, startedAt: Date.now(), opencode }
  writeRouters(dir, data)
  const deadline = Date.now() + ROUTER_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await routerReady(port)) return `http://127.0.0.1:${port}`
    if (child.exitCode !== null || child.signalCode !== null) {
      throw Object.assign(new Error('router daemon exited during startup'), { exited: true })
    }
    await sleep(150)
  }
  throw new Error('router daemon did not become healthy')
}

async function stopRouter(args) {
  const dir = runtimeDir()
  const db = args.db
  if (!db) throw new Error('--db is required')
  const release = await acquireLock(lockFile(dir, 'routers'), LOCK_TIMEOUT_MS)
  try {
    const data = readRouters(dir)
    const existing = data.entries[db]
    if (!existing) return
    await stopProcess(existing.pid, routerCommandWords(db))
    await stopSavedServers(dir, db)
    delete data.entries[db]
    writeRouters(dir, data)
  } finally {
    await release()
  }
}

async function serveRouter(args) {
  requireWorkspaceRoot()
  const db = args.db
  if (!db) throw new Error('--db is required')
  const file = policyFile(args)
  loadPolicy(file)
  // A replay request belongs to one session, so it must never reach every server.
  for (const name of ['AGENTCI_RUN_MOD', 'AGENTCI_RUN_MOD_SESSION', 'AGENTCI_RUN_MOD_FORCE']) delete process.env[name]
  const router = new Router(db, opencodeBin(args.opencode), runtimeDir(), file)
  await router.listen(args.port || (await allocatePort()))
}

async function requestRunModerator(args) {
  if (!args.url || !args.session) throw new Error('--url and --session are required')
  const query = new URLSearchParams({ session: args.session })
  if (args.directory) query.set('directory', args.directory)
  if (args.force) query.set('force', '1')
  const response = await fetch(`${args.url}/__oc/run-mod?${query}`, { method: 'POST' })
  const raw = await response.text()
  // A router started before this request existed passes it on to OpenCode, which may answer 200.
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('this router is too old for --run-mod; restart it with make restart-oc-routers')
  }
  const body = JSON.parse(raw)
  if (response.ok && body.sessionID === args.session) return
  throw new Error(body.error ?? `run-mod failed with status ${response.status}`)
}

async function printOwners(args) {
  const existing = readRouters(runtimeDir()).entries[args.db]
  const running = existing && runsCommand(existing.pid, routerCommandWords(args.db))
  const body = running ? await requestJson(existing.port, '/__oc/owners', 5000) : undefined
  process.stdout.write(`${JSON.stringify(body ?? {})}\n`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'ensure') process.stdout.write(`${await ensureRouter(args)}\n`)
  else if (args.command === 'stop') await stopRouter(args)
  else if (args.command === 'run-mod') await requestRunModerator(args)
  else if (args.command === 'serve') await serveRouter(args)
  else if (args.command === 'owners') await printOwners(args)
  else throw new Error('usage: oc-session-router.mjs ensure|stop|serve|owners --db <db> [--opencode <path>] [--port <n>]')
}

main().catch((err) => {
  process.stderr.write(`oc-session-router: ${err?.message ?? err}\n`)
  process.exit(1)
})
