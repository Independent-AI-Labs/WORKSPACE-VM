import { loadConfig } from "./config.js"
import { buildCaseState, type SessionInfo, type SessionMessage, type SessionReader } from "./context.js"
import { judge, replay, type SessionPort } from "./moderate.js"

type Api = (method: string, path: string, body?: unknown) => Promise<unknown>

export function httpApi(url: string, password: string | undefined, timeoutMs: number): Api {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  return async (method, path, body) => {
    const response = await fetch(url + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text.slice(0, 300)}`)
    return text ? (JSON.parse(text) as { data?: unknown }).data : undefined
  }
}

export function httpPort(api: Api): SessionPort {
  return {
    prompt: (sessionID, text) => api("POST", `/api/session/${sessionID}/prompt`, { text }),
    note: (sessionID, text) =>
      api("POST", `/api/session/${sessionID}/synthetic`, { text, description: "moderator", resume: false }),
    generate: async ({ prompt, model }) => {
      const selected = model ? { id: model.modelID, providerID: model.providerID } : undefined
      return (await api("POST", "/api/experimental/generate/text", { prompt, model: selected })) as { text: string }
    },
  }
}

// Works through the router, so it reaches servers that are already running.
export async function runMod(url: string, db: string, sessionID: string, force: boolean): Promise<string> {
  const config = loadConfig()
  const api = httpApi(url, process.env.OPENCODE_PASSWORD, config.timeouts.classifierMs + 30_000)
  const active = (await api("GET", "/api/session/active")) as Record<string, unknown>
  if (active[sessionID]) throw new Error(`session ${sessionID} is still running; stop it or wait before moderating`)
  const port = httpPort(api)
  if (!force) return replay(port, db, sessionID)
  const reader: SessionReader = {
    get: async (id) => (await api("GET", `/api/session/${id}`)) as SessionInfo,
    context: async (id) => (await api("GET", `/api/session/${id}/context`)) as SessionMessage[],
  }
  const state = await buildCaseState(reader, sessionID, config)
  if (state === undefined) throw new Error(`session ${sessionID} has no response to judge since the last user message`)
  return judge(port, db, sessionID, state.text, config)
}
