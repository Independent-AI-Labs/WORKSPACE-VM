export interface SessionActivity {
  sessionID: string;
  lastEventAt: number;
}

const ACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionIDOf(properties: Record<string, unknown>): string | undefined {
  const info = properties.info;
  const part = properties.part;
  const candidates = [
    properties.sessionID,
    properties.sessionId,
    isRecord(info) ? info.sessionID : undefined,
    isRecord(part) ? part.sessionID : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && SESSION_ID_PATTERN.test(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Which sessions a live opencode process has touched. Used for process
 * attribution (presence, prompts, trees); liveness comes from the SDK status
 * map, not from this store.
 */
export class ActivityStore {
  private directories = new Map<string, Map<string, SessionActivity>>();

  private directory(directory: string): Map<string, SessionActivity> {
    let current = this.directories.get(directory);
    if (current === undefined) {
      current = new Map();
      this.directories.set(directory, current);
    }
    return current;
  }

  recordEvent(directory: string, event: { type?: string; properties?: unknown }, now = Date.now()): void {
    if (typeof event.type !== "string") return;
    const properties = isRecord(event.properties) ? event.properties : {};
    const sessionID = sessionIDOf(properties);
    if (sessionID === undefined) return;
    const current = this.directory(directory);
    current.set(sessionID, { sessionID, lastEventAt: now });
    for (const [id, activity] of current) {
      if (now - activity.lastEventAt > ACTIVITY_TTL_MS) current.delete(id);
    }
  }

  list(directory: string): SessionActivity[] {
    return [...(this.directories.get(directory)?.values() ?? [])].sort((a, b) => b.lastEventAt - a.lastEventAt);
  }

  clearDirectory(directory: string): void {
    this.directories.delete(directory);
  }
}
