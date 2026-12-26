import { appendAudit, loadReplay, parseVerdict, saveReplay } from "./audit.js"
import { classify, type GenerateText } from "./classifier.js"
import type { ModeratorConfig } from "./config.js"

// The plugin backs this with its context. The CLI backs it with HTTP calls to the router.
export interface SessionPort {
  prompt(sessionID: string, text: string): Promise<unknown>
  // Adds a note without starting the agent.
  note(sessionID: string, text: string): Promise<unknown>
  generate: GenerateText
}

export function logModerator(sessionID: string, message: string): void {
  process.stderr.write(`${new Date().toISOString()} [oc2-moderator] session=${sessionID} ${message}\n`)
}

async function deliver(port: SessionPort, sessionID: string, decision: string, text: string): Promise<void> {
  if (decision === "continue") await port.prompt(sessionID, `${text}\nContinue the task.`)
  else await port.note(sessionID, text)
}

// Asks the model for a new verdict, applies it, and stores it for replay.
export async function judge(
  port: SessionPort,
  db: string,
  sessionID: string,
  transcript: string,
  config: ModeratorConfig,
): Promise<string> {
  const failures: string[] = []
  const outcome = await classify(transcript, port.generate, config, parseVerdict, (selector, error) => {
    failures.push(`${selector}: ${error}`)
    logModerator(sessionID, `classifier ${selector} failed: ${error}`)
  })
  const timestamp = new Date().toISOString()
  if (!outcome) {
    const reason = config.models.length === 0 ? "moderator has no configured models" : `no valid verdict (${failures.join("; ")})`
    appendAudit(db, { timestamp, sessionID, decision: "error", reason, selector: null, text: "" })
    throw new Error(reason)
  }
  const text = `Automated Moderation: ${outcome.reason}`
  const record = { timestamp, sessionID, decision: outcome.decision, reason: outcome.reason, selector: outcome.selector, text }
  // Stored first, so a failed delivery can still be replayed.
  appendAudit(db, record)
  saveReplay(db, { ...record, schemaVersion: 2, transcript })
  await deliver(port, sessionID, outcome.decision, text)
  return outcome.decision
}

// Applies the stored verdict again. No model is asked.
export async function replay(port: SessionPort, db: string, sessionID: string): Promise<string> {
  const record = loadReplay(db, sessionID)
  if (!record) throw new Error(`no saved moderation decision for ${sessionID}; use --run-mod-force to judge it now`)
  await deliver(port, sessionID, record.decision, record.text)
  const { decision, reason, selector, text } = record
  appendAudit(db, { timestamp: new Date().toISOString(), sessionID, decision, reason: `replay: ${reason}`, selector, text })
  return decision
}
