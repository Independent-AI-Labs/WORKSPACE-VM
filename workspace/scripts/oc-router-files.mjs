// Runtime files of the session router: the router registry and the saved servers of each database.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runsCommand } from './oc-process.mjs'

const STOP_TIMEOUT_MS = 5_000

export function runtimeDir() {
  const base = process.env.XDG_RUNTIME_DIR
  const dir =
    base && base.length > 0
      ? path.join(base, 'workspace-oc-router')
      : path.join(os.tmpdir(), `workspace-oc-router-${process.getuid?.() ?? 0}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
}

function readJson(file, initial) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return initial
    throw err
  }
  return JSON.parse(text)
}

export function dbFileKey(db) {
  return encodeURIComponent(db)
}

export function lockFile(dir, name) {
  return path.join(dir, `${name}.lock`)
}

export function registryFile(dir) {
  return path.join(dir, 'routers.json')
}

export function readRouters(dir) {
  return { entries: {}, ...readJson(registryFile(dir), {}) }
}

export function writeRouters(dir, data) {
  writeJson(registryFile(dir), data)
}

function serversFile(dir, db) {
  return path.join(dir, `${dbFileKey(db)}.owners.json`)
}

export function contextFile(dir, db) {
  return path.join(dir, `${dbFileKey(db)}.contexts.json`)
}

/** Files written by older routers have owners only. */
export function readServers(dir, db) {
  return { owners: {}, control: undefined, starting: [], ...readJson(serversFile(dir, db), {}) }
}

export function writeServers(dir, db, data) {
  writeJson(serversFile(dir, db), data)
}

export function routerCommandWords(db) {
  return ['oc-session-router.mjs', 'serve', db]
}

export function serverRuns(entry) {
  return Boolean(entry) && runsCommand(entry.pid, ['serve', String(entry.port)])
}

/** Returns once the process is gone, so that its entry never disappears while it still runs. */
export async function stopProcess(pid, words) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!runsCommand(pid, words)) return
    try {
      process.kill(pid, signal)
    } catch (err) {
      if (err.code !== 'ESRCH') throw err
    }
    const deadline = Date.now() + STOP_TIMEOUT_MS
    while (runsCommand(pid, words) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  if (runsCommand(pid, words)) throw new Error(`process ${pid} did not stop`)
}

export async function stopServer(entry) {
  await stopProcess(entry.pid, ['serve', String(entry.port)])
}

/** Stops every server a router saved. Only for use when that router is gone. */
export async function stopSavedServers(dir, db) {
  const { owners, control, starting } = readServers(dir, db)
  const servers = [...Object.values(owners), control, ...starting].filter(serverRuns)
  await Promise.all(servers.map(stopServer))
  writeServers(dir, db, { owners: {}, starting: [] })
}
