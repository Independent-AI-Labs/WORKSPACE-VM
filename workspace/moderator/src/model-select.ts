import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWrite } from "./fs-atomic.ts";

export interface ModelSelector {
  providerID: string;
  modelID: string;
  attempts?: number;
  retryDelayMs?: number;
}

export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 1000;

export function configRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.length > 0) return join(xdg, "opencode");
  const home = env.HOME;
  if (home !== undefined && home.length > 0) return join(home, ".config", "opencode");
  throw new Error("moderator requires XDG_CONFIG_HOME or HOME");
}

export function modelsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configRoot(env), "moderator", "models.json");
}

export function parseModels(raw: unknown): ModelSelector[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("moderator models.json must be an object");
  }
  const models = (raw as { models?: unknown }).models;
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error("moderator models.json requires a non-empty models array");
  }
  const result: ModelSelector[] = [];
  for (const entry of models) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("moderator model entry must be an object");
    }
    const record = entry as Record<string, unknown>;
    const providerID = record.providerID;
    const modelID = record.modelID;
    if (typeof providerID !== "string" || providerID.length === 0) {
      throw new Error("moderator model entry requires a non-empty providerID");
    }
    if (typeof modelID !== "string" || modelID.length === 0) {
      throw new Error("moderator model entry requires a non-empty modelID");
    }
    const attempts = readCount(record, "attempts", DEFAULT_ATTEMPTS, 1);
    const retryDelayMs = readCount(record, "retryDelayMs", DEFAULT_RETRY_DELAY_MS, 0);
    result.push({ providerID, modelID, attempts, retryDelayMs });
  }
  assertSelectors(result, "moderator models.json requires a non-empty models array");
  return result;
}

export async function readModels(path: string = modelsPath()): Promise<ModelSelector[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new Error(`moderator model source is missing: ${path}`);
    }
    throw error;
  }
  return parseModels(JSON.parse(raw) as unknown);
}

export async function writeModels(models: readonly ModelSelector[], path: string = modelsPath()): Promise<void> {
  assertSelectors(models, "moderator model list must not be empty");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWrite(path, `${JSON.stringify({ models }, null, 2)}\n`);
}

export async function replaceTopModel(selector: ModelSelector, path: string = modelsPath()): Promise<ModelSelector[]> {
  const models = await readModels(path);
  const next = [selector, ...models.slice(1)];
  await writeModels(next, path);
  return next;
}

export function parseSelectorList(value: string): ModelSelector[] {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error("model list must contain provider/model selectors");
  }
  const models: ModelSelector[] = [];
  for (const part of parts) {
    const slash = part.indexOf("/");
    if (slash <= 0 || slash === part.length - 1 || part.indexOf("/", slash + 1) >= 0) {
      throw new Error(`model selector must be provider/model: ${part}`);
    }
    models.push({ providerID: part.slice(0, slash), modelID: part.slice(slash + 1) });
  }
  assertSelectors(models, "model list must contain provider/model selectors");
  return models;
}

function readCount(record: Record<string, unknown>, field: string, defaultCount: number, min: number): number {
  const value = record[field];
  if (value === undefined) return defaultCount;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`moderator model entry field '${field}' must be an integer >= ${min}`);
  }
  return value;
}

function assertSelectors(models: readonly ModelSelector[], emptyMessage: string): void {
  if (models.length === 0) throw new Error(emptyMessage);
  const keys = new Set<string>();
  for (const model of models) {
    if (model.providerID.length === 0 || model.modelID.length === 0) {
      throw new Error("moderator model selector requires providerID and modelID");
    }
    const key = `${model.providerID}/${model.modelID}`;
    if (keys.has(key)) throw new Error(`moderator model selector is duplicated: ${key}`);
    keys.add(key);
  }
}
