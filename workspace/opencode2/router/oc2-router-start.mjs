// Starts one oc2 router per database and returns its port.
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  acquireLock,
  checkRouter,
  errorText,
  freePort,
  log,
  passwordFor,
  pidAlive,
  readJson,
  runtimeBase,
  terminate,
  waitUntilHealthy,
  writeJsonAtomic,
} from "./oc2-router-lib.mjs"

const scriptPath = fileURLToPath(new URL("./oc2-router.mjs", import.meta.url))
export const START_TIMEOUT_MS = 20_000
export const LOCK_TIMEOUT_MS = 60_000

export function childEnv(home, db) {
  return {
    ...process.env,
    OC2_HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    OPENCODE_CONFIG_DIR: join(home, "config", "opencode"),
    OPENCODE_DB: db,
    OPENCODE_PASSWORD: passwordFor(home),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
}

export function spawnLogged(command, args, logPath, options) {
  const fd = openSync(logPath, "a", 0o600)
  const child = spawn(command, args, { ...options, stdio: ["ignore", fd, fd] })
  closeSync(fd)
  child.on("error", (error) => log(`cannot start ${command}: ${errorText(error)}`))
  if (!child.pid) throw new Error(`cannot start ${command}; see ${logPath}`)
  return child
}

export async function ensure({ "oc2-home": home, db, binary }) {
  const dir = runtimeBase(home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 })
  const registryPath = join(dir, "routers.json")
  // One lock for all databases, because they share routers.json.
  const release = await acquireLock(registryPath, LOCK_TIMEOUT_MS)
  try {
    const registry = readJson(registryPath, {})
    const password = passwordFor(home)
    const existing = registry[db]
    if (existing && pidAlive(existing.pid)) {
      const state = await checkRouter(existing, password)
      if (state.ok) return existing.port
      log(`replacing registered router ${existing.pid} for ${db}: ${state.detail}`)
      // The PID may have been reused, so stop it only when it is this router.
      const command = readFileSync(`/proc/${existing.pid}/cmdline`, "utf8").split("\0")
      if (command.includes(scriptPath) && command.includes(db)) await terminate(existing.pid)
    }
    const port = await freePort()
    const logPath = join(home, "logs", `router-${db}.log`)
    const args = [scriptPath, "serve", "--db", db, "--binary", binary, "--port", String(port), "--oc2-home", home]
    const child = spawnLogged(process.execPath, args, logPath, { detached: true, env: childEnv(home, db) })
    child.unref()
    const entry = { pid: child.pid, port, startedAt: new Date().toISOString() }
    try {
      await waitUntilHealthy(checkRouter, entry, password, START_TIMEOUT_MS)
    } catch (error) {
      await terminate(child.pid)
      throw new Error(`oc2 router failed to start: ${errorText(error)}; see ${logPath}`)
    }
    writeJsonAtomic(registryPath, { ...registry, [db]: entry })
    return port
  } finally {
    await release()
  }
}
