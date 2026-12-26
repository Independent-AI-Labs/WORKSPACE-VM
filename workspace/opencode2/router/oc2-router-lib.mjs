// Shared helpers for the oc2 router: logging, registry files, locks, and server checks.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createSocketServer } from "node:net"
import { join, resolve } from "node:path"

const LOCK_RETRY_MS = 50

export function log(message) {
  process.stderr.write(`${new Date().toISOString()} [oc2-router] ${message}\n`)
}

export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

export function runtimeBase(home) {
  return join(home, "run", "router")
}

// A missing file is a normal first start. A damaged file is reported and rebuilt.
export function readJson(path, initial) {
  if (!existsSync(path)) return initial
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    log(`ignoring unreadable registry ${path}: ${errorText(error)}`)
    return initial
  }
}

export function writeJsonAtomic(path, value) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code === "EPERM") return true
    throw error
  }
}

export function signalPid(pid, signal) {
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (error.code !== "ESRCH") log(`${signal} failed for pid ${pid}: ${errorText(error)}`)
  }
}

export async function terminate(pid, graceMs = 3000) {
  signalPid(pid, "SIGTERM")
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return
    await sleep(50)
  }
  signalPid(pid, "SIGKILL")
}

export function passwordFor(home) {
  const path = join(home, "run", "server-password")
  if (!existsSync(path)) return ""
  return readFileSync(path, "utf8").trim()
}

export function authHeaders(password) {
  if (!password) return {}
  return { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
}

export async function getJson(port, path, password, timeoutMs = 5000) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: authHeaders(password),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  const type = response.headers.get("content-type") ?? ""
  // OpenCode 2 answers unknown routes with a 200 HTML page, so the type matters.
  const body = type.includes("json") && text ? JSON.parse(text) : undefined
  return { status: response.status, body }
}

// The PID in the reply proves that the port still belongs to the recorded process.
async function pidMatches(port, path, field, password, pid) {
  try {
    const { status, body } = await getJson(port, path, password, 2000)
    return { ok: status === 200 && body?.[field] === pid, detail: `status ${status}, pid ${body?.[field]}` }
  } catch (error) {
    return { ok: false, detail: errorText(error) }
  }
}

export function checkServer(entry, password) {
  return pidMatches(entry.port, "/api/info", "pid", password, entry.pid)
}

export function checkRouter(entry, password) {
  return pidMatches(entry.port, "/__oc2/owners", "routerPid", password, entry.pid)
}

export async function waitUntilHealthy(check, entry, password, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let detail = "no check ran"
  while (Date.now() < deadline) {
    const result = await check(entry, password)
    if (result.ok) return
    detail = result.detail
    if (!pidAlive(entry.pid)) throw new Error(`process ${entry.pid} exited during startup (${detail})`)
    await sleep(100)
  }
  throw new Error(`process ${entry.pid} not healthy after ${timeoutMs} ms (${detail})`)
}

// Config, providers and plugins load after the port opens. Until the plugin list is
// filled, the server reports a wrong default model.
export async function waitUntilSettled(port, directory, password, timeoutMs) {
  const path = `/api/plugin?location[directory]=${encodeURIComponent(directory)}`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const { status, body } = await getJson(port, path, password, timeoutMs)
    if (status !== 200) throw new Error(`plugin list returned status ${status}`)
    if (body?.data?.length > 0) return true
    await sleep(50)
  }
  return false
}

export function freePort() {
  return new Promise((done, reject) => {
    const server = createHttpServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

function tryBind(name) {
  return new Promise((done, reject) => {
    const server = createSocketServer((socket) => socket.destroy())
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") done(undefined)
      else reject(error)
    })
    server.listen(name, () => done(server))
  })
}

// The lock is a Linux abstract socket. The kernel allows one holder and frees it
// when that process dies, so there is no stale lock file to judge or remove.
export async function acquireLock(path, timeoutMs) {
  const name = `\0oc2-lock-${createHash("sha256").update(resolve(path)).digest("hex")}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const server = await tryBind(name)
    if (server) return () => new Promise((done) => server.close(done))
    if (Date.now() > deadline) throw new Error(`timed out waiting for lock: ${path}`)
    await sleep(LOCK_RETRY_MS)
  }
}
