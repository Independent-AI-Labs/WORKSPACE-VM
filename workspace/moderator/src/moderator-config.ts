import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWrite } from "./fs-atomic.ts";

export interface ModelSelector {
  providerID: string;
  modelID: string;
  attempts?: number;
  retryDelayMs?: number;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelDefaults {
  attempts: number;
  retryDelayMs: number;
}

export interface ModeratorConfig {
  models: ModelSelector[];
  modelDefaults: ModelDefaults;
  reasoningEffort: ReasoningEffort;
  timeouts: {
    classifierMs: number;
    pathAccessMs: number;
    alignmentStepMs: number;
  };
  retries: {
    classifierTimeoutCycles: number;
    contextLimitAttempts: number;
    continuationVerifyAttempts: number;
    continuationVerifyIntervalMs: number;
  };
  limits: {
    contextTokens: number;
    toolOutputChars: number;
    alignmentSteps: number;
    escalationLimit: number;
    goalBytes: number;
    userNoteBytes: number;
  };
  alignmentTools: {
    maxOutputChars: number;
    maxGlobResults: number;
    maxGrepMatches: number;
    maxGrepFileBytes: number;
    webFetchTimeoutMs: number;
    webSearchTimeoutMs: number;
  };
  pathAccess: {
    batchWindowMs: number;
    cacheFloorMs: number;
    dedupTtlMs: number;
  };
  toasts: {
    maxPending: number;
  };
}

export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 1000;
export const DEFAULT_MODERATOR_TIMEOUT_MS = 90000;

export const DEFAULT_MODERATOR_CONFIG: ModeratorConfig = {
  models: [
    { providerID: "workspace-gw-alibaba-token-plan-passthrough", modelID: "deepseek-v4.1-flash-1214", attempts: DEFAULT_ATTEMPTS, retryDelayMs: DEFAULT_RETRY_DELAY_MS },
    { providerID: "workspace-gw-opencode-go-api-key", modelID: "deepseek-v4.1-flash-1214", attempts: DEFAULT_ATTEMPTS, retryDelayMs: DEFAULT_RETRY_DELAY_MS },
    { providerID: "workspace-gw-opencode-go-api-key", modelID: "gpt-5.6-luna", attempts: DEFAULT_ATTEMPTS, retryDelayMs: DEFAULT_RETRY_DELAY_MS },
  ],
  modelDefaults: { attempts: DEFAULT_ATTEMPTS, retryDelayMs: DEFAULT_RETRY_DELAY_MS },
  reasoningEffort: "low",
  timeouts: {
    classifierMs: DEFAULT_MODERATOR_TIMEOUT_MS,
    pathAccessMs: DEFAULT_MODERATOR_TIMEOUT_MS,
    alignmentStepMs: DEFAULT_MODERATOR_TIMEOUT_MS,
  },
  retries: {
    classifierTimeoutCycles: 3,
    contextLimitAttempts: 3,
    continuationVerifyAttempts: 20,
    continuationVerifyIntervalMs: 100,
  },
  limits: {
    contextTokens: 32768,
    toolOutputChars: 1024,
    alignmentSteps: 256,
    escalationLimit: 32,
    goalBytes: 16384,
    userNoteBytes: 16384,
  },
  alignmentTools: {
    maxOutputChars: 24000,
    maxGlobResults: 200,
    maxGrepMatches: 100,
    maxGrepFileBytes: 1000000,
    webFetchTimeoutMs: 15000,
    webSearchTimeoutMs: 25000,
  },
  pathAccess: {
    batchWindowMs: 400,
    cacheFloorMs: 300000,
    dedupTtlMs: 600000,
  },
  toasts: {
    maxPending: 16,
  },
};

export function configRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.length > 0) return join(xdg, "opencode");
  const home = env.HOME;
  if (home !== undefined && home.length > 0) return join(home, ".config", "opencode");
  throw new Error("moderator requires XDG_CONFIG_HOME or HOME");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configRoot(env), "moderator", "config.json");
}

export function modelsPath(env: NodeJS.ProcessEnv = process.env): string {
  return configPath(env);
}

export function parseModeratorConfig(raw: unknown): ModeratorConfig {
  const root = asRecord(raw, "moderator config");
  const modelDefaults = readSection<ModelDefaults>(root.modelDefaults, "modelDefaults", [["attempts", 1], ["retryDelayMs", 0]]);
  const models = parseModels({ models: root.models }, modelDefaults);
  const reasoningEffort = root.reasoningEffort;
  if (typeof reasoningEffort !== "string" || !isReasoningEffort(reasoningEffort)) {
    throw new Error("moderator config field 'reasoningEffort' is invalid");
  }
  return {
    models,
    modelDefaults,
    reasoningEffort,
    timeouts: readSection(root.timeouts, "timeouts", [["classifierMs", 1], ["pathAccessMs", 1], ["alignmentStepMs", 1]]),
    retries: readSection(root.retries, "retries", [
      ["classifierTimeoutCycles", 1],
      ["contextLimitAttempts", 1],
      ["continuationVerifyAttempts", 1],
      ["continuationVerifyIntervalMs", 0],
    ]),
    limits: readSection(root.limits, "limits", [
      ["contextTokens", 1],
      ["toolOutputChars", 1],
      ["alignmentSteps", 1],
      ["escalationLimit", 1],
      ["goalBytes", 1],
      ["userNoteBytes", 1],
    ]),
    alignmentTools: readSection(root.alignmentTools, "alignmentTools", [
      ["maxOutputChars", 1],
      ["maxGlobResults", 1],
      ["maxGrepMatches", 1],
      ["maxGrepFileBytes", 1],
      ["webFetchTimeoutMs", 1],
      ["webSearchTimeoutMs", 1],
    ]),
    pathAccess: readSection(root.pathAccess, "pathAccess", [
      ["batchWindowMs", 0],
      ["cacheFloorMs", 0],
      ["dedupTtlMs", 0],
    ]),
    toasts: readSection(root.toasts, "toasts", [["maxPending", 1]]),
  };
}

export function parseModels(raw: unknown, defaults: ModelDefaults = DEFAULT_MODERATOR_CONFIG.modelDefaults): ModelSelector[] {
  const root = asRecord(raw, "moderator model source");
  const models = root.models;
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error("moderator model source requires a non-empty models array");
  }
  const result: ModelSelector[] = [];
  for (const entry of models) {
    const record = asRecord(entry, "moderator model entry");
    const providerID = record.providerID;
    const modelID = record.modelID;
    if (typeof providerID !== "string" || providerID.length === 0) {
      throw new Error("moderator model entry requires a non-empty providerID");
    }
    if (typeof modelID !== "string" || modelID.length === 0) {
      throw new Error("moderator model entry requires a non-empty modelID");
    }
    const attempts = readCount(record, "attempts", defaults.attempts, 1);
    const retryDelayMs = readCount(record, "retryDelayMs", defaults.retryDelayMs, 0);
    result.push({ providerID, modelID, attempts, retryDelayMs });
  }
  assertSelectors(result, "moderator model source requires a non-empty models array");
  return result;
}

export async function readModeratorConfig(path: string = configPath()): Promise<ModeratorConfig> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new Error(`moderator config is missing: ${path}; run make install-moderator`);
    }
    throw error;
  }
  return parseModeratorConfig(JSON.parse(raw) as unknown);
}

export async function writeModeratorConfig(config: ModeratorConfig, path: string = configPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWrite(path, `${JSON.stringify(config, null, 2)}\n`);
}

export async function readModels(path: string = configPath()): Promise<ModelSelector[]> {
  return (await readModeratorConfig(path)).models;
}

export async function writeModels(models: readonly ModelSelector[], path: string = configPath()): Promise<void> {
  const current = await readModeratorConfig(path);
  const next = parseModels({ models }, current.modelDefaults);
  await writeModeratorConfig({ ...current, models: next }, path);
}

export async function replaceTopModel(selector: ModelSelector, path: string = configPath()): Promise<ModelSelector[]> {
  const current = await readModeratorConfig(path);
  const next = parseModels({ models: [selector, ...current.models.slice(1)] }, current.modelDefaults);
  await writeModeratorConfig({ ...current, models: next }, path);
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

function isReasoningEffort(value: string): value is ReasoningEffort {
  return value === "none" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function readSection<T>(value: unknown, label: string, fields: readonly (readonly [string, number])[]): T {
  const record = asRecord(value, `moderator config section '${label}'`);
  const result: Record<string, number> = {};
  for (const [field, min] of fields) {
    result[field] = readCount(record, field, Number.NaN, min, `moderator config field '${label}.${field}'`);
  }
  return result as T;
}

function readCount(record: Record<string, unknown>, field: string, defaultValue: number, min: number, prefix = "moderator model entry field"): number {
  const value = record[field];
  if (value === undefined && !Number.isNaN(defaultValue)) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${prefix} '${field}' must be an integer >= ${min}`);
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
