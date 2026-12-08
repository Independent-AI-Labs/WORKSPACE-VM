import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { configRoot } from "./model-select.ts";

export function safeDirectoriesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configRoot(env), "moderator", "safe-directories.yaml");
}

export async function readSafeDirectories(path: string = safeDirectoriesPath()): Promise<readonly string[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  const parsed = parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`moderator safe directories must be a mapping: ${path}`);
  }
  const list = (parsed as { safe_directories?: unknown }).safe_directories;
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    throw new Error(`moderator safe_directories must be a list: ${path}`);
  }
  const directories: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`moderator safe_directories entries must be non-empty strings: ${path}`);
    }
    directories.push(entry);
  }
  return directories;
}
