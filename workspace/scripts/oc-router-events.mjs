// Merges the event streams of all servers and sends the result to every client.
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { serverAuthorization } from './oc-router-http.mjs'

const HEARTBEAT_MS = 10_000
const RECONNECT_MS = 500

function routerFrame(type, properties = {}, directory = 'global') {
  const payload = { id: `evt_${randomUUID().replaceAll('-', '')}`, type, properties }
  return `data: ${JSON.stringify({ directory, payload })}\n\n`
}

function parseSseBlock(block, log) {
  const data = []
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (data.length === 0) return undefined
  try {
    return JSON.parse(data.join('\n'))
  } catch (error) {
    log(`event is not valid JSON, passed on unread: ${error.message}`)
    return undefined
  }
}

export class EventHub {
  /** onPayload(payload, sessionID) sees every event before the clients do. */
  constructor(log, onPayload) {
    this.log = log
    this.onPayload = onPayload
    this.clients = new Set()
    this.upstreams = new Map()
  }

  attach(key, port, sessionID) {
    if (this.upstreams.has(key)) return
    const state = {
      closed: false,
      request: undefined,
      retry: undefined,
      close: () => {
        state.closed = true
        if (state.retry) clearTimeout(state.retry)
        state.retry = undefined
        state.request?.destroy()
      },
    }
    this.upstreams.set(key, state)
    const scheduleReconnect = () => {
      if (state.closed || state.retry) return
      state.retry = setTimeout(() => {
        state.retry = undefined
        connect()
      }, RECONNECT_MS)
      state.retry.unref()
    }
    const connect = () => {
      if (state.closed) return
      const headers = { accept: 'text/event-stream', host: `127.0.0.1:${port}`, ...serverAuthorization() }
      const options = { host: '127.0.0.1', port, path: '/global/event', method: 'GET', headers }
      const req = http.request(options, (res) => {
        if (state.closed) {
          res.resume()
          return
        }
        res.setEncoding('utf8')
        let buffer = ''
        res.on('data', (chunk) => {
          const blocks = (buffer + chunk).split(/\r?\n\r?\n/)
          buffer = blocks.pop()
          for (const block of blocks) this.onBlock(block, sessionID)
        })
        res.on('end', scheduleReconnect)
        res.on('error', scheduleReconnect)
      })
      state.request = req
      req.on('error', scheduleReconnect)
      req.end()
    }
    connect()
  }

  detach(key) {
    this.upstreams.get(key)?.close()
    this.upstreams.delete(key)
  }

  onBlock(block, sessionID) {
    if (!block.trim()) return
    const event = parseSseBlock(block, this.log)
    if (event) {
      const payload = event.payload ?? event
      if (payload.type === 'server.connected' || payload.type === 'server.heartbeat') return
      this.onPayload(payload, sessionID)
    }
    this.broadcast(`${block}\n\n`)
  }

  /** Sends an event of the router itself. Clients handle it like one from OpenCode. */
  publish(type, properties, directory) {
    this.broadcast(routerFrame(type, properties, directory))
  }

  broadcast(frame) {
    for (const client of this.clients) {
      if (client.destroyed) continue
      try {
        client.write(frame)
      } catch (err) {
        if (err?.code !== 'EPIPE' && err?.code !== 'ECONNRESET') {
          this.log(`client write failed: ${err.message}`)
        }
        client.destroyed = true
      }
    }
  }

  /** Serves one client until it disconnects. */
  serve(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(routerFrame('server.connected'))
    const client = { write: (data) => res.write(data), destroyed: false }
    this.clients.add(client)
    const heartbeat = setInterval(() => {
      if (!client.destroyed) client.write(routerFrame('server.heartbeat'))
    }, HEARTBEAT_MS)
    heartbeat.unref()
    return new Promise((resolve) => {
      const cleanup = () => {
        clearInterval(heartbeat)
        client.destroyed = true
        this.clients.delete(client)
        resolve()
      }
      req.on('aborted', cleanup)
      res.on('close', cleanup)
      res.on('error', cleanup)
    })
  }
}
