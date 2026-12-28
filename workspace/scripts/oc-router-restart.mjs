#!/usr/bin/env node
// Restarts OpenCode session routers once their sessions are idle. The new router keeps the
// port, working directory and environment of the old one, so attached clients reconnect.
import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SLICE = 'workspace-oc.slice'
const SCOPE = ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', `--slice=${SLICE}`, '--']
const USAGE = `usage: oc-router-restart.mjs (--db <db> | --missing-root | --all) [--wait <seconds>] [--force] [--stop-unused] [--dry-run]
  --db <db>        restart the router of one database (repeatable)
  --missing-root   restart routers that run without the current WORKSPACE_ROOT
  --all            restart every live router
  --wait <seconds> wait this long for busy sessions to become idle (default 0)
  --force          also restart busy routers; this interrupts their running sessions
  --stop-unused    only stop idle routers without clients; oc starts them again when needed
  --dry-run        report the selected routers and change nothing
exit codes: 0 done, 1 failed, 3 some routers were left alone`
const IDLE_CONFIRM_MS = 3_000
const EXIT_TIMEOUT_MS = 20_000
const EXIT_BUSY = 3

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseArgs(argv) {
  const args = { dbs: [], missingRoot: false, all: false, waitMs: 0, force: false, stopUnused: false, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--db' && argv[i + 1]) args.dbs.push(argv[++i])
    else if (arg === '--missing-root') args.missingRoot = true
    else if (arg === '--all') args.all = true
    else if (arg === '--wait' && /^\d+$/.test(argv[i + 1] ?? '')) args.waitMs = Number(argv[++i]) * 1000
    else if (arg === '--force') args.force = true
    else if (arg === '--stop-unused') args.stopUnused = true
    else if (arg === '--dry-run') args.dryRun = true
    else throw new Error(`invalid argument: ${arg}\n${USAGE}`)
  }
  const modes = [args.dbs.length > 0, args.missingRoot, args.all].filter(Boolean).length
  if (modes !== 1) throw new Error(USAGE)
  return args
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err.code === 'ESRCH') return false
    throw err
  }
}

function processEnv(pid) {
  const env = {}
  for (const item of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
    const index = item.indexOf('=')
    if (index > 0) env[item.slice(0, index)] = item.slice(index + 1)
  }
  return env
}

// Each request closes its connection, so that hasClients never counts this command.
function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(10_000)
    const req = http.get({ host: '127.0.0.1', port, path: pathname, agent: false, signal }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('close', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`GET ${pathname} on port ${port} returned HTTP ${res.statusCode}`))
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (err) {
          reject(new Error(`GET ${pathname} on port ${port} returned no JSON: ${err.message}`))
        }
      })
    })
    req.on('error', reject)
  })
}

/** Older routers do not report clients without an owner, so this reads the open connections. */
function hasClients(port) {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  const established = '01'
  return readFileSync('/proc/net/tcp', 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .some((fields) => fields[1] === local && fields[3] === established)
}

function ancestors() {
  const pids = []
  for (let pid = process.pid; pid > 1; ) {
    pids.push(pid)
    pid = Number(readFileSync(`/proc/${pid}/status`, 'utf8').match(/^PPid:\s+(\d+)/m)[1])
  }
  return pids
}

function inSlice(pid) {
  return readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`/${SLICE}/`)
}

async function routerInfo(db, entry) {
  const info = await getJson(entry.port, '/__oc/owners')
  if (info.db !== db || info.routerPid !== entry.pid) {
    throw new Error(`port ${entry.port} is not served by the registered router ${entry.pid}`)
  }
  return info
}

// The router's merged status omits failed lookups, so each server is asked directly.
async function busySessions(info) {
  const statuses = []
  if (info.controlPort) statuses.push(await getJson(info.controlPort, '/session/status'))
  for (const owner of info.owners) {
    const session = await getJson(owner.port, `/session/${encodeURIComponent(owner.sessionID)}`)
    if (typeof session.directory !== 'string') throw new Error(`no directory for ${owner.sessionID}`)
    const query = new URLSearchParams({ directory: session.directory })
    statuses.push(await getJson(owner.port, `/session/status?${query}`))
  }
  return statuses.flatMap((status) =>
    Object.entries(status)
      .filter(([, value]) => value?.type !== 'idle')
      .map(([sessionID]) => sessionID),
  )
}

/** Returns the router's processes once two checks in a row find it idle, else undefined. */
async function waitIdle(db, entry, waitMs) {
  const deadline = Date.now() + waitMs
  let idleChecks = 0
  for (;;) {
    // This makes the router finish starting its control server, so that it is stopped too.
    await getJson(entry.port, '/session/status')
    const info = await routerInfo(db, entry)
    const busy = await busySessions(info)
    idleChecks = busy.length === 0 ? idleChecks + 1 : 0
    if (idleChecks === 2) return info
    if (busy.length > 0 && Date.now() >= deadline) {
      console.log(`${db}: busy, left alone (${busy.join(', ')})`)
      return undefined
    }
    await sleep(IDLE_CONFIRM_MS)
  }
}

// A server that outlives its router would be adopted by the new one with its old environment.
async function waitExit(pids) {
  const deadline = Date.now() + EXIT_TIMEOUT_MS
  while (pids.some(pidAlive)) {
    if (Date.now() >= deadline) {
      for (const pid of pids.filter(pidAlive)) {
        console.log(`pid ${pid} ignored SIGTERM, sending SIGKILL`)
        process.kill(pid, 'SIGKILL')
      }
      await sleep(1_000)
      const left = pids.filter(pidAlive)
      if (left.length > 0) throw new Error(`processes did not exit: ${left.join(', ')}`)
      return
    }
    await sleep(100)
  }
}

/** A busy session can run without a client, so only an idle router can be unused. */
async function isUnused(db, port, info) {
  if (hasClients(port)) return false
  try {
    return (await busySessions(info)).length === 0
  } catch (err) {
    console.log(`${db}: counts as used, because its status is unknown: ${err.message}`)
    return false
  }
}

/** Returns false when the router was left alone. */
async function restart(db, entry, helper, root, args) {
  const env = { ...processEnv(entry.pid), WORKSPACE_ROOT: root }
  const cwd = readlinkSync(`/proc/${entry.pid}/cwd`)
  const limited = inSlice(entry.pid)
  const info = args.force ? await routerInfo(db, entry) : await waitIdle(db, entry, args.waitMs)
  if (!info) return false
  const pids = [entry.pid, info.controlPid, ...info.owners.map((o) => o.pid)].filter(Number.isInteger)
  if (ancestors().some((pid) => pids.includes(pid))) {
    console.log(`${db}: left alone, because this command runs inside it; use another terminal`)
    return false
  }
  const unused = args.stopUnused && (await isUnused(db, entry.port, info))
  const run = (command, prefix = []) => {
    const [file, ...rest] = [...prefix, process.execPath, helper, ...command]
    return execFileAsync(file, rest, { env, cwd, timeout: 60_000 })
  }
  await run(['stop', '--db', db])
  await waitExit(pids)
  if (unused) {
    console.log(`${db}: stopped, no clients`)
    return true
  }
  // A router with a memory limit gets the same limit again.
  const ensure = ['ensure', '--db', db, '--opencode', entry.opencode, '--port', String(entry.port)]
  const { stdout } = await run(ensure, limited ? SCOPE : [])
  const port = Number(new URL(stdout.trim()).port)
  const next = await getJson(port, '/__oc/owners')
  const actual = processEnv(next.routerPid).WORKSPACE_ROOT
  if (actual !== root) throw new Error(`new router ${next.routerPid} has WORKSPACE_ROOT=${actual}`)
  if (limited && !inSlice(next.routerPid)) throw new Error(`new router ${next.routerPid} is outside ${SLICE}`)
  if (port !== entry.port) throw new Error(`router moved from port ${entry.port} to ${port}; reopen its clients`)
  console.log(`${db}: restarted, pid ${entry.pid} -> ${next.routerPid}, port ${port}`)
  return true
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const root = process.env.WORKSPACE_ROOT
  const runtime = process.env.XDG_RUNTIME_DIR
  if (!root) throw new Error('WORKSPACE_ROOT is not set; use make restart-oc-routers')
  if (!runtime) throw new Error('XDG_RUNTIME_DIR is not set; run this from a user session')
  const helper = path.join(root, 'workspace', 'scripts', 'oc-session-router.mjs')
  const registry = path.join(runtime, 'workspace-oc-router', 'routers.json')
  const live = Object.entries(JSON.parse(readFileSync(registry, 'utf8')).entries).filter(([, e]) => pidAlive(e.pid))
  const unknown = args.dbs.filter((db) => !live.some(([name]) => name === db))
  if (unknown.length > 0) throw new Error(`no live router for: ${unknown.join(', ')}`)

  let busy = 0
  let failed = 0
  for (const [db, entry] of live) {
    try {
      if (args.dbs.length > 0 && !args.dbs.includes(db)) continue
      // A dead router's pid can belong to another program by now.
      await routerInfo(db, entry)
      if (args.missingRoot && processEnv(entry.pid).WORKSPACE_ROOT === root) continue
      if (args.dryRun) console.log(`${db}: selected, pid ${entry.pid}, port ${entry.port}`)
      else if (!(await restart(db, entry, helper, root, args))) busy += 1
    } catch (err) {
      failed += 1
      console.error(`${db}: ${err.message}`)
    }
  }
  if (failed > 0) process.exitCode = 1
  else if (busy > 0) process.exitCode = EXIT_BUSY
}

main().catch((err) => {
  console.error(`oc-router-restart: ${err.message}`)
  process.exitCode = 1
})
