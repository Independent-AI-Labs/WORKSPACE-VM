// Starts one oc2 router per database and returns its port.
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { withContext } from "../../scripts/oc-context.mjs"
import { applyPolicy, loadPolicy, policyPath, policyViolations } from "../../scripts/oc-policy.mjs"
import {
  acquireLock,
  checkRouter,
  errorText,
  freePort,
  getJson,
  log,
  passwordFor,
  readJson,
  runtimeBase,
  sleep,
  terminate,
  waitForLive,
  waitUntilHealthy,
  writeJsonAtomic,
} from "./oc2-router-lib.mjs"

const scriptPath = fileURLToPath(new URL("./oc2-router.mjs", import.meta.url))
export const START_TIMEOUT_MS = 20_000
export const LOCK_TIMEOUT_MS = 60_000
const LIVE_TIMEOUT_MS = 15_000

export function currentPolicy() {
  const root = process.env.WORKSPACE_ROOT
  if (!root) throw new Error("WORKSPACE_ROOT is not set; set it to the workspace root in the environment that starts the router")
  return loadPolicy(policyPath(root))
}

// The server reports open default permissions until its config is loaded, so this waits
// for the policy to take effect. A server that never gets there must not be used.
export async function waitForPolicy(port, directory, password, policy, timeoutMs) {
  const path = `/api/agent?location[directory]=${encodeURIComponent(directory)}`
  const deadline = Date.now() + timeoutMs
  let detail = "the server returned no agent list"
  while (Date.now() < deadline) {
    const { status, body } = await getJson(port, path, password, timeoutMs)
    if (status !== 200) throw new Error(`agent list returned status ${status}`)
    if (body?.data?.length > 0) {
      const names = policyViolations(body.data, policy)
      if (names.length === 0) return
      detail = `policy forbids subagents, but these agents in ${directory} can start them: ${names.join(", ")}`
    }
    await sleep(100)
  }
  throw new Error(detail)
}

export function serverEnv(home, db, policy, context) {
  return applyPolicy(withContext(childEnv(home, db), context), policy, 2)
}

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

/** A restarted router passes its old port, so that attached clients reconnect. */
export async function ensure({ "oc2-home": home, db, binary, port: wantedPort }) {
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
    const answers = async () => (await checkRouter(existing, password)).ok
    const words = [scriptPath, "serve", db]
    if (existing && (await waitForLive(`the oc2 router for ${db}`, existing.pid, words, answers, LIVE_TIMEOUT_MS))) {
      return existing.port
    }
    currentPolicy()
    const port = wantedPort ? Number(wantedPort) : await freePort()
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
