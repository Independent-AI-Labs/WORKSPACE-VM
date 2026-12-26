export type BridgeRequest =
  | { id?: string; op: "ping" }
  | { id?: string; op: "abort"; sessionID: string }
  | { id?: string; op: "close"; sessionID: string }
  | { id?: string; op: "prompt"; sessionID: string; text: string }

export interface BridgeResponse {
  id?: string
  ok: boolean
  op?: string
  error?: string
  data?: Record<string, unknown>
}

export function parseRequest(line: string): BridgeRequest {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error) {
    throw new Error("invalid JSON request", { cause: error })
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("request must be a JSON object")
  }
  const record = parsed as Record<string, unknown>
  const op = record.op
  if (op === "ping") return { id: typeof record.id === "string" ? record.id : undefined, op }
  if (op === "abort" || op === "close") {
    if (typeof record.sessionID !== "string" || !record.sessionID) {
      throw new Error(`${op} requires sessionID`)
    }
    return { id: typeof record.id === "string" ? record.id : undefined, op, sessionID: record.sessionID }
  }
  if (op === "prompt") {
    if (typeof record.sessionID !== "string" || !record.sessionID) {
      throw new Error("prompt requires sessionID")
    }
    if (typeof record.text !== "string") throw new Error("prompt requires text")
    return {
      id: typeof record.id === "string" ? record.id : undefined,
      op,
      sessionID: record.sessionID,
      text: record.text,
    }
  }
  throw new Error("unknown operation")
}
