// HTTP helpers and OpenCode path rules for the session router.
import http from 'node:http'
import net from 'node:net'

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// fetch refuses these ports, so a server on one of them cannot be reached by its clients.
const REFUSED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])
const PORT_ATTEMPTS = 3

export async function allocatePort() {
  for (;;) {
    const port = await freePort()
    if (!REFUSED_PORTS.has(port)) return port
  }
}

function portInUse(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', (err) => (err.code === 'EADDRINUSE' ? resolve(true) : reject(err)))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)))
  })
}

/**
 * Another program can take a port before the new process uses it. Then start runs again with
 * another port. start marks its error with `exited` when the new process has ended.
 */
export async function withFreePort(start) {
  for (let attempt = 1; ; attempt += 1) {
    const port = await allocatePort()
    try {
      return await start(port)
    } catch (err) {
      if (attempt === PORT_ATTEMPTS || !err.exited || !(await portInUse(port))) throw err
    }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

/** Servers with a password refuse the router's own checks unless they carry it too. */
export function serverAuthorization() {
  const password = process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return {}
  const user = process.env.OPENCODE_SERVER_USERNAME || 'opencode'
  return { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }
}

/** The credentials of a client, so that its requests never gain the router's own. */
export function clientAuthorization(req) {
  const { authorization } = req.headers
  return authorization ? { authorization } : {}
}

/** Resolves with status 502 when the server cannot be reached or does not answer in time. */
export function fetchJson(
  port,
  pathWithQuery,
  method = 'GET',
  body = undefined,
  timeout = 3000,
  authorization = serverAuthorization(),
) {
  return new Promise((resolve) => {
    const headers = { host: `127.0.0.1:${port}`, accept: 'application/json', ...authorization }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const req = http.request(
      { host: '127.0.0.1', port, path: pathWithQuery, method, headers, timeout },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = undefined
          }
          resolve({ status: res.statusCode ?? 502, parsed, raw, headers: res.headers })
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve({ status: 502, parsed: undefined, raw: '', headers: {} }))
    if (body !== undefined) req.write(body)
    req.end()
  })
}

export async function requestJson(port, pathname, timeoutMs) {
  const { status, parsed } = await fetchJson(port, pathname, 'GET', undefined, timeoutMs)
  return status === 200 ? parsed : undefined
}

export async function health(port, timeoutMs = 1500) {
  const body = await requestJson(port, '/global/health', timeoutMs)
  return Boolean(body && (body.healthy === true || body.ok === true))
}

export async function routerReady(port) {
  const body = await requestJson(port, '/__oc/owners', 1500)
  return Boolean(body && typeof body.db === 'string' && Number.isInteger(body.routerPid))
}

export function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

/** Passes on a reply that fetchJson read. */
export function sendReply(res, reply) {
  res.writeHead(reply.status, { 'content-type': reply.headers['content-type'] ?? 'application/json' })
  res.end(reply.raw)
}

export async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

export function forwardRequest(req, res, port, pathWithQuery) {
  return new Promise((resolve) => {
    const headers = { ...req.headers, host: `127.0.0.1:${port}` }
    delete headers.connection
    const upstream = http.request(
      { host: '127.0.0.1', port, path: pathWithQuery, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
        upRes.on('end', () => resolve(upRes.statusCode ?? 502))
        upRes.on('error', () => resolve(upRes.statusCode ?? 502))
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) sendJson(res, 502, { error: 'owner request failed' })
      resolve(502)
    })
    req.pipe(upstream)
  })
}

export function sessionIdFromPath(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const index = parts.indexOf('session')
  if (index >= 0 && parts[index + 1] && /^ses_/.test(parts[index + 1])) return parts[index + 1]
  return undefined
}

export function requestIdFromPath(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const normalized = parts[0] === 'api' ? parts.slice(1) : parts
  const index = normalized.findIndex((p) => p === 'permission' || p === 'question')
  if (index < 0) return undefined
  if (normalized[0] === 'permissions' && normalized[1]) return normalized[1]
  if (normalized.length >= 5 && normalized[0] === 'session' && index === 2) return normalized[3]
  return normalized[index + 1]
}

/** Returns which kind of prompt a list request asks for, if it is one. */
export function listKind(pathname) {
  const match = pathname.match(/^(?:\/api)?\/(permission|question)\/?$/)
  return (match ?? pathname.match(/^\/api\/(permission|question)\/request\/?$/))?.[1]
}

export function isSessionCreate(method, pathname) {
  return method === 'POST' && /^(\/api)?\/session\/?$/.test(pathname)
}

export function isAbort(method, pathname) {
  return method === 'POST' && /\/session\/[^/]+\/(abort|interrupt)$/.test(pathname)
}

export function isPrompt(method, pathname) {
  return method === 'POST' && /\/session\/[^/]+\/(message|prompt|prompt_async|command|shell)$/.test(pathname)
}

export function isStatusPath(pathname) {
  return pathname === '/session/status' || pathname === '/api/session/status'
}
