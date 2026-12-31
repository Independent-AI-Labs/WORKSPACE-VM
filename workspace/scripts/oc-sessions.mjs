// Lists the OpenCode sessions of one machine and restarts idle ones. Prints one JSON document.
// It imports only Node modules, because oc_sessions.py also sends its text into VMs.
//
//   list registry|scan                         routers from the registries, or from all processes
//   restart oc|oc2 <port> <session> <dir>      restart one idle session
//   restart-router <db>                        restart an idle OpenCode 2 router with its sessions
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const STATUS_TIMEOUT_MS = 10_000
// A server gets three minutes to start before its router gives up.
const RESTART_TIMEOUT_MS = 200_000
const EXIT_TIMEOUT_MS = 20_000
const CLOCK_TICKS = 100
const ROUTERS = { 'oc-session-router.mjs': 'oc', 'oc2-router.mjs': 'oc2' }
const OWNERS_PATH = { oc: '/__oc/owners', oc2: '/__oc2/owners' }
const RESTART_PATH = { oc: '/__oc/restart', oc2: '/__oc2/restart' }

function gone(error) {
  return error.code === 'ENOENT' || error.code === 'ESRCH'
}

function readProc(pid, name) {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8')
  } catch (error) {
    if (gone(error)) return undefined
    throw error
  }
}

function commandOf(pid) {
  return (readProc(pid, 'cmdline') ?? '').split('\0')
}

function option(args, name) {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}

function environmentOf(pid) {
  const entries = (readProc(pid, 'environ') ?? '').split('\0').filter((item) => item.includes('='))
  return Object.fromEntries(entries.map((item) => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)]))
}

function parentOf(pid) {
  return Number(readProc(pid, 'status')?.match(/^PPid:\s+(\d+)/m)?.[1] ?? 0)
}

function ancestors() {
  const pids = new Set()
  for (let pid = process.pid; pid > 1; pid = parentOf(pid)) pids.add(pid)
  return pids
}

/** Uptime and memory of a process, or nothing when it is gone. */
function usageOf(pid) {
  const stat = readProc(pid, 'stat')
  const status = readProc(pid, 'status')
  if (!stat || !status) return {}
  const started = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / CLOCK_TICKS
  const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
  const rssKb = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0)
  return { uptimeSeconds: Math.max(0, Math.round(uptime - started)), rssKb }
}

function readRegistry(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

function routerFromProcess(pid) {
  const args = commandOf(pid)
  const kind = ROUTERS[path.basename(args[1] ?? '')]
  if (!kind || args[2] !== 'serve') return undefined
  return { kind, pid, db: option(args, '--db'), port: Number(option(args, '--port')), args }
}

function allPids() {
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number)
}

function oc2Home() {
  return process.env.OC2_HOME ?? path.join(homedir(), '.opencode2')
}

/** A recorded PID can belong to a new program, so the command of each one is checked. */
function registeredRouters() {
  const runtime = process.env.XDG_RUNTIME_DIR
  if (!runtime) throw new Error('XDG_RUNTIME_DIR is not set; run this from a user session')
  const first = readRegistry(path.join(runtime, 'workspace-oc-router', 'routers.json')).entries ?? {}
  const second = readRegistry(path.join(oc2Home(), 'run', 'router', 'routers.json'))
  return [...Object.entries(first), ...Object.entries(second)].flatMap(([db, entry]) => {
    const router = routerFromProcess(entry.pid)
    return router?.db === db ? [router] : []
  })
}

function scannedRouters() {
  return allPids().flatMap((pid) => routerFromProcess(pid) ?? [])
}

/** Servers accept the password that their router was started with. */
function authorizationOf(router) {
  const env = environmentOf(router.pid)
  const password = router.kind === 'oc2' ? env.OPENCODE_PASSWORD : env.OPENCODE_SERVER_PASSWORD
  if (!password) return {}
  const user = (router.kind === 'oc' && env.OPENCODE_SERVER_USERNAME) || 'opencode'
  return { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }
}

async function getJson(port, target, headers) {
  const url = `http://127.0.0.1:${port}${target}`
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`${target.split('?')[0]} answered HTTP ${response.status}`)
  return response.json()
}

/** Any running session counts, because subagents run in the server of their parent. */
async function readOc(owner, headers) {
  const session = await getJson(owner.port, `/session/${encodeURIComponent(owner.sessionID)}`, headers)
  if (typeof session.directory !== 'string') throw new Error('the session has no directory')
  const query = `?${new URLSearchParams({ directory: session.directory })}`
  const [status, permissions, questions] = await Promise.all(
    ['/session/status', '/permission', '/question'].map((target) => getJson(owner.port, target + query, headers)),
  )
  const busy = Object.values(status).some((item) => item?.type !== 'idle')
  return { title: session.title, directory: session.directory, busy, waiting: permissions.length + questions.length > 0 }
}

async function readOc2(owner, headers) {
  const targets = [
    `/api/session/${encodeURIComponent(owner.sessionID)}`,
    '/api/session/active',
    '/api/experimental/job?status=running',
    '/api/permission/request',
    '/api/form',
  ]
  const replies = await Promise.all(targets.map((target) => getJson(owner.port, target, headers)))
  const [session, active, jobs, permissions, forms] = replies.map((reply) => reply.data)
  const busy = Object.keys(active).length > 0 || jobs.length > 0
  const waiting = permissions.length + forms.length > 0
  return { title: session.title, directory: session.location.directory, busy, waiting }
}

/** A failed check gives the state unknown, which callers must never treat as idle. */
async function readSession(router, owner, headers, own) {
  const { kind, db } = router
  const base = { kind, db, sessionID: owner.sessionID, pid: owner.pid, self: own.has(owner.pid), ...usageOf(owner.pid) }
  try {
    const { busy, waiting, ...details } = await (kind === 'oc' ? readOc : readOc2)(owner, headers)
    return { ...base, ...details, state: waiting ? 'waiting' : busy ? 'running' : 'idle' }
  } catch (error) {
    return { ...base, directory: owner.directory, state: 'unknown', detail: error.message }
  }
}

async function readRouter(router, own) {
  const { kind, db, pid, port } = router
  const base = { kind, db, pid, port, sessions: [], ...usageOf(pid) }
  try {
    const info = await getJson(port, OWNERS_PATH[kind], {})
    if (info.routerPid !== pid) throw new Error(`port ${port} is not served by router ${pid}`)
    const headers = authorizationOf(router)
    const sessions = await Promise.all(info.owners.map((owner) => readSession(router, owner, headers, own)))
    const pids = [pid, info.controlPid, ...info.owners.map((owner) => owner.pid)]
    const { controlPid, clients } = info
    return { ...base, sessions, controlPid, clients, canRestart: info.canRestart === true, self: pids.some((item) => own.has(item)) }
  } catch (error) {
    return { ...base, problem: error.message }
  }
}

/** OpenCode processes outside the listed routers: attached terminals, and servers nobody manages. */
function otherProcesses(routers) {
  const known = new Set(routers.flatMap((router) => [router.pid, router.controlPid, ...router.sessions.map((s) => s.pid)]))
  // A router can lose track of a server it started, so being its child does not make a server known.
  const servers = new Set(routers.flatMap((router) => [router.controlPid, ...router.sessions.map((s) => s.pid)]))
  const terminals = []
  const unmanaged = []
  for (const pid of allPids()) {
    const args = commandOf(pid)
    if (!path.basename(args[0]).startsWith('opencode')) continue
    const item = { pid, command: args.slice(1).join(' ').trim(), ...usageOf(pid) }
    if (args[1] === 'attach' || args.includes('--server')) terminals.push(item)
    else if (args[1] === 'serve' && !known.has(pid) && !servers.has(parentOf(pid))) unmanaged.push(item)
  }
  return { terminals, unmanaged }
}

async function list(mode) {
  const own = ancestors()
  const found = mode === 'scan' ? scannedRouters() : registeredRouters()
  const routers = await Promise.all(found.map((router) => readRouter(router, own)))
  return { routers, ...otherProcesses(routers) }
}

async function restart(kind, port, sessionID, directory) {
  const query = new URLSearchParams({ session: sessionID })
  if (directory) query.set('directory', directory)
  const url = `http://127.0.0.1:${port}${RESTART_PATH[kind]}?${query}`
  const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(RESTART_TIMEOUT_MS) })
  if (response.ok) return { result: 'restarted' }
  const body = await response.text()
  return { result: response.status === 409 ? 'busy' : 'failed', detail: body }
}

async function waitForExit(pids) {
  const deadline = Date.now() + EXIT_TIMEOUT_MS
  while (pids.some((pid) => commandOf(pid)[0])) {
    if (Date.now() >= deadline) throw new Error(`processes did not exit: ${pids.join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** The new router keeps the port and environment, so attached clients reconnect. */
async function restartRouter(db) {
  const router = registeredRouters().find((item) => item.kind === 'oc2' && item.db === db)
  if (!router) return { result: 'failed', detail: `no live OpenCode 2 router for ${db}` }
  const root = process.env.WORKSPACE_ROOT
  if (!root) return { result: 'failed', detail: 'WORKSPACE_ROOT is not set' }
  const env = { ...environmentOf(router.pid), WORKSPACE_ROOT: root }
  const info = await readRouter(router, ancestors())
  if (info.problem) return { result: 'failed', detail: info.problem }
  if (info.self) return { result: 'busy', detail: 'this command runs inside it' }
  if (info.sessions.some((session) => session.state !== 'idle')) return { result: 'busy' }
  const { args, port, pid } = router
  process.kill(pid, 'SIGTERM')
  await waitForExit([pid, info.controlPid, ...info.sessions.map((session) => session.pid)].filter(Number.isInteger))
  const keep = ['--db', db, '--binary', option(args, '--binary'), '--oc2-home', option(args, '--oc2-home')]
  await promisify(execFile)(args[0], [args[1], 'ensure', ...keep, '--port', String(port)], { env })
  return { result: 'restarted' }
}

const COMMANDS = { list, restart, 'restart-router': restartRouter }
const [name, ...rest] = process.argv.slice(1)
if (!COMMANDS[name]) throw new Error(`unknown command: ${name}`)
process.stdout.write(`${JSON.stringify(await COMMANDS[name](...rest))}\n`)
