import { Plugin } from "@opencode/plugin"
import { loadConfig, isSafePath } from "./config.js"
import { buildCaseState, type SessionReader } from "./context.js"
import { judge, logModerator, type SessionPort } from "./moderate.js"

function dbName(): string {
  return process.env.OPENCODE_DB ? process.env.OPENCODE_DB : "opencode.db"
}

const USER_NOTE_LABEL = "Moderator (user-note):"

export function injectUserNote(messages: Array<{ role?: string; content?: ReadonlyArray<unknown> }>, note: string): void {
  const text = note.trim()
  if (!text) return
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== "user") continue
    const content = Array.isArray(message.content) ? message.content : []
    const already = content.some(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        typeof (part as { text?: unknown }).text === "string" &&
        (part as { text: string }).text.includes(USER_NOTE_LABEL),
    )
    if (already) return
    const part = { type: "text", text: `${USER_NOTE_LABEL} ${text}`, synthetic: true }
    ;(message as { content: ReadonlyArray<unknown> }).content = [...content, part]
    return
  }
}

export default Plugin.define({
  id: "workspace-oc2-moderator",
  async setup(ctx) {
    const registrations: Array<{ dispose: () => Promise<void> }> = []
    const port: SessionPort = {
      prompt: (sessionID, text) => ctx.session.prompt({ sessionID, text }),
      note: (sessionID, text) => ctx.session.synthetic({ sessionID, text, description: "moderator", resume: false }),
      generate: ({ prompt, model }) =>
        ctx.experimental.generate.text({
          prompt,
          model: model ? { id: model.modelID, providerID: model.providerID } : undefined,
        }),
    }

    const reader: SessionReader = {
      get: (sessionID) => ctx.session.get({ sessionID }),
      context: (sessionID) => ctx.session.context({ sessionID }),
    }

    registrations.push(
      await ctx.permission.hook("evaluate", (input) => {
        if (!input.action.toLowerCase().includes("external")) return
        const config = loadConfig()
        if (input.resources.length > 0 && input.resources.every((resource) => isSafePath(resource, config.safeDirectories))) {
          input.effect = "allow"
          input.message = "moderator: path access is confined to safe directories"
        }
      }),
    )

    registrations.push(
      await ctx.session.hook("context", (input) => {
        const note = loadConfig().userNote
        injectUserNote(
          input.messages as Array<{ role?: string; content?: ReadonlyArray<unknown> }>,
          note,
        )
      }),
    )

    const moderate = async (sessionID: string): Promise<void> => {
      const config = loadConfig()
      const state = await buildCaseState(reader, sessionID, config)
      if (state === undefined) return
      if ((await ctx.storage.get(`moderated/${sessionID}`)) === state.assistantID) return
      await judge(port, dbName(), sessionID, state.text, config)
      await ctx.storage.set(`moderated/${sessionID}`, state.assistantID)
    }

    registrations.push(
      await ctx.session.hook("experimental.idle", async (input) => {
        if (input.background.length > 0) return
        try {
          await moderate(input.sessionID)
        } catch (error) {
          // A moderation failure must not break the host session.
          logModerator(input.sessionID, `moderation failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }),
    )

    return async () => {
      for (const registration of registrations) {
        await registration.dispose()
      }
    }
  },
})
