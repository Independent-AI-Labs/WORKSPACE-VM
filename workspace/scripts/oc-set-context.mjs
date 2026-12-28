// Sets the context size of one session for `oc --set-ctx` and `oc2 --set-ctx`, and prints the
// session ID. Without --session or a session to continue, it creates a new session.
import { parseArgs } from 'node:util'

const REQUEST_TIMEOUT_MS = 240_000
// OpenCode gives these rules to every session that `opencode run` creates.
const RUN_RULES = ['question', 'plan_enter', 'plan_exit'].map((permission) => ({
  permission,
  action: 'deny',
  pattern: '*',
}))

function authorization(major) {
  const password = major === 2 ? process.env.OPENCODE_PASSWORD : process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return {}
  const user = (major === 1 && process.env.OPENCODE_SERVER_USERNAME) || 'opencode'
  return { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }
}

async function request(values, method, path, { body, headers } = {}) {
  const response = await fetch(values.url + path, {
    method,
    headers: { 'content-type': 'application/json', ...authorization(values.major), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  // A router started before this request existed passes it on to OpenCode, which may answer 200.
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('this router is too old for a context size per session; restart it with make restart-oc-routers')
  }
  const reply = JSON.parse(text)
  if (!response.ok) throw new Error(reply.error ?? `${method} ${path.split('?')[0]} returned status ${response.status}`)
  return reply
}

async function latestSession(values) {
  const directory = encodeURIComponent(values.directory)
  if (values.major === 2) {
    const query = `directory=${directory}&parentID=null&order=desc&limit=1`
    return (await request(values, 'GET', `/api/session?${query}`)).data[0]?.id
  }
  return (await request(values, 'GET', `/session?directory=${directory}&roots=true&limit=1`))[0]?.id
}

async function createSession(values, limit) {
  if (values.major === 2) {
    const body = { location: { directory: values.directory } }
    if (values.title) body.title = values.title
    return (await request(values, 'POST', '/api/session', { body })).data.id
  }
  const body = {}
  if (values.title) body.title = values.title
  if (values.run) body.permission = RUN_RULES
  // The router starts the server of a new session at once, so it needs the limit here already.
  const headers = { 'x-oc-context': limit.toString() }
  const path = `/session?directory=${encodeURIComponent(values.directory)}`
  return (await request(values, 'POST', path, { body, headers })).id
}

async function main() {
  const option = { type: 'string' }
  const flag = { type: 'boolean' }
  const { values } = parseArgs({
    options: {
      major: option, url: option, directory: option, session: option, title: option,
      provider: option, model: option, context: option, output: option,
      continue: flag, run: flag,
    },
  })
  values.major = Number(values.major)
  const limit = new URLSearchParams()
  for (const name of ['provider', 'model', 'context', 'output']) limit.set(name, values[name])
  let sessionID = values.session
  if (!sessionID && values.continue) sessionID = await latestSession(values)
  sessionID ??= await createSession(values, limit)
  const query = new URLSearchParams([['session', sessionID], ['directory', values.directory], ...limit])
  const reply = await request(values, 'POST', `/__oc${values.major === 2 ? '2' : ''}/context?${query}`)
  if (reply.sessionID !== sessionID) throw new Error('the router did not confirm the context size')
  process.stdout.write(`${sessionID}\n`)
}

main().catch((error) => {
  process.stderr.write(`--set-ctx: ${error.message}\n`)
  process.exitCode = 1
})
