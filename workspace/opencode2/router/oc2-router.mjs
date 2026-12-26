import { randomUUID } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import { join } from "node:path"
import {
  acquireLock,
  authHeaders,
  checkServer,
  errorText,
  freePort,
  getJson,
  log,
  passwordFor,
  pidAlive,
  readJson,
  runtimeBase,
  signalPid,
  terminate,
  waitUntilHealthy,
  waitUntilSettled,
  writeJsonAtomic,
} from "./oc2-router-lib.mjs"
import { childEnv, ensure, LOCK_TIMEOUT_MS, spawnLogged, START_TIMEOUT_MS } from "./oc2-router-start.mjs"

const HEARTBEAT_MS = 10_000
const EVENT_PATHS = new Set(["/api/event", "/global/event", "/event"])
const HEALTH_PATHS = new Set(["/global/health", "/api/health", "/health"])
const MERGED_PATHS = new Set(["/api/session/active", "/api/form", "/api/permission/request"])

function envMs(name, initial) {
  const raw = process.env[name]
  if (!raw) return initial
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got ${raw}`)
  return value
}

function parseArgs(argv) {
  const result = { command: argv[0] }
  for (let i = 1; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue
    result[argv[i].slice(2)] = argv[i + 1]
    i += 1
  }
  return result
}

class Router {
  constructor({ home, db, binary, port }) {
    Object.assign(this, { home, db, binary, port })
    this.dir = runtimeBase(home)
    this.password = passwordFor(home)
    this.idleMs = envMs("OC2_OWNER_IDLE_MS", 30 * 60_000)
    this.minLifetimeMs = envMs("OC2_OWNER_MIN_LIFETIME_MS", 2 * 60_000)
    this.reapIntervalMs = envMs("OC2_OWNER_REAP_INTERVAL_MS", 60_000)
    this.control = undefined
    this.controlStarting = undefined
    this.owners = new Map()
    this.ownerStarting = new Map()
    this.roots = new Map()
    this.usage = new Map()
    this.streams = new Map()
    this.upstreams = new Map()
    this.stopping = false
  }

  ownersPath() {
    return join(this.dir, `${this.db}.owners.json`)
  }

  saveOwners() {
    writeJsonAtomic(this.ownersPath(), Object.fromEntries(this.owners))
  }

  // Owners outlive a crashed router, so a new one takes them over.
  async adoptOwners() {
    for (const [sessionID, entry] of Object.entries(readJson(this.ownersPath(), {}))) {
      if (!pidAlive(entry.pid)) continue
      const state = await checkServer(entry, this.password)
      if (!state.ok) {
        log(`not adopting owner ${entry.pid} for ${sessionID}: ${state.detail}`)
        continue
      }
      this.owners.set(sessionID, entry)
      await this.attachUpstream(entry)
    }
    this.saveOwners()
  }

  async startServer(kind, key, cwd) {
    const port = await freePort()
    const logPath = join(this.home, "logs", `${kind}-${key}.log`)
    const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)]
    const child = spawnLogged(this.binary, args, logPath, { cwd, env: childEnv(this.home, this.db) })
    const entry = { pid: child.pid, port, directory: cwd, startedAt: new Date().toISOString() }
    try {
      await waitUntilHealthy(checkServer, entry, this.password, START_TIMEOUT_MS)
      if (!(await waitUntilSettled(port, cwd, this.password, START_TIMEOUT_MS))) {
        log(`${kind} ${key} is up, but its configuration is still loading`)
      }
    } catch (error) {
      await terminate(child.pid)
      throw new Error(`${kind} server failed to start: ${errorText(error)}; see ${logPath}`)
    }
    log(`started ${kind} ${key} pid=${entry.pid} port=${port}`)
    return entry
  }

  async ensureControl() {
    if (this.control && pidAlive(this.control.pid)) return this.control
    if (!this.controlStarting) {
      this.controlStarting = this.startServer("control", this.db, this.home)
        .then(async (entry) => {
          this.control = entry
          await this.attachUpstream(entry)
          return entry
        })
        .finally(() => {
          this.controlStarting = undefined
        })
    }
    return this.controlStarting
  }

  // Subagent sessions run inside their parent's server, so they share its owner.
  async resolveRoot(sessionID) {
    const known = this.roots.get(sessionID)
    if (known) return known
    const control = await this.ensureControl()
    let current = sessionID
    for (;;) {
      const { status, body } = await getJson(control.port, `/api/session/${encodeURIComponent(current)}`, this.password)
      if (status === 404) return undefined
      if (status !== 200 || !body?.data) throw new Error(`session lookup for ${current} returned status ${status}`)
      if (!body.data.parentID) {
        const root = { sessionID: current, directory: body.data.location.directory }
        this.roots.set(sessionID, root)
        return root
      }
      current = body.data.parentID
    }
  }

  liveOwner(sessionID) {
    const owner = this.owners.get(sessionID)
    if (!owner) return undefined
    if (pidAlive(owner.pid)) return owner
    log(`owner ${owner.pid} for ${sessionID} is gone`)
    this.forgetOwner(sessionID, owner)
    return undefined
  }

  forgetOwner(sessionID, owner) {
    if (this.owners.get(sessionID) !== owner) return
    this.owners.delete(sessionID)
    this.usage.delete(sessionID)
    this.detachUpstream(owner)
    this.saveOwners()
  }

  async ensureOwner({ sessionID, directory }) {
    const existing = this.liveOwner(sessionID)
    if (existing) return existing
    let pending = this.ownerStarting.get(sessionID)
    if (!pending) {
      pending = this.startOwner(sessionID, directory).finally(() => this.ownerStarting.delete(sessionID))
      this.ownerStarting.set(sessionID, pending)
    }
    return pending
  }

  async startOwner(sessionID, directory) {
    const release = await acquireLock(join(this.dir, `${this.db}.owner-${sessionID}`), LOCK_TIMEOUT_MS)
    try {
      const entry = await this.startServer("owner", sessionID, directory)
      this.owners.set(sessionID, entry)
      this.saveOwners()
      await this.attachUpstream(entry)
      return entry
    } finally {
      await release()
    }
  }

  usageOf(sessionID) {
    let usage = this.usage.get(sessionID)
    if (!usage) {
      usage = { inflight: 0, last: Date.now() }
      this.usage.set(sessionID, usage)
    }
    return usage
  }

  isQuiet(sessionID, owner) {
    const usage = this.usageOf(sessionID)
    const now = Date.now()
    if (usage.inflight > 0 || now - usage.last < this.idleMs) return false
    return now - Date.parse(owner.startedAt) >= this.minLifetimeMs
  }

  async isWorking(owner) {
    const active = await getJson(owner.port, "/api/session/active", this.password)
    const jobs = await getJson(owner.port, "/api/experimental/job?status=running", this.password)
    if (!active.body?.data || !Array.isArray(jobs.body?.data)) {
      throw new Error(`unexpected status reply (${active.status}, ${jobs.status})`)
    }
    return Object.keys(active.body.data).length > 0 || jobs.body.data.length > 0
  }

  async reapIdleOwners() {
    for (const sessionID of [...this.owners.keys()]) {
      const owner = this.liveOwner(sessionID)
      if (!owner || !this.isQuiet(sessionID, owner)) continue
      try {
        if (await this.isWorking(owner)) {
          this.usageOf(sessionID).last = Date.now()
          continue
        }
      } catch (error) {
        // Unknown state counts as busy: never stop a server that may be working.
        log(`idle check failed for ${sessionID}, keeping owner ${owner.pid}: ${errorText(error)}`)
        continue
      }
      // A request may have arrived while the check ran.
      if (!this.isQuiet(sessionID, owner)) continue
      log(`stopping idle owner ${owner.pid} for ${sessionID}`)
      this.forgetOwner(sessionID, owner)
      await terminate(owner.pid)
    }
  }

  scheduleReaper() {
    this.reaper = setTimeout(async () => {
      try {
        await this.reapIdleOwners()
      } catch (error) {
        log(`idle owner sweep failed: ${errorText(error)}`)
      }
      if (!this.stopping) this.scheduleReaper()
    }, this.reapIntervalMs)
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

  async handleEvents(res, url) {
    await this.ensureControl()
    const types = new Set(url.searchParams.getAll("types").flatMap((item) => item.split(",")).filter(Boolean))
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    const id = randomUUID()
    res.write(`data: ${JSON.stringify({ id: `evt_${id}`, type: "server.connected", data: { stream: id } })}\n\n`)
    this.streams.set(res, types)
    res.on("close", () => this.streams.delete(res))
  }

  proxy(req, res, port, target) {
    const headers = { ...req.headers, ...authHeaders(this.password), host: `127.0.0.1:${port}` }
    return new Promise((done) => {
      const upstream = httpRequest({ hostname: "127.0.0.1", port, path: target, method: req.method, headers }, (response) => {
        res.writeHead(response.statusCode, response.headers)
        response.on("error", (error) => {
          log(`reply from port ${port} broke: ${errorText(error)}`)
          res.destroy()
        })
        response.pipe(res)
      })
      upstream.on("error", (error) => {
        if (!res.destroyed) this.sendJson(res, 502, { error: `oc2 router upstream error: ${errorText(error)}` })
      })
      res.on("close", () => {
        upstream.destroy()
        done()
      })
      req.pipe(upstream)
    })
  }

  sendJson(res, status, body) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  // Each server knows only its own runs and questions. Owner entries win over control ones.
  async merged(target) {
    const control = await this.ensureControl()
    const first = await getJson(control.port, target, this.password)
    if (first.status !== 200 || !first.body?.data) return first
    const isList = Array.isArray(first.body.data)
    const items = new Map(isList ? first.body.data.map((item) => [item.id, item]) : Object.entries(first.body.data))
    for (const sessionID of [...this.owners.keys()]) {
      const owner = this.liveOwner(sessionID)
      if (!owner) continue
      try {
        const { status, body } = await getJson(owner.port, target, this.password)
        if (status !== 200 || !body?.data) throw new Error(`status ${status}`)
        const entries = isList ? body.data.map((item) => [item.id, item]) : Object.entries(body.data)
        for (const [id, item] of entries) items.set(id, item)
      } catch (error) {
        log(`${target} from owner ${owner.pid} left out: ${errorText(error)}`)
      }
    }
    return { status: 200, body: { ...first.body, data: isList ? [...items.values()] : Object.fromEntries(items) } }
  }

  async handleSession(req, res, sessionID, target) {
    const root = await this.resolveRoot(sessionID)
    // Reads and deletes need no owner of their own when none is running.
    const passive = ["GET", "HEAD", "DELETE"].includes(req.method)
    if (!root || (passive && !this.liveOwner(root.sessionID) && !this.ownerStarting.has(root.sessionID))) {
      const control = await this.ensureControl()
      await this.proxy(req, res, control.port, target)
      return
    }
    const usage = this.usageOf(root.sessionID)
    usage.inflight += 1
    try {
      const owner = await this.ensureOwner(root)
      await this.proxy(req, res, owner.port, target)
      const deleted = req.method === "DELETE" && new URL(target, "http://localhost").pathname === `/api/session/${root.sessionID}`
      if (deleted && res.statusCode < 300) {
        this.forgetOwner(root.sessionID, owner)
        this.roots.delete(root.sessionID)
        await terminate(owner.pid)
      }
    } finally {
      usage.inflight -= 1
      usage.last = Date.now()
    }
  }

  async handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1")
    const { pathname } = url
    const target = `${pathname}${url.search}`
    if (pathname === "/__oc2/owners") {
      const owners = [...this.owners]
        .filter(([, entry]) => pidAlive(entry.pid))
        .map(([sessionID, entry]) => ({ sessionID, ...entry, clients: this.streams.size }))
      this.sendJson(res, 200, { db: this.db, routerPid: process.pid, controlPid: this.control?.pid, owners })
      return
    }
    if (HEALTH_PATHS.has(pathname)) {
      this.sendJson(res, 200, { healthy: true })
      return
    }
    if (EVENT_PATHS.has(pathname)) {
      await this.handleEvents(res, url)
      return
    }
    if (req.method === "GET" && MERGED_PATHS.has(pathname)) {
      const { status, body } = await this.merged(target)
      this.sendJson(res, status, body ?? { error: `no JSON reply for ${pathname}` })
      return
    }
    const match = pathname.match(/^\/api\/(?:experimental\/)?session\/(ses[^/]*)(?:\/|$)/)
    if (match) {
      await this.handleSession(req, res, decodeURIComponent(match[1]), target)
      return
    }
    const control = await this.ensureControl()
    await this.proxy(req, res, control.port, target)
  }

  async start() {
    await this.adoptOwners()
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        log(`${req.method} ${req.url.split("?")[0]} failed: ${errorText(error)}`)
        this.sendJson(res, 500, { error: errorText(error) })
      })
    })
    this.server.on("error", (error) => {
      log(`cannot listen on ${this.port}: ${errorText(error)}`)
      process.exit(1)
    })
    this.server.listen(this.port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${this.port}`))
    this.heartbeat = setInterval(() => {
      for (const stream of this.streams.keys()) stream.write(": heartbeat\n\n")
    }, HEARTBEAT_MS)
    this.scheduleReaper()
    process.on("SIGTERM", () => this.shutdown())
    process.on("SIGINT", () => this.shutdown())
  }

  shutdown() {
    this.stopping = true
    clearInterval(this.heartbeat)
    clearTimeout(this.reaper)
    const entries = [...this.owners.values()]
    if (this.control) entries.push(this.control)
    for (const entry of entries) {
      this.detachUpstream(entry)
      signalPid(entry.pid, "SIGTERM")
    }
    this.server.close(() => process.exit(0))
    this.server.closeAllConnections()
  }
}

function fail(error) {
  log(errorText(error))
  process.exit(1)
}

const args = parseArgs(process.argv.slice(2))
if (args.command === "ensure") {
  ensure(args).then((port) => process.stdout.write(`http://127.0.0.1:${port}\n`), fail)
} else if (args.command === "serve") {
  const router = new Router({ home: args["oc2-home"], db: args.db, binary: args.binary, port: Number(args.port) })
  router.start().catch(fail)
} else {
  process.stderr.write("usage: oc2-router.mjs ensure|serve --db NAME --binary PATH --oc2-home PATH\n")
  process.exit(2)
}
