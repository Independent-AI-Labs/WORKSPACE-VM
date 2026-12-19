import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionDirectory } from "./audit.ts";
import { atomicWrite } from "./fs-atomic.ts";
import { DEFAULT_MODERATOR_CONFIG } from "./moderator-config.ts";

export const PATH_CACHE_FILE = "path-cache.json";
export const PATH_CACHE_FLOOR_MS = DEFAULT_MODERATOR_CONFIG.pathAccess.cacheFloorMs;

export function cacheExpiry(extendMinutes: number | undefined, now: number = Date.now(), floorMs: number = PATH_CACHE_FLOOR_MS): number {
  const requested = extendMinutes === undefined ? 0 : extendMinutes * 60000;
  return now + Math.max(floorMs, requested);
}

function base(pattern: string): string {
  return pattern.replace(/\/\*+$/, "").replace(/\/+$/, "");
}

export function cachedMatch(entries: Map<string, number>, pattern: string, now: number = Date.now()): boolean {
  const wanted = base(pattern);
  for (const [cached, expiry] of entries) {
    if (expiry <= now) continue;
    const held = base(cached);
    if (held === wanted || wanted.startsWith(`${held}/`)) return true;
  }
  return false;
}

export function recordApproval(entries: Map<string, number>, patterns: readonly string[], extendMinutes: number | undefined, now: number = Date.now(), floorMs: number = PATH_CACHE_FLOOR_MS): void {
  const expiry = cacheExpiry(extendMinutes, now, floorMs);
  for (const pattern of patterns) {
    const previous = entries.get(pattern);
    if (previous === undefined || previous < expiry) entries.set(pattern, expiry);
  }
}

export async function loadPathCache(sessionID: string): Promise<Map<string, number>> {
  const path = join(sessionDirectory(sessionID), PATH_CACHE_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return new Map();
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`moderator path cache must be an object: ${path}`);
  }
  const entries = (parsed as { entries?: unknown }).entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    throw new Error(`moderator path cache entries must be an object: ${path}`);
  }
  const now = Date.now();
  const live = new Map<string, number>();
  for (const [pattern, expiry] of Object.entries(entries)) {
    if (typeof expiry !== "number" || expiry <= now) continue;
    live.set(pattern, expiry);
  }
  return live;
}

export async function savePathCache(sessionID: string, entries: Map<string, number>): Promise<void> {
  const now = Date.now();
  const live: Record<string, number> = {};
  for (const [pattern, expiry] of entries) {
    if (expiry > now) live[pattern] = expiry;
  }
  const directory = sessionDirectory(sessionID);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await atomicWrite(join(directory, PATH_CACHE_FILE), `${JSON.stringify({ schemaVersion: 1, entries: live }, null, 2)}\n`);
}
