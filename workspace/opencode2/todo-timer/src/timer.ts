export interface TodoItem {
  content: string
  status: string
  id?: string
}

export interface TimerEntry {
  startedAt: number
  completedAt?: number
}

const ELAPSED_PATTERN = /\s*\((?:\d+h\s*)?(?:\d+m\s*)?\)$/

export function stripElapsed(content: string): string {
  return content.replace(ELAPSED_PATTERN, "")
}

export function formatElapsed(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60000))
  const hours = Math.floor(minutes / 60)
  const remaining = minutes % 60
  if (hours > 0) return `${hours}h ${remaining}m`
  return `${remaining}m`
}

export function applyElapsed(item: TodoItem, entry: TimerEntry | undefined, now: number): TodoItem {
  if (!entry) return item
  const elapsed = formatElapsed((entry.completedAt ?? now) - entry.startedAt)
  return { ...item, content: `${stripElapsed(item.content)} (${elapsed})` }
}

export function updateTimers(
  items: readonly TodoItem[],
  timers: Map<string, TimerEntry>,
  now: number,
): TodoItem[] {
  return items.map((item) => {
    const key = item.id ?? stripElapsed(item.content)
    let entry = timers.get(key)
    if (!entry && item.status !== "completed") {
      entry = { startedAt: now }
      timers.set(key, entry)
    }
    if (entry && item.status === "completed" && entry.completedAt === undefined) {
      entry.completedAt = now
    }
    if (entry && item.status !== "completed" && entry.completedAt !== undefined) {
      entry.completedAt = undefined
    }
    return applyElapsed(item, entry, now)
  })
}
