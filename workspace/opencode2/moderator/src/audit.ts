import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { moderatorStateRoot, replayPath } from "./config.js"

export interface ModerationDecision {
  timestamp: string
  sessionID: string
  decision: "continue" | "stop" | "blocker" | "error"
  reason: string
  selector: string | null
  text: string
}

export function appendAudit(db: string, decision: ModerationDecision): void {
  const dir = join(moderatorStateRoot(), "audit", db)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${decision.sessionID}.jsonl`)
  appendFileSync(path, `${JSON.stringify({ ...decision, schemaVersion: 2 })}\n`, { mode: 0o600 })
}

export interface ReplayRecord {
  schemaVersion: number
  timestamp: string
  sessionID: string
  decision: "continue" | "stop" | "blocker" | "error"
  reason: string
  selector: string | null
  text: string
  transcript: string
}

export function saveReplay(db: string, record: ReplayRecord): void {
  const path = replayPath(db, record.sessionID)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

export function loadReplay(db: string, sessionID: string): ReplayRecord | undefined {
  const path = replayPath(db, sessionID)
  if (!existsSync(path)) return undefined
  const record = JSON.parse(readFileSync(path, "utf8")) as ReplayRecord
  if (record.schemaVersion !== 2 || record.sessionID !== sessionID || typeof record.text !== "string") {
    throw new Error(`saved moderation decision is invalid: ${path}`)
  }
  return record
}

export function parseVerdict(text: string): { decision: "continue" | "stop" | "blocker"; reason: string } | undefined {
  const trimmed = text.trim()
  const jsonStart = trimmed.indexOf("{")
  const jsonEnd = trimmed.lastIndexOf("}")
  if (jsonStart < 0 || jsonEnd <= jsonStart) return undefined
  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>
    const decision = parsed.decision
    if (decision !== "continue" && decision !== "stop" && decision !== "blocker") return undefined
    const reason = typeof parsed.reason === "string" && parsed.reason ? parsed.reason : "moderator verdict"
    return { decision, reason }
  } catch (error) {
    // The model's text stays out of the log. The caller tries the next model.
    process.stderr.write(`[oc2-moderator] verdict is not valid JSON (${error instanceof Error ? error.name : "unknown error"})\n`)
    return undefined
  }
}
