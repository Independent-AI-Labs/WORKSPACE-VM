// The rules every OpenCode server runs under. The router applies them, so they do not depend
// on which client happened to start the router.
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SUBAGENTS = ['explore', 'general']
const FIELDS = ['subagents', 'webSearch', 'bashTimeoutMs', 'agentColors']

export function policyPath(workspaceRoot) {
  return path.join(workspaceRoot, 'workspace', 'config', 'opencode', 'policy.json')
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireKeys(value, keys, label) {
  if (!isObject(value)) throw new Error(`${label} must be an object`)
  const unknown = Object.keys(value).filter((key) => !keys.includes(key))
  const missing = keys.filter((key) => !(key in value))
  if (unknown.length > 0) throw new Error(`${label} has unknown fields: ${unknown.join(', ')}`)
  if (missing.length > 0) throw new Error(`${label} lacks fields: ${missing.join(', ')}`)
}

function requireCount(value, label) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be an integer >= 1`)
}

export function parsePolicy(raw) {
  const policy = JSON.parse(raw)
  requireKeys(policy, FIELDS, 'policy')
  requireKeys(policy.subagents, ['enabled', 'maxDepth'], 'policy.subagents')
  if (typeof policy.subagents.enabled !== 'boolean') throw new Error('policy.subagents.enabled must be a boolean')
  requireCount(policy.subagents.maxDepth, 'policy.subagents.maxDepth')
  if (typeof policy.webSearch !== 'boolean') throw new Error('policy.webSearch must be a boolean')
  requireCount(policy.bashTimeoutMs, 'policy.bashTimeoutMs')
  if (!isObject(policy.agentColors) || Object.values(policy.agentColors).some((color) => typeof color !== 'string')) {
    throw new Error('policy.agentColors must map agent names to colors')
  }
  return policy
}

/** The version changes with the content, so a router can tell that a server is outdated. */
export function loadPolicy(file) {
  try {
    const policy = parsePolicy(readFileSync(file, 'utf8'))
    const version = createHash('sha256').update(JSON.stringify(policy)).digest('hex').slice(0, 12)
    return { ...policy, version }
  } catch (err) {
    throw new Error(`cannot load the OpenCode policy ${file}: ${err.message}`)
  }
}

function policyConfig(base, policy) {
  const config = { ...base, agent: { ...base.agent } }
  for (const [name, color] of Object.entries(policy.agentColors)) {
    config.agent[name] = { ...config.agent[name], color }
  }
  for (const name of SUBAGENTS) {
    config.agent[name] = { ...config.agent[name], disable: !policy.subagents.enabled }
  }
  config.subagent_depth = policy.subagents.enabled ? policy.subagents.maxDepth : 0
  const permission = typeof base.permission === 'string' ? { '*': base.permission } : { ...base.permission }
  // The last matching rule wins, so the task rule has to be added at the end.
  delete permission.task
  config.permission = { ...permission, task: policy.subagents.enabled ? 'allow' : 'deny' }
  return config
}

/** OpenCode 2 has its own names for the same settings. */
function policyConfigV2(base, policy) {
  const { enabled, maxDepth } = policy.subagents
  const config = { ...base, agents: { ...base.agents } }
  for (const [name, color] of Object.entries(policy.agentColors)) {
    config.agents[name] = { ...config.agents[name], color }
  }
  for (const name of SUBAGENTS) {
    config.agents[name] = { ...config.agents[name], disabled: !enabled }
  }
  config.experimental = { ...base.experimental, subagent_depth: enabled ? maxDepth : 0 }
  // The last matching rule wins here too.
  const kept = (base.permissions ?? []).filter((rule) => rule.action !== 'subagent')
  config.permissions = [...kept, { action: 'subagent', resource: '*', effect: enabled ? 'allow' : 'deny' }]
  return config
}

/** Returns env with the policy applied. Settings the policy does not cover are kept. */
export function applyPolicy(env, policy, major = 1) {
  const inherited = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {}
  if (!isObject(inherited)) throw new Error('OPENCODE_CONFIG_CONTENT must be a JSON object')
  const config = major === 2 ? policyConfigV2(inherited, policy) : policyConfig(inherited, policy)
  const result = {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS: String(policy.bashTimeoutMs),
  }
  delete result.OPENCODE_ENABLE_EXA
  if (policy.webSearch) result.OPENCODE_ENABLE_EXA = '1'
  return result
}

function canStartSubagents(rules) {
  let allowed = true
  for (const rule of rules) {
    // OpenCode 1 says permission/pattern/action, OpenCode 2 says action/resource/effect.
    const [name, target, effect] = rule.effect
      ? [rule.action, rule.resource, rule.effect]
      : [rule.permission, rule.pattern, rule.action]
    if (!['task', 'subagent', '*'].includes(name)) continue
    if (target === '*') allowed = effect !== 'deny'
    else if (effect !== 'deny') allowed = true
  }
  return allowed
}

/** Names the agents of a live server that can start subagents although the policy forbids it. */
export function policyViolations(agents, policy) {
  if (!Array.isArray(agents) || agents.length === 0) throw new Error('the server returned no agent list')
  if (policy.subagents.enabled) return []
  return agents
    .filter((agent) => canStartSubagents(agent.permissions ?? agent.permission ?? []))
    .map((agent) => agent.name)
}

// The oc and oc2 wrappers run this file to get the same settings for commands that bypass the router.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = applyPolicy({}, loadPolicy(process.argv[2]), Number(process.argv[3] ?? 1))
  for (const [name, value] of Object.entries(env)) process.stdout.write(`${name}=${value}\n`)
}
