// Locks and process checks shared by the OpenCode 1 and OpenCode 2 session routers.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve } from 'node:path'

const LOCK_RETRY_MS = 50
const LIVE_RETRY_MS = 250
const LIVE_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 1_500
const WATCH_MS = 10_000
const BACKOFF_FIRST_MS = 1_000
const BACKOFF_MAX_MS = 30_000

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function tryBind(name) {
  return new Promise((done, reject) => {
    const server = createServer((socket) => socket.destroy())
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') done(undefined)
      else reject(error)
    })
    server.listen(name, () => done(server))
  })
}

// The lock is a Linux abstract socket. The kernel allows one holder and frees it
// when that process dies, so there is no stale lock file to judge or remove.
export async function acquireLock(path, timeoutMs) {
  const name = `\0oc2-lock-${createHash('sha256').update(resolve(path)).digest('hex')}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const server = await tryBind(name)
    if (server) return () => new Promise((done) => server.close(done))
    if (Date.now() > deadline) throw new Error(`timed out waiting for lock: ${path}`)
    await sleep(LOCK_RETRY_MS)
  }
}

/** True when pid still runs the recorded command. A PID alone can belong to a new program. */
export function runsCommand(pid, words) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  let args
  try {
    args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false
    throw error
  }
  return words.every((word) => args.some((arg) => arg === word || arg.endsWith(`/${word}`)))
}

export function envMs(name, initial) {
  const raw = process.env[name]
  if (!raw) return initial
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got ${raw}`)
  return value
}

/** The request cannot be served now, but the same request may work later. */
export class Unavailable extends Error {
  constructor(message, retryAfterMs = 3_000) {
    super(message)
    this.retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000))
  }
}

/** Limits how long a request waits. The task itself continues for the next request. */
export async function bounded(task, label, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Unavailable(`the server of ${label} is still starting`)), timeoutMs)
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Spaces out repeated failed starts, separately for each key. */
export class StartBackoff {
  constructor() {
    this.failures = new Map()
  }

  async run(key, start) {
    const failed = this.failures.get(key)
    const wait = failed ? failed.retryAt - performance.now() : 0
    if (wait > 0) throw new Unavailable(failed.reason, wait)
    try {
      const result = await start()
      this.failures.delete(key)
      return result
    } catch (error) {
      const count = (failed?.count ?? 0) + 1
      const delay = Math.min(BACKOFF_FIRST_MS * 2 ** (count - 1), BACKOFF_MAX_MS)
      this.failures.set(key, { count, retryAt: performance.now() + delay, reason: error.message })
      throw new Unavailable(error.message, delay)
    }
  }
}

/**
 * Tells slow servers from stuck ones. Only unbroken silence for stuckMs counts as stuck.
 * Silence is measured on a clock that stops while the machine sleeps.
 */
export class Liveness {
  /** check(entry, timeoutMs) asks the server; stop(entry) returns once it is gone. */
  constructor({ stuckMs, check, stop, log }) {
    Object.assign(this, { stuckMs, check, stop, log })
    this.unansweredSince = new WeakMap()
  }

  async probe(entry, timeoutMs) {
    const began = performance.now()
    const answered = await this.check(entry, timeoutMs)
    if (answered) this.unansweredSince.delete(entry)
    else if (!this.unansweredSince.has(entry)) this.unansweredSince.set(entry, began)
    return answered
  }

  /** Notices servers that recover between requests. */
  watch(entries) {
    const sample = () => {
      for (const entry of entries()) {
        this.probe(entry, WATCH_MS).catch((error) => this.log(`watch failed pid=${entry.pid}: ${error.message}`))
      }
    }
    setInterval(sample, Math.min(WATCH_MS, this.stuckMs)).unref()
  }

  /**
   * Returns false when the server is gone, or was stopped because it is stuck. A server that has
   * not answered for a shorter time is kept, because it may only be slow.
   */
  async isLive(label, entry) {
    const deadline = performance.now() + LIVE_TIMEOUT_MS
    for (;;) {
      if (!runsCommand(entry.pid, ['serve', String(entry.port)])) return false
      if (await this.probe(entry, PROBE_TIMEOUT_MS)) return true
      const now = performance.now()
      const unansweredMs = now - (this.unansweredSince.get(entry) ?? now)
      if (unansweredMs >= this.stuckMs) {
        this.log(`stopping stuck server of ${label} pid=${entry.pid}: no answer for ${Math.round(unansweredMs)} ms`)
        await this.stop(entry)
        return false
      }
      if (now >= deadline) throw new Unavailable(`the server of ${label} (pid ${entry.pid}) is running but does not answer`)
      await sleep(LIVE_RETRY_MS)
    }
  }
}

/**
 * Waits for a recorded router to answer. Returns false only when the process is gone. A live
 * process that does not answer is an error, because replacing it would run the same work twice.
 */
export async function waitForLive(label, pid, words, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!runsCommand(pid, words)) return false
    if (await check()) return true
    if (Date.now() >= deadline) {
      throw new Error(`${label} (pid ${pid}) is running but did not answer for ${timeoutMs} ms; it was not replaced`)
    }
    await sleep(LIVE_RETRY_MS)
  }
}
