// Context size limits of single sessions. The OpenCode 1 and OpenCode 2 session routers share this.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function merge(base, extra) {
  const result = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    result[key] = isObject(value) && isObject(result[key]) ? merge(result[key], value) : value
  }
  return result
}

function requireSize(params, name) {
  const size = Number(params.get(name))
  if (!Number.isSafeInteger(size) || size < 1) throw new Error(`${name} must be a positive integer`)
  return size
}

/** Turns the query of a context request into the OpenCode config that sets the limit. */
export function contextConfig(params) {
  const provider = params.get('provider')
  const model = params.get('model')
  if (!provider || !model) throw new Error('provider and model are required')
  // OpenCode rejects a limit without an output size.
  const limit = { context: requireSize(params, 'context'), output: requireSize(params, 'output') }
  return { provider: { [provider]: { models: { [model]: { limit } } } } }
}

/** Returns env with the limits of one session added to the inherited OpenCode config. */
export function withContext(env, config) {
  if (!config) return env
  const inherited = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {}
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(merge(inherited, config)) }
}

/** The saved limits by session ID. They outlive the servers and the router. */
export class SessionContexts {
  constructor(file) {
    this.file = file
    this.entries = new Map(Object.entries(this.read()))
  }

  read() {
    let text
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
    return JSON.parse(text)
  }

  get(sessionID) {
    return this.entries.get(sessionID)
  }

  /** Identifies the limits a server was started with. */
  key(sessionID) {
    return JSON.stringify(this.get(sessionID) ?? {})
  }

  /** Returns the session's limits with one more added. Other models keep theirs. */
  merged(sessionID, config) {
    return merge(this.get(sessionID) ?? {}, config)
  }

  /** Without a config, the session loses its limits. */
  set(sessionID, config) {
    if (!config && !this.entries.has(sessionID)) return
    if (config) this.entries.set(sessionID, config)
    else this.entries.delete(sessionID)
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries), null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
