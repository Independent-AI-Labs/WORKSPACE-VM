import { chmodSync, mkdirSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { join } from "node:path"
import { homedir } from "node:os"

export interface BridgeHandler {
  (line: string): Promise<unknown>
}

export interface BridgeServer {
  path: string
  close: () => Promise<void>
}

export function bridgeDirectory(): string {
  const home = process.env.OC2_HOME ? process.env.OC2_HOME : join(homedir(), ".opencode2")
  return join(home, "run", "agent-control-bridge")
}

export function bridgeSocketPath(pid: number): string {
  return join(bridgeDirectory(), `bridge-${pid}.sock`)
}

export function createBridgeServer(handler: BridgeHandler, pid: number): Promise<BridgeServer> {
  const dir = bridgeDirectory()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = bridgeSocketPath(pid)
  rmSync(path, { force: true })
  const respond = async (socket: Socket, line: string): Promise<void> => {
    let response: unknown
    try {
      response = await handler(line)
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    socket.write(`${JSON.stringify(response)}\n`)
  }
  const server: Server = createServer((socket: Socket) => {
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("error", (error) => process.stderr.write(`[oc2-agent-control-bridge] client socket failed: ${error.message}\n`))
    socket.on("data", (chunk: string) => {
      buffer += chunk
      if (buffer.length > 1024 * 1024) {
        socket.end(`${JSON.stringify({ ok: false, error: "request too large" })}\n`)
        return
      }
      let index = buffer.indexOf("\n")
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        respond(socket, line).catch((error: unknown) => socket.destroy(error instanceof Error ? error : new Error(String(error))))
        index = buffer.indexOf("\n")
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600)
      } catch (error) {
        // A socket that others can open must not stay up.
        server.close()
        reject(error)
        return
      }
      resolve({
        path,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              rmSync(path, { force: true })
              done()
            })
          }),
      })
    })
  })
}
