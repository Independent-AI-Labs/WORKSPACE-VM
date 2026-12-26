#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const LOCK_STALE_MS = 15_000
const HEALTH_TIMEOUT_MS = 20_000
const OWNER_IDLE_REAP_MS = 30 * 60 * 1000
const OWNER_MIN_LIFETIME_MS = 2 * 60 * 1000

function runtimeDir() {
  const base = process.env.XDG_RUNTIME_DIR
  if (base && base.length > 0) return path.join(base, 'workspace-oc-router')
  return path.join(os.tmpdir(), `workspace-oc-router-${process.getuid?.() ?? 0}`)
}

function ensureRuntimeDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, file)
}

function readJson(file, initial) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return initial
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err?.code === 'ESRCH') return false
    return err?.code === 'EPERM'
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function acquireLock(lockPath) {
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(fd, `${process.pid}\n`)
      closeSync(fd)
      return () => {
        try {
          unlinkSync(lockPath)
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err
        }
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      try {
        const stat = readFileSync(lockPath, 'utf8')
        const owner = Number(stat.trim())
        if (pidAlive(owner)) {
          if (Date.now() > deadline) throw new Error(`lock timeout: ${lockPath}`)
          sleepSync(25)
          continue
        }
        unlinkSync(lockPath)
      } catch {
        if (Date.now() > deadline) throw new Error(`lock timeout: ${lockPath}`)
        sleepSync(25)
      }
    }
  }
}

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

function routerFile(dir) {
  return path.join(dir, 'routers.json')
}

function dbFileKey(db) {
  return encodeURIComponent(db)
}

function ownerFile(dir, db) {
  return path.join(dir, `${dbFileKey(db)}.owners.json`)
}

function lockFile(dir, name) {
  return path.join(dir, `${name}.lock`)
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function requestJson(port, pathname, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'GET', timeout: timeoutMs },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(undefined)
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            resolve(undefined)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(undefined))
    req.end()
  })
}

async function health(port, pathname = '/global/health') {
  const body = await requestJson(port, pathname, 1500)
  return Boolean(body && (body.healthy === true || body.ok === true))
}

async function routerReady(port) {
  const body = await requestJson(port, '/__oc/owners', 1500)
  return Boolean(body && typeof body.db === 'string' && Number.isInteger(body.routerPid))
}

async function waitHealth(port, pathname = '/global/health', timeoutMs = HEALTH_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await health(port, pathname)) return true
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return false
}

function readRouters(dir) {
  return readJson(routerFile(dir), { entries: {} })
}

function writeRouters(dir, data) {
  atomicWrite(routerFile(dir), JSON.stringify(data, null, 2))
}

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/)
  let event = 'message'
  const data = []
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (data.length === 0) return undefined
  const raw = data.join('\n')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  return { event, raw, parsed }
}

function sessionIdFromPath(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const index = parts.indexOf('session')
  if (index >= 0 && parts[index + 1] && /^ses_/.test(parts[index + 1])) return parts[index + 1]
  return undefined
}

function requestIdFromPath(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const normalized = parts[0] === 'api' ? parts.slice(1) : parts
  const index = normalized.findIndex((p) => p === 'permission' || p === 'question')
  if (index < 0) return { kind: undefined, id: undefined }
  if (normalized[0] === 'permission' || normalized[0] === 'question') {
    const id = normalized[1]
    if (normalized[2] === 'reply' || normalized[2] === 'reject') {
      return { kind: normalized[0], id }
    }
  }
  if (normalized[0] === 'permissions' && normalized[1]) return { kind: 'permission', id: normalized[1] }
  if (normalized.length >= 5 && normalized[0] === 'session' && normalized[2] === 'permission') {
    return { kind: 'permission', id: normalized[3] }
  }
  if (normalized.length >= 5 && normalized[0] === 'session' && normalized[2] === 'question') {
    return { kind: 'question', id: normalized[3] }
  }
  return { kind: normalized[index], id: normalized[index + 1] }
}

function isListPath(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const normalized = parts[0] === 'api' ? parts.slice(1) : parts
  if (normalized.length === 1 && (normalized[0] === 'permission' || normalized[0] === 'question')) {
    return normalized[0]
  }
  if (
    parts.length === 3 &&
    parts[0] === 'api' &&
    (parts[1] === 'permission' || parts[1] === 'question') &&
    parts[2] === 'request'
  ) {
    return parts[1]
  }
  return undefined
}

function isSessionCreate(method, pathname) {
  if (method !== 'POST') return false
  const parts = pathname.split('/').filter(Boolean)
  return (parts.length === 1 && parts[0] === 'session') || (parts.length === 2 && parts[0] === 'api' && parts[1] === 'session')
}

function isStatusPath(pathname) {
  return pathname === '/session/status' || pathname === '/api/session/status'
}

function forwardRequest(req, res, port, pathWithQuery, extraHeaders = {}) {
  return new Promise((resolve) => {
    const headers = { ...req.headers, host: `127.0.0.1:${port}`, ...extraHeaders }
    delete headers.connection
    const upstream = http.request(
      { host: '127.0.0.1', port, path: pathWithQuery, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
        upRes.on('end', () => resolve(upRes.statusCode ?? 502))
        upRes.on('error', () => resolve(upRes.statusCode ?? 502))
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'owner request failed' }))
      }
      resolve(502)
    })
    req.pipe(upstream)
  })
}

function fetchJson(port, pathWithQuery, method = 'GET', body) {
  return new Promise((resolve) => {
    const headers = { host: `127.0.0.1:${port}`, accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const req = http.request(
      { host: '127.0.0.1', port, path: pathWithQuery, method, headers, timeout: 3000 },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = undefined
          }
          resolve({ status: res.statusCode ?? 502, parsed, raw, headers: res.headers })
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve({ status: 502, parsed: undefined, raw: '', headers: {} }))
    if (body !== undefined) req.write(body)
    req.end()
  })
}

class Router {
  constructor(db, opencode, dir) {
    this.db = db
    this.opencode = opencode
    this.dir = dir
    this.owners = new Map()
    this.control = undefined
    this.requestOwners = new Map()
    this.clients = new Set()
    this.upstreams = new Map()
    this.lastUsed = new Map()
    this.startingOwners = new Map()
    this.startingControl = undefined
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.log(`request failed ${req.method} ${req.url}: ${err?.message ?? err}`)
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'router request failed' }))
        }
      })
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

  loadOwners() {
    const data = readJson(ownerFile(this.dir, this.db), { owners: {} })
    for (const [sessionID, entry] of Object.entries(data.owners ?? {})) {
      if (!pidAlive(entry.pid)) continue
      this.owners.set(sessionID, { ...entry, child: undefined })
      // The last use is not stored, so a new router gives each owner a full idle period.
      this.lastUsed.set(sessionID, Date.now())
    }
  }

  saveOwners() {
    const owners = {}
    for (const [sessionID, entry] of this.owners) {
      owners[sessionID] = {
        pid: entry.pid,
        port: entry.port,
        directory: entry.directory,
        sessionDirectory: entry.sessionDirectory,
        startedAt: entry.startedAt,
      }
    }
    atomicWrite(ownerFile(this.dir, this.db), JSON.stringify({ owners }, null, 2))
  }

  async spawnServe(cwd) {
    const port = await allocatePort()
    const logPath = path.join(this.dir, `oc-serve-${dbFileKey(this.db)}-${port}.log`)
    const fd = openSync(logPath, 'a', 0o600)
    let cwdPath = process.cwd()
    if (cwd) {
      try {
        if (statSync(cwd).isDirectory()) cwdPath = cwd
      } catch (err) {
        if (err?.code !== 'ENOENT') this.log(`cwd check failed ${cwd}: ${err.message}`)
      }
    }
    const child = spawn(
      this.opencode,
      ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      {
        cwd: cwdPath,
        env: { ...process.env, OPENCODE_DB: this.db },
        detached: true,
        stdio: ['ignore', fd, fd],
      },
    )
    closeSync(fd)
    child.unref()
    const ok = await waitHealth(port)
    if (!ok) {
      try {
        process.kill(child.pid, 'SIGKILL')
      } catch (err) {
        if (err?.code !== 'ESRCH') this.log(`kill failed for ${child.pid}: ${err.message}`)
      }
      throw new Error(`opencode serve did not become healthy on port ${port}`)
    }
    return { pid: child.pid, port, child }
  }

  async ensureControl() {
    if (this.control && pidAlive(this.control.pid) && (await health(this.control.port))) {
      return this.control
    }
    if (this.control && !pidAlive(this.control.pid)) this.control = undefined
    if (!this.startingControl) {
      this.startingControl = this.spawnServe(undefined)
        .then((entry) => {
          this.control = entry
          this.attachUpstream('control', entry.port)
          return entry
        })
        .finally(() => {
          this.startingControl = undefined
        })
    }
    return this.startingControl
  }

  async ensureOwner(sessionID, directory, validateSession = false) {
    const existing = this.owners.get(sessionID)
    if (existing && pidAlive(existing.pid) && (await health(existing.port))) {
      this.lastUsed.set(sessionID, Date.now())
      this.log(`load owner-reuse session=${sessionID} pid=${existing.pid} port=${existing.port}`)
      return existing
    }
    if (existing) {
      this.owners.delete(sessionID)
      this.saveOwners()
      this.detachUpstream(`owner:${sessionID}`)
    }
    let sessionDirectory = directory
    if (validateSession) {
      const control = await this.ensureControl()
      const search = directory ? `?directory=${encodeURIComponent(directory)}` : ''
      const check = await fetchJson(
        control.port,
        `/session/${encodeURIComponent(sessionID)}${search}`,
      )
      this.log(`load validate session=${sessionID} status=${check.status}`)
      if (check.status === 404) {
        const error = new Error(`session not found: ${sessionID}`)
        error.response = check
        throw error
      }
      if (typeof check.parsed?.directory === 'string') sessionDirectory = check.parsed.directory
    }
    if (!this.startingOwners.has(sessionID)) {
      const spawnStartedAt = Date.now()
      this.log(`load owner-spawn-start session=${sessionID} directory=${directory ?? ''}`)
      const task = this.spawnServe(sessionDirectory)
        .then((entry) => {
          const record = { ...entry, directory: directory ?? '', sessionDirectory, startedAt: Date.now() }
          this.owners.set(sessionID, record)
          this.lastUsed.set(sessionID, Date.now())
          this.saveOwners()
          this.attachUpstream(`owner:${sessionID}`, record.port, sessionID)
          this.log(`load owner-spawn-ready session=${sessionID} pid=${record.pid} port=${record.port} ms=${Date.now() - spawnStartedAt}`)
          return record
        })
        .finally(() => {
          this.startingOwners.delete(sessionID)
        })
      this.startingOwners.set(sessionID, task)
    }
    return this.startingOwners.get(sessionID)
  }

  attachUpstream(key, port, sessionID) {
    if (this.upstreams.has(key)) return
    const state = {
      closed: false,
      request: undefined,
      retry: undefined,
      close: () => {
        state.closed = true
        if (state.retry) clearTimeout(state.retry)
        state.retry = undefined
        state.request?.destroy()
      },
    }
    this.upstreams.set(key, state)
    const scheduleReconnect = () => {
      if (state.closed || state.retry) return
      state.retry = setTimeout(() => {
        state.retry = undefined
        connect()
      }, 500)
      state.retry.unref?.()
    }
    const connect = () => {
      if (state.closed) return
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/global/event',
          method: 'GET',
          headers: { accept: 'text/event-stream', host: `127.0.0.1:${port}` },
        },
        (res) => {
          if (state.closed) {
            res.resume()
            return
          }
          res.setEncoding('utf8')
          let buffer = ''
          res.on('data', (chunk) => {
            buffer += chunk
            for (;;) {
              const lf = buffer.indexOf('\n\n')
              const crlf = buffer.indexOf('\r\n\r\n')
              let index = -1
              let length = 0
              if (lf >= 0 && (crlf < 0 || lf < crlf)) {
                index = lf
                length = 2
              } else if (crlf >= 0) {
                index = crlf
                length = 4
              }
              if (index < 0) break
              const block = buffer.slice(0, index)
              buffer = buffer.slice(index + length)
              this.onUpstreamBlock(block, key, sessionID)
            }
          })
          res.on('end', scheduleReconnect)
          res.on('error', scheduleReconnect)
        },
      )
      state.request = req
      req.on('error', scheduleReconnect)
      req.end()
    }
    connect()
  }

  detachUpstream(key) {
    const upstream = this.upstreams.get(key)
    if (upstream) upstream.close()
    this.upstreams.delete(key)
  }

  onUpstreamBlock(block, key, sessionID) {
    if (!block.trim()) return
    const frame = parseSseBlock(block)
    if (frame?.parsed) {
      const payload = frame.parsed.payload ?? frame.parsed
      if (payload.type === 'server.connected' || payload.type === 'server.heartbeat') return
      if (payload.type === 'permission.asked' || payload.type === 'permission.v2.asked') {
        const id = payload.properties?.id ?? payload.properties?.requestID
        if (typeof id === 'string' && sessionID) this.requestOwners.set(id, sessionID)
      }
      if (payload.type === 'question.asked' || payload.type === 'question.v2.asked') {
        const id = payload.properties?.id ?? payload.properties?.requestID
        if (typeof id === 'string' && sessionID) this.requestOwners.set(id, sessionID)
      }
      if (payload.type === 'permission.replied' || payload.type === 'permission.v2.replied') {
        const id = payload.properties?.requestID ?? payload.properties?.id
        if (typeof id === 'string') this.requestOwners.delete(id)
      }
      if (payload.type === 'question.replied' || payload.type === 'question.rejected' || payload.type === 'question.v2.replied' || payload.type === 'question.v2.rejected') {
        const id = payload.properties?.requestID ?? payload.properties?.id
        if (typeof id === 'string') this.requestOwners.delete(id)
      }
    }
    this.broadcast(block)
  }

  broadcast(block) {
    const frame = `${block}\n\n`
    for (const client of this.clients) {
      if (!client.destroyed) {
        try {
          client.write(frame)
        } catch (err) {
          if (err?.code !== 'EPIPE' && err?.code !== 'ECONNRESET') {
            this.log(`client write failed: ${err.message}`)
          }
          client.destroyed = true
        }
      }
    }
  }

  handleEventStream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(
      sseFrame({
        directory: 'global',
        payload: { id: `evt_${randomUUID().replaceAll('-', '')}`, type: 'server.connected', properties: {} },
      }),
    )
    const client = { write: (data) => res.write(data), destroy: () => res.end(), destroyed: false }
    this.clients.add(client)
    const heartbeat = setInterval(() => {
      if (client.destroyed) return
      client.write(
        sseFrame({
          directory: 'global',
          payload: { id: `evt_${randomUUID().replaceAll('-', '')}`, type: 'server.heartbeat', properties: {} },
        }),
      )
    }, 10_000)
    heartbeat.unref?.()
    return new Promise((resolve) => {
      const cleanup = () => {
        clearInterval(heartbeat)
        client.destroyed = true
        this.clients.delete(client)
        resolve()
      }
      req.on('aborted', cleanup)
      res.on('close', cleanup)
      res.on('error', cleanup)
    })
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
        if (this.owners.get(sessionID) === owner) this.saveOwners()
      } else if (session.status !== 404) {
        this.log(`directory lookup failed session=${sessionID} status=${session.status}`)
        return { status: 502, parsed: undefined }
      }
    }
    const search = owner.sessionDirectory
      ? `?directory=${encodeURIComponent(owner.sessionDirectory)}`
      : ''
    return fetchJson(owner.port, `/session/status${search}`)
  }

  async aggregateStatus() {
    const merged = {}
    const control = await this.ensureControl()
    const results = await Promise.all([
      fetchJson(control.port, '/session/status'),
      ...[...this.owners].map(([sessionID, owner]) => this.ownerStatus(sessionID, owner)),
    ])
    for (const result of results) {
      if (result.status === 200 && result.parsed && typeof result.parsed === 'object' && !Array.isArray(result.parsed)) {
        Object.assign(merged, result.parsed)
      }
    }
    return merged
  }

  async aggregateList(kind, search) {
    const merged = new Map()
    const control = await this.ensureControl()
    // Asking an owner about another directory makes it load that whole project first.
    const wanted = new URLSearchParams(search).get('directory')
    const owners = [...this.owners.values()].filter(
      (o) => !wanted || !o.sessionDirectory || path.resolve(o.sessionDirectory) === path.resolve(wanted),
    )
    const ports = [control.port, ...owners.map((o) => o.port)]
    const pathname = `${kind === 'permission' ? (search.includes('api=1') ? '/api/permission/request' : '/permission') : search.includes('api=1') ? '/api/question/request' : '/question'}`
    const target = `${pathname}${search ? `?${search}` : ''}`
    const results = await Promise.all(ports.map((port) => fetchJson(port, target)))
    for (const result of results) {
      if (result.status !== 200) continue
      const items = Array.isArray(result.parsed)
        ? result.parsed
        : Array.isArray(result.parsed?.data)
          ? result.parsed.data
          : []
      for (const item of items) {
        const id = item?.id ?? item?.requestID
        if (typeof id === 'string' && !merged.has(id)) merged.set(id, item)
      }
    }
    return [...merged.values()]
  }

  async handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/__oc/owners') {
      const owners = [...this.owners.entries()].map(([sessionID, entry]) => ({
        sessionID,
        pid: entry.pid,
        port: entry.port,
        directory: entry.directory,
        status: 'unknown',
        clients: this.clients.size,
      }))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          db: this.db,
          routerPid: process.pid,
          controlPid: this.control?.pid,
          controlPort: this.control?.port,
          owners,
        }),
      )
      return
    }
    if (pathname === '/global/health' && !this.control) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ healthy: true }))
      return
    }
    if (req.method === 'GET' && pathname === '/global/event') {
      return this.handleEventStream(req, res)
    }
    if (req.method === 'GET' && isStatusPath(pathname)) {
      const merged = await this.aggregateStatus()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(merged))
      return
    }
    const listKind = req.method === 'GET' ? isListPath(pathname) : undefined
    if (listKind) {
      const params = new URLSearchParams(url.search)
      const api = pathname.startsWith('/api/')
      params.delete('api')
      if (api) params.set('api', '1')
      const items = await this.aggregateList(listKind, params.toString())
      res.writeHead(200, { 'content-type': 'application/json' })
      if (api) res.end(JSON.stringify({ data: items }))
      else res.end(JSON.stringify(items))
      return
    }
    if (isSessionCreate(req.method, pathname)) {
      const control = await this.ensureControl()
      const chunks = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      await new Promise((resolve) => req.on('end', resolve))
      const body = Buffer.concat(chunks)
      const result = await fetchJson(control.port, `${pathname}${url.search}`, 'POST', body)
      const sessionID = result.parsed?.id ?? result.parsed?.data?.id
      if (result.status >= 200 && result.status < 300 && typeof sessionID === 'string') {
        const directory =
          result.parsed?.directory ??
          result.parsed?.data?.directory ??
          url.searchParams.get('directory') ??
          undefined
        await this.ensureOwner(sessionID, directory).catch((err) => this.log(`owner start failed ${sessionID}: ${err.message}`))
      }
      res.writeHead(result.status, { 'content-type': result.headers['content-type'] ?? 'application/json' })
      res.end(result.raw)
      return
    }
    const sessionID = sessionIdFromPath(pathname)
    if (sessionID) {
      const directory = url.searchParams.get('directory') ?? undefined
      const startedAt = Date.now()
      this.log(`load request-start session=${sessionID} ${req.method} ${pathname}${url.search}`)
      let owner
      try {
        owner = await this.ensureOwner(sessionID, directory, true)
      } catch (err) {
        if (err?.response) {
          this.log(`load request-done session=${sessionID} status=${err.response.status} ms=${Date.now() - startedAt}`)
          res.writeHead(err.response.status, {
            'content-type': err.response.headers['content-type'] ?? 'application/json',
          })
          res.end(err.response.raw)
          return
        }
        throw err
      }
      this.lastUsed.set(sessionID, Date.now())
      const status = await forwardRequest(req, res, owner.port, `${pathname}${url.search}`)
      this.log(`load request-done session=${sessionID} status=${status} ms=${Date.now() - startedAt}`)
      return
    }
    const requestInfo = requestIdFromPath(pathname)
    if (requestInfo.id && (req.method === 'POST' || req.method === 'DELETE')) {
      const session = this.requestOwners.get(requestInfo.id)
      if (session && this.owners.has(session)) {
        await forwardRequest(req, res, this.owners.get(session).port, `${pathname}${url.search}`)
        return
      }
      const chunks = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      await new Promise((resolve) => req.on('end', resolve))
      const body = Buffer.concat(chunks)
      for (const owner of this.owners.values()) {
        const result = await fetchJson(owner.port, `${pathname}${url.search}`, req.method, body)
        if (result.status >= 200 && result.status < 300) {
          res.writeHead(result.status, { 'content-type': result.headers['content-type'] ?? 'application/json' })
          res.end(result.raw)
          return
        }
      }
    }
    const control = await this.ensureControl()
    await forwardRequest(req, res, control.port, `${pathname}${url.search}`)
  }

  startReaper() {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const [sessionID, owner] of [...this.owners]) {
        if (!pidAlive(owner.pid)) {
          this.owners.delete(sessionID)
          this.saveOwners()
          this.detachUpstream(`owner:${sessionID}`)
          continue
        }
        const last = this.lastUsed.get(sessionID) ?? owner.startedAt
        if (now - owner.startedAt < OWNER_MIN_LIFETIME_MS) continue
        if (now - last < OWNER_IDLE_REAP_MS) continue
        this.reapOwner(sessionID, owner)
      }
    }, 60_000)
    timer.unref?.()
  }

  async reapOwner(sessionID, owner) {
    const result = await this.ownerStatus(sessionID, owner)
    if (result.status !== 200 || !result.parsed || typeof result.parsed !== 'object') {
      this.log(`reap skipped session=${sessionID}: status check failed (${result.status})`)
      return
    }
    // Any running session counts, because subagents run in the same owner.
    const busy = Object.values(result.parsed).some((s) => s?.type === 'busy' || s?.type === 'retry')
    if (busy) return
    this.stopOwner(sessionID, owner)
  }

  stopOwner(sessionID, owner) {
    try {
      process.kill(owner.pid, 'SIGTERM')
    } catch (err) {
      if (err?.code !== 'ESRCH') this.log(`stop owner failed for ${owner.pid}: ${err.message}`)
    }
    const timer = setTimeout(() => {
      try {
        process.kill(owner.pid, 'SIGKILL')
      } catch (err) {
        if (err?.code !== 'ESRCH') this.log(`kill owner failed for ${owner.pid}: ${err.message}`)
      }
    }, 2000)
    timer.unref?.()
    this.owners.delete(sessionID)
    this.saveOwners()
    this.detachUpstream(`owner:${sessionID}`)
  }

  async listen(port) {
    this.loadOwners()
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    const actualPort = typeof address === 'object' && address ? address.port : port
    await this.ensureControl().catch((err) => this.log(`control start failed: ${err.message}`))
    for (const [sessionID, owner] of this.owners) {
      this.attachUpstream(`owner:${sessionID}`, owner.port, sessionID)
    }
    this.startReaper()
    this.log(`listening port=${actualPort}`)
    process.on('SIGTERM', () => this.shutdown())
    process.on('SIGINT', () => this.shutdown())
    return actualPort
  }

  shutdown() {
    for (const owner of this.owners.values()) {
      try {
        process.kill(owner.pid, 'SIGTERM')
      } catch (err) {
        if (err?.code !== 'ESRCH') this.log(`shutdown owner failed for ${owner.pid}: ${err.message}`)
      }
    }
    if (this.control) {
      try {
        process.kill(this.control.pid, 'SIGTERM')
      } catch (err) {
        if (err?.code !== 'ESRCH') this.log(`shutdown control failed for ${this.control.pid}: ${err.message}`)
      }
    }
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
  }
  return args
}

async function ensureRouter(args) {
  const dir = runtimeDir()
  ensureRuntimeDir(dir)
  const db = args.db
  if (!db) throw new Error('--db is required')
  const opencode = opencodeBin(args.opencode)
  const release = acquireLock(lockFile(dir, 'routers'))
  try {
    const data = readRouters(dir)
    const existing = data.entries?.[db]
    if (existing && pidAlive(existing.pid) && (await routerReady(existing.port))) {
      return `http://127.0.0.1:${existing.port}`
    }
    requireWorkspaceRoot()
    if (existing) delete data.entries[db]
    const port = args.port || (await allocatePort())
    const logPath = path.join(dir, `router-${dbFileKey(db)}.log`)
    const fd = openSync(logPath, 'a', 0o600)
    const script = fileURLToPath(import.meta.url)
    const child = spawn(
      process.execPath,
      [script, 'serve', '--db', db, '--opencode', opencode, '--port', String(port)],
      { env: { ...process.env }, detached: true, stdio: ['ignore', fd, fd] },
    )
    closeSync(fd)
    child.unref()
    const deadline = Date.now() + 20_000
    let ready = false
    while (Date.now() < deadline) {
      if (!pidAlive(child.pid)) throw new Error('router daemon exited during startup')
      if (await routerReady(port)) {
        ready = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    if (!ready) throw new Error('router daemon did not become healthy')
    data.entries = data.entries ?? {}
    data.entries[db] = { pid: child.pid, port, startedAt: Date.now(), opencode }
    writeRouters(dir, data)
    return `http://127.0.0.1:${port}`
  } finally {
    release()
  }
}

async function stopRouter(args) {
  const dir = runtimeDir()
  const db = args.db
  if (!db) throw new Error('--db is required')
  const release = acquireLock(lockFile(dir, 'routers'))
  try {
    const data = readRouters(dir)
    const existing = data.entries?.[db]
    if (!existing) return
    if (pidAlive(existing.pid)) {
      try {
        process.kill(existing.pid, 'SIGTERM')
      } catch (err) {
        if (err?.code !== 'ESRCH') {
          process.stderr.write(`oc-session-router: stop router ${existing.pid} failed: ${err.message}\n`)
        }
      }
    }
    delete data.entries[db]
    writeRouters(dir, data)
  } finally {
    release()
  }
}

async function serveRouter(args) {
  requireWorkspaceRoot()
  const dir = runtimeDir()
  ensureRuntimeDir(dir)
  const db = args.db
  if (!db) throw new Error('--db is required')
  const opencode = opencodeBin(args.opencode)
  const router = new Router(db, opencode, dir)
  const port = args.port || (await allocatePort())
  await router.listen(port)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'ensure') {
    const url = await ensureRouter(args)
    process.stdout.write(`${url}\n`)
    return
  }
  if (args.command === 'stop') {
    await stopRouter(args)
    return
  }
  if (args.command === 'serve') {
    await serveRouter(args)
    return
  }
  if (args.command === 'owners') {
    const dir = runtimeDir()
    const existing = readRouters(dir).entries?.[args.db]
    if (!existing || !pidAlive(existing.pid)) {
      process.stdout.write('{}\n')
      return
    }
    const body = await requestJson(existing.port, '/__oc/owners', 5000)
    process.stdout.write(`${JSON.stringify(body ?? {})}\n`)
    return
  }
  throw new Error('usage: oc-session-router.mjs ensure|stop|serve|owners --db <db> [--opencode <path>] [--port <n>]')
}

main().catch((err) => {
  process.stderr.write(`oc-session-router: ${err?.message ?? err}\n`)
  process.exit(1)
})
