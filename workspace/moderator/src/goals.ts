import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, normalize, posix, sep } from "node:path";
import { DEFAULT_MODERATOR_CONFIG } from "./moderator-config.ts";

export const DEFAULT_GOALS_ROOT = "/etc/workspace-guard/opencode/goals";
export const MAX_GOAL_BYTES = DEFAULT_MODERATOR_CONFIG.limits.goalBytes;
const GOAL_FILE = "GOALS.md";

export interface GoalFact {
  source: string;
  content: string;
}

export async function loadGoalChain(root: string, sessionID: string, targetPath: string, maxBytes: number = MAX_GOAL_BYTES): Promise<GoalFact[]> {
  if (!posix.isAbsolute(root)) throw new Error(`moderator goals root must be absolute: ${root}`);
  if (!posix.isAbsolute(targetPath)) throw new Error(`moderator goal target must be absolute: ${targetPath}`);
  validateSessionID(sessionID);
  const rootStat = await optionalStat(root);
  if (rootStat === null) return [];
  if (!rootStat.isDirectory()) throw new Error(`moderator goals root is not a directory: ${root}`);
  const rootReal = await realpath(root);
  const target = normalize(targetPath);
  const targetStat = await optionalStat(target);
  const targetIsFile = targetStat !== null && targetStat.isFile();
  const directories = targetIsFile ? ancestors(dirname(target)) : ancestors(target);
  const goals: GoalFact[] = [];
  for (const directory of directories) {
    const mirror = mirrorPath(root, directory);
    await appendGoal(goals, rootReal, mirror, GOAL_FILE, maxBytes);
    await appendGoal(goals, rootReal, mirror, `${sessionID}_GOALS.md`, maxBytes);
  }
  if (targetIsFile) await appendGoal(goals, rootReal, mirrorPath(root, target), GOAL_FILE, maxBytes);
  return goals;
}

export function formatGoals(goals: readonly GoalFact[]): string {
  if (goals.length === 0) return "";
  const sections = goals.map((goal) => `${goal.source}:\n${goal.content.trim()}`);
  return ["Goals:", ...sections].join("\n");
}

function validateSessionID(sessionID: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionID)) {
    throw new Error(`moderator session id is invalid for goals lookup: '${sessionID}'`);
  }
}

function ancestors(target: string): string[] {
  const parts = target.split(sep).filter((part) => part.length > 0);
  const result: string[] = [sep];
  let current: string = sep;
  for (const part of parts) {
    current = current === sep ? `${sep}${part}` : `${current}${sep}${part}`;
    result.push(current);
  }
  return result;
}

function mirrorPath(root: string, target: string): string {
  const parts = target.split(sep).filter((part) => part.length > 0);
  return parts.length === 0 ? root : join(root, ...parts);
}

async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

async function appendGoal(goals: GoalFact[], rootReal: string, mirror: string, name: string, maxBytes: number): Promise<void> {
  const candidate = join(mirror, name);
  const stat = await optionalStat(candidate);
  if (stat === null) return;
  const resolved = await realpath(candidate);
  if (resolved !== rootReal && !resolved.startsWith(`${rootReal}${sep}`)) {
    throw new Error(`moderator goal file escapes the goals root: ${candidate}`);
  }
  const resolvedStat = await lstat(resolved);
  if (!resolvedStat.isFile()) throw new Error(`moderator goal file is not a regular file: ${candidate}`);
  if (resolvedStat.size > maxBytes) {
    throw new Error(`moderator goal file exceeds ${maxBytes} bytes: ${candidate}`);
  }
  const content = await readFile(resolved, "utf8");
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    throw new Error(`moderator goal file exceeds ${maxBytes} bytes: ${candidate}`);
  }
  goals.push({ source: candidate, content });
}
