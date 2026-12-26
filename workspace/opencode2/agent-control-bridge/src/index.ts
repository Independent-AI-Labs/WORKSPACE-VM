import { Plugin } from "@opencode/plugin"
import { parseRequest, type BridgeResponse } from "./protocol.js"
import { createBridgeServer } from "./socket.js"

export function buildResponse(request: ReturnType<typeof parseRequest>, data?: Record<string, unknown>): BridgeResponse {
  return { id: request.id, ok: true, op: request.op, data }
}

export default Plugin.define({
  id: "workspace-oc2-agent-control-bridge",
  async setup(ctx) {
    const server = await createBridgeServer(async (line) => {
      try {
        const request = parseRequest(line)
        if (request.op === "ping") {
          return buildResponse(request, {
            pid: process.pid,
            instance: process.pid,
            version: "0.1.0",
            plugin: "workspace-oc2-agent-control-bridge",
          })
        }
        if (request.op === "abort" || request.op === "close") {
          await ctx.session.interrupt({ sessionID: request.sessionID })
          return buildResponse(request, { sessionID: request.sessionID })
        }
        await ctx.session.prompt({ sessionID: request.sessionID, text: request.text })
        return buildResponse(request, { sessionID: request.sessionID })
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }, process.pid)

    const started = (async () => {
      for await (const event of ctx.event.subscribe()) {
        if (event.type === "session.deleted") {
          const sessionID = event.data.sessionID
          await ctx.storage.set(`activity/${sessionID}`, { state: "deleted" })
        }
      }
    })().catch((error: unknown) => {
      process.stderr.write(`[oc2-agent-control-bridge] event stream ended: ${error instanceof Error ? error.message : String(error)}\n`)
    })

    return async () => {
      await server.close()
      void started
    }
  },
})
