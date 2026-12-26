import type { ModeratorConfig } from "./config.js"

// The parts of the OpenCode 2 session message schema that moderation reads.
export interface ToolState {
  status: string
  input?: unknown
  content?: ReadonlyArray<{ type: string; text?: string; uri?: string; name?: string | null }>
  error?: { type: string; message: string }
}

export interface ContentPart {
  type: string
  text?: string
  name?: string
  state?: ToolState
}

export interface SessionMessage {
  id: string
  type: string
  text?: string
  description?: string
  files?: ReadonlyArray<{ name?: string; mime: string }>
  content?: ReadonlyArray<ContentPart>
  command?: string
  status?: string
  exit?: number | string
  summary?: string
}

export interface SessionInfo {
  parentID?: string
  location: { directory: string }
  revert?: { messageID: string }
}

export interface SessionReader {
  get(sessionID: string): Promise<SessionInfo>
  context(sessionID: string): Promise<ReadonlyArray<SessionMessage>>
}

export interface CaseState {
  // Identifies the judged response, so one response is judged once.
  assistantID: string
  text: string
}

interface Selection {
  assistantID: string | undefined
  response: string
  earlierSteps: string[]
  tools: string[]
  requests: string[]
  decisions: string[]
  summary: string
  notes: string[]
}

const MODERATOR_TEXT = /^[^\p{L}\p{N}]*Automated Moderation:/u
const DISMISSED = "The user dismissed this question"
const DECLINED = "The user declined this tool call"
const RULE_DENIAL = "Permission denied"
const NOTE_COUNT = 5
const NOTE_CHARS = 512

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`
}

// The end of a response holds its questions and next steps, so the start is cut.
function clipStart(text: string, limit: number): string {
  return text.length <= limit ? text : `[truncated]\n${text.slice(-limit)}`
}

// Keeps the newest entries that fit and states how many older ones were left out.
export function fitNewest(entries: readonly string[], limit: number): string[] {
  let start = entries.length
  let used = 0
  while (start > 0) {
    const size = entries[start - 1].length + 1
    if (start < entries.length && used + size > limit) break
    used += size
    start -= 1
  }
  const kept = entries.slice(start)
  return start === 0 ? kept : [`[${start} older omitted]`, ...kept]
}

function outputText(state: ToolState): string {
  return (state.content ?? []).map((item) => item.text ?? `[file: ${item.name ?? item.uri ?? "unnamed"}]`).join("\n")
}

function inputText(state: ToolState): string {
  return typeof state.input === "string" ? state.input : JSON.stringify(state.input ?? {})
}

function toolLine(name: string, state: ToolState, limit: number): string {
  const error = state.error ? ` error=${clip(`${state.error.type}: ${state.error.message}`, limit)}` : ""
  return `${name} status=${state.status} input=${clip(inputText(state), limit)} output=${clip(outputText(state), limit)}${error}`
}

function decisionLine(name: string, state: ToolState, limit: number): string | undefined {
  const message = state.error?.message ?? ""
  if (name === "question") {
    if (state.status === "completed") return outputText(state)
    return message.includes(DISMISSED) ? `User dismissed the question: ${inputText(state)}` : undefined
  }
  const call = `${name} ${clip(inputText(state), limit)}`
  if (message.includes(DECLINED)) return `User declined: ${call}`
  // OpenCode reports user feedback and custom rule reasons with the same error type.
  if (state.error?.type === "permission.rejected" && !message.startsWith(RULE_DENIAL)) {
    return `Permission refused by the user or a rule: ${call} (${message})`
  }
  return undefined
}

function requestText(message: SessionMessage): string {
  const files = (message.files ?? []).map((file) => `[attached file: ${file.name ?? file.mime}]`)
  return [message.text ?? "", ...files].filter(Boolean).join("\n") || "Continue the unfinished work."
}

function isModeratorMessage(message: SessionMessage): boolean {
  if (message.type === "synthetic") return message.description === "moderator" || MODERATOR_TEXT.test(message.text ?? "")
  return message.type === "user" && MODERATOR_TEXT.test(message.text ?? "")
}

function select(all: ReadonlyArray<SessionMessage>, revertID: string | undefined, limit: number): Selection {
  const cut = revertID === undefined ? -1 : all.findIndex((message) => message.id === revertID)
  const messages = cut < 0 ? all : all.slice(0, cut)
  const result: Selection = {
    assistantID: undefined, response: "", earlierSteps: [], tools: [], requests: [], decisions: [], summary: "", notes: [],
  }
  let texts: string[] = []
  for (const message of messages) {
    if (isModeratorMessage(message)) {
      result.notes.push(clip(message.text ?? "", NOTE_CHARS))
    } else if (message.type === "user") {
      result.requests.push(clip(requestText(message), limit * 16))
      // A new request starts a new turn.
      texts = []
      result.tools = []
      result.assistantID = undefined
    } else if (message.type === "shell") {
      result.requests.push(`[the user ran a shell command: ${clip(message.command ?? "", limit)} status=${message.status} exit=${message.exit ?? "none"}]`)
    } else if (message.type === "compaction" && message.status === "completed") {
      result.summary = message.summary ?? ""
    } else if (message.type === "assistant") {
      result.assistantID = message.id
      const text = (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n").trim()
      if (text) texts.push(text)
      for (const part of message.content ?? []) {
        if (part.type !== "tool" || part.name === undefined || part.state === undefined) continue
        result.tools.push(toolLine(part.name, part.state, limit))
        const decision = decisionLine(part.name, part.state, limit)
        if (decision !== undefined) result.decisions.push(decision)
      }
    }
  }
  result.response = texts.at(-1) ?? ""
  result.earlierSteps = texts.slice(0, -1)
  result.notes = result.notes.slice(-NOTE_COUNT)
  return result
}

// Builds the moderator's view of a session, or undefined when there is no response to judge.
export async function buildCaseState(reader: SessionReader, sessionID: string, config: ModeratorConfig): Promise<CaseState | undefined> {
  const perTool = config.limits.toolOutputChars
  const session = await reader.get(sessionID)
  const current = select(await reader.context(sessionID), session.revert?.messageID, perTool)
  if (current.assistantID === undefined) return undefined

  const parentRequests: string[] = []
  const parentDecisions: string[] = []
  const visited = new Set([sessionID])
  let parentID = session.parentID
  while (parentID !== undefined) {
    if (visited.has(parentID)) throw new Error(`parent session cycle at ${parentID}`)
    visited.add(parentID)
    const parent = await reader.get(parentID)
    const selected = select(await reader.context(parentID), parent.revert?.messageID, perTool)
    parentRequests.unshift(...selected.requests)
    parentDecisions.unshift(...selected.decisions)
    parentID = parent.parentID
  }

  // Budgets are shares of the configured size, at four characters per token.
  const size = config.limits.contextTokens * 4
  const sections = [`The agent's latest response (judge this):\n${clipStart(current.response || "(no text)", size / 4)}`]
  const list = (title: string, entries: readonly string[], share: number): void => {
    if (entries.length > 0) sections.push([title, ...fitNewest(entries, size * share).map((entry) => `- ${entry}`)].join("\n"))
  }
  list("Earlier assistant text in this turn (context only):", current.earlierSteps, 1 / 16)
  list("Tool calls in this turn:", current.tools, 1 / 4)
  list("User requests (oldest first):", current.requests, 3 / 16)
  list("User decisions (oldest first):", current.decisions, 1 / 16)
  list("Parent session user requests:", parentRequests, 1 / 32)
  list("Parent session user decisions:", parentDecisions, 1 / 32)
  if (current.summary) sections.push(`Summary of the compacted earlier conversation:\n${clip(current.summary, size / 16)}`)
  list("Recent moderator messages (not from the user):", current.notes, 1 / 32)
  sections.push(`Working directory: ${session.location.directory}`)
  return { assistantID: current.assistantID, text: sections.join("\n\n") }
}
