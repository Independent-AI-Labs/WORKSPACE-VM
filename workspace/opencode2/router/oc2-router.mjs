import { randomUUID } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import { contextConfig } from "../../scripts/oc-context.mjs"
import { Unavailable, authHeaders, envMs, errorText, getJson, log, pidAlive, terminate } from "./oc2-router-lib.mjs"
import { ServerPool } from "./oc2-router-servers.mjs"
import { currentPolicy, ensure } from "./oc2-router-start.mjs"

const HEARTBEAT_MS = 10_000
const EVENT_PATHS = new Set(["/api/event", "/global/event", "/event"])
const HEALTH_PATHS = new Set(["/global/health", "/api/health", "/health"])
const MERGED_PATHS = new Set(["/api/session/active", "/api/form", "/api/permission/request"])

function parseArgs(argv) {
  const result = { command: argv[0] }
  for (let i = 1; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue
    result[argv[i].slice(2)] = argv[i + 1]
    i += 1
  }
  return result
}

class Router extends ServerPool {
  constructor({ port, ...options }) {
    super(options)
    this.port = port
    this.idleMs = envMs("OC2_OWNER_IDLE_MS", 30 * 60_000)
    this.minLifetimeMs = envMs("OC2_OWNER_MIN_LIFETIME_MS", 2 * 60_000)
    this.reapIntervalMs = envMs("OC2_OWNER_REAP_INTERVAL_MS", 60_000)
    this.roots = new Map()
    this.stopping = false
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

  /** Unknown state counts as working: never stop a server that may be busy. */
  async isWorking(sessionID, owner) {
    try {
      const active = await getJson(owner.port, "/api/session/active", this.password)
      const jobs = await getJson(owner.port, "/api/experimental/job?status=running", this.password)
      if (!active.body?.data || !Array.isArray(jobs.body?.data)) {
        throw new Error(`unexpected status reply (${active.status}, ${jobs.status})`)
      }
      return Object.keys(active.body.data).length > 0 || jobs.body.data.length > 0
    } catch (error) {
      log(`work check failed for ${sessionID}, keeping owner ${owner.pid}: ${errorText(error)}`)
      return true
    }
  }

  async reapIdleOwners() {
    for (const sessionID of [...this.owners.keys()]) {
      const owner = this.liveOwner(sessionID)
      if (!owner || !this.isQuiet(sessionID, owner)) continue
      if (await this.isWorking(sessionID, owner)) {
        this.usageOf(sessionID).last = Date.now()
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

  sendJson(res, status, body, headers = {}) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.writeHead(status, { "content-type": "application/json", ...headers })
    res.end(JSON.stringify(body))
  }

  sendError(req, res, error) {
    log(`${req.method} ${req.url.split("?")[0]} failed: ${errorText(error)}`)
    if (error instanceof Unavailable) {
      this.sendJson(res, 503, { error: errorText(error) }, { "retry-after": String(error.retryAfter) })
      return
    }
    this.sendJson(res, 500, { error: errorText(error) })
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

  // Work must not start under old rules. A busy owner is kept and replaced at a later prompt.
  async replaceOutdatedOwner(sessionID) {
    const owner = this.liveOwner(sessionID)
    if (!owner || owner.policyVersion === currentPolicy().version) return
    if (this.usageOf(sessionID).inflight > 1 || (await this.isWorking(sessionID, owner))) {
      log(`owner ${owner.pid} for ${sessionID} runs an old policy, but may be busy`)
      return
    }
    log(`replacing owner ${owner.pid} for ${sessionID}: policy changed`)
    this.forgetOwner(sessionID, owner)
    await terminate(owner.pid)
  }

  // OpenCode reads context limits only when it starts, so the idle owner is restarted.
  // Returns false when the session is busy.
  async setContext(root, config) {
    const { sessionID } = root
    while (this.ownerTasks.has(sessionID)) await this.ownerTasks.get(sessionID)
    const before = this.contexts.get(sessionID)
    const wanted = this.contexts.merged(sessionID, config)
    const owner = this.liveOwner(sessionID)
    if (owner?.context === JSON.stringify(wanted)) return true
    if (owner && (await this.isWorking(sessionID, owner))) return false
    // A request may have arrived while the check ran.
    if (this.usageOf(sessionID).inflight > 0 || this.ownerTasks.has(sessionID)) return false
    this.contexts.set(sessionID, wanted)
    if (owner) {
      log(`replacing owner ${owner.pid} for ${sessionID}: context size changed`)
      this.forgetOwner(sessionID, owner)
      await terminate(owner.pid)
    }
    try {
      // Not ensureOwner: it gives up on a slow server that still starts with the new limit.
      await this.ownerTask(root)
    } catch (error) {
      this.contexts.set(sessionID, before)
      throw error
    }
    return true
  }

  // A session without a server has nothing to reboot. Returns false when the session is busy.
  async rebootOwner(root) {
    const { sessionID } = root
    while (this.ownerTasks.has(sessionID)) await this.ownerTasks.get(sessionID)
    const owner = this.liveOwner(sessionID)
    if (!owner) return true
    if (await this.isWorking(sessionID, owner)) return false
    // A request may have arrived while the check ran.
    if (this.usageOf(sessionID).inflight > 0 || this.ownerTasks.has(sessionID)) return false
    if (this.liveOwner(sessionID) !== owner) return false
    log(`replacing owner ${owner.pid} for ${sessionID}: reboot requested`)
    this.forgetOwner(sessionID, owner)
    await terminate(owner.pid)
    await this.ownerTask(root)
    return true
  }

  async handleRestart(res, params) {
    const sessionID = params.get("session")
    const root = sessionID ? await this.resolveRoot(sessionID) : undefined
    if (!root) this.sendJson(res, 404, { error: `session not found: ${sessionID}` })
    else if (await this.rebootOwner(root)) this.sendJson(res, 200, { sessionID })
    else this.sendJson(res, 409, { error: `session ${sessionID} is busy; try again when it is idle` })
  }

  async handleContext(res, params) {
    let config
    try {
      config = contextConfig(params)
    } catch (error) {
      this.sendJson(res, 400, { error: errorText(error) })
      return
    }
    const sessionID = params.get("session")
    const root = sessionID ? await this.resolveRoot(sessionID) : undefined
    if (!root) this.sendJson(res, 404, { error: `session not found: ${sessionID}` })
    else if (await this.setContext(root, config)) this.sendJson(res, 200, { sessionID })
    else this.sendJson(res, 409, { error: `session ${sessionID} is busy; try again when it is idle` })
  }

  async handleSession(req, res, sessionID, target) {
    const root = await this.resolveRoot(sessionID)
    // Reads and deletes need no owner of their own when none is running.
    const passive = ["GET", "HEAD", "DELETE"].includes(req.method)
    if (!root || (passive && !this.liveOwner(root.sessionID) && !this.ownerTasks.has(root.sessionID))) {
      const control = await this.ensureControl()
      await this.proxy(req, res, control.port, target)
      return
    }
    const usage = this.usageOf(root.sessionID)
    usage.inflight += 1
    try {
      if (req.method === "POST") await this.replaceOutdatedOwner(root.sessionID)
      const owner = await this.ensureOwner(root)
      await this.proxy(req, res, owner.port, target)
      const deleted = req.method === "DELETE" && new URL(target, "http://localhost").pathname === `/api/session/${root.sessionID}`
      if (deleted && res.statusCode < 300) {
        this.forgetOwner(root.sessionID, owner)
        this.roots.delete(root.sessionID)
        this.contexts.set(root.sessionID, undefined)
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
      // Older routers pass an unknown restart request on to OpenCode, so callers check canRestart.
      const pids = { routerPid: process.pid, controlPid: this.control?.pid }
      this.sendJson(res, 200, { db: this.db, ...pids, canRestart: true, clients: this.streams.size, owners })
      return
    }
    if (req.method === "POST" && pathname === "/__oc2/context") {
      await this.handleContext(res, url.searchParams)
      return
    }
    if (req.method === "POST" && pathname === "/__oc2/restart") {
      await this.handleRestart(res, url.searchParams)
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
    process.on("SIGTERM", () => this.shutdown())
    process.on("SIGINT", () => this.shutdown())
    await this.adoptServers()
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => this.sendError(req, res, error))
    })
    this.server.on("error", (error) => {
      log(`cannot listen on ${this.port}: ${errorText(error)}`)
      process.exit(1)
    })
    this.server.listen(this.port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${this.port}`))
    this.heartbeat = setInterval(() => {
      for (const stream of this.streams.keys()) stream.write(": heartbeat\n\n")
    }, HEARTBEAT_MS)
    this.watchServers()
    this.scheduleReaper()
  }

  shutdown() {
    this.stopping = true
    clearInterval(this.heartbeat)
    clearTimeout(this.reaper)
    this.signalServers()
    if (!this.server) process.exit(0)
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
