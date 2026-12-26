import { Plugin } from "@opencode/plugin"
import { type TodoItem, updateTimers } from "./timer.js"

export interface TimerState {
  timers: Map<string, { startedAt: number; completedAt?: number }>
}

export function readTodos(input: unknown): TodoItem[] | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  if (!Array.isArray(record.todos)) return undefined
  const items: TodoItem[] = []
  for (const entry of record.todos) {
    if (typeof entry !== "object" || entry === null) continue
    const item = entry as Record<string, unknown>
    if (typeof item.content !== "string" || typeof item.status !== "string") continue
    items.push({
      content: item.content,
      status: item.status,
      id: typeof item.id === "string" ? item.id : undefined,
    })
  }
  return items
}

export function applyTodos(input: unknown, timers: Map<string, { startedAt: number; completedAt?: number }>, now: number): boolean {
  if (typeof input !== "object" || input === null) return false
  const record = input as Record<string, unknown>
  const todos = readTodos(input)
  if (!todos) return false
  record.todos = updateTimers(todos, timers, now)
  return true
}

export default Plugin.define({
  id: "workspace-oc2-todo-timer",
  async setup(ctx) {
    const timers = new Map<string, { startedAt: number; completedAt?: number }>()
    const registrations: Array<{ dispose: () => Promise<void> }> = []
    registrations.push(
      await ctx.tool.hook("execute.before", (input) => {
        if (input.tool !== "todowrite" && input.tool !== "todo") return
        applyTodos(input.input, timers, Date.now())
      }),
    )
    registrations.push(
      await ctx.tool.hook("execute.after", (input) => {
        if (input.tool !== "todowrite" && input.tool !== "todo") return
        applyTodos(input.input, timers, Date.now())
      }),
    )
    const started = (async () => {
      for await (const event of ctx.event.subscribe()) {
        if (event.type === "session.deleted") {
          timers.clear()
        }
      }
    })().catch((error: unknown) => {
      process.stderr.write(`[oc2-todo-timer] event stream ended: ${error instanceof Error ? error.message : String(error)}\n`)
    })
    return async () => {
      for (const registration of registrations) {
        await registration.dispose()
      }
      void started
    }
  },
})
