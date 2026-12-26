import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export interface ModelSelector {
  providerID: string
  modelID: string
}

export interface ModeratorConfig {
  models: ModelSelector[]
  timeouts: { classifierMs: number; pathAccessMs: number; alignmentStepMs: number }
  limits: { contextTokens: number; toolOutputChars: number; goalBytes: number; userNoteBytes: number }
  safeDirectories: string[]
  userNote: string
}

export function oc2Home(): string {
  return process.env.OC2_HOME ? process.env.OC2_HOME : join(homedir(), ".opencode2")
}

export function moderatorStateRoot(): string {
  return join(oc2Home(), "state", "opencode", "moderator")
}

export function configPath(): string {
  return join(moderatorStateRoot(), "config.json")
}

export function modelsPath(): string {
  return join(moderatorStateRoot(), "models.json")
}

export function safeDirectoriesPath(): string {
  return join(moderatorStateRoot(), "safe-directories.yaml")
}

export function replayPath(db: string, sessionID: string): string {
  return join(moderatorStateRoot(), "replay", db, `${sessionID}.json`)
}

export function defaultConfig(): ModeratorConfig {
  return {
    models: [],
    timeouts: { classifierMs: 90000, pathAccessMs: 90000, alignmentStepMs: 90000 },
    limits: { contextTokens: 32768, toolOutputChars: 1024, goalBytes: 16384, userNoteBytes: 16384 },
    safeDirectories: ["/tmp/*", "/opt/*"],
    userNote: "",
  }
}

export function parseSafeDirectories(text: string): string[] {
  const result: string[] = []
  let inList = false
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("safe_directories:")) {
      inList = true
      continue
    }
    if (!inList) continue
    if (line.startsWith("- ")) result.push(line.slice(2).trim())
  }
  return result
}

function validModels(value: unknown): ModelSelector[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter(
    (item): item is ModelSelector =>
      typeof item === "object" && item !== null && typeof item.providerID === "string" && typeof item.modelID === "string",
  )
}

function readStored(path: string): Partial<ModeratorConfig> {
  // No file yet means no operator settings.
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, "utf8")) as Partial<ModeratorConfig>
}

export function loadConfig(): ModeratorConfig {
  const base = defaultConfig()
  const parsed = readStored(configPath())
  let models = validModels(parsed.models)
  if (models === undefined && existsSync(modelsPath())) {
    models = validModels(JSON.parse(readFileSync(modelsPath(), "utf8")))
  }
  let safeDirectories = Array.isArray(parsed.safeDirectories) ? parsed.safeDirectories : undefined
  if (safeDirectories === undefined && existsSync(safeDirectoriesPath())) {
    safeDirectories = parseSafeDirectories(readFileSync(safeDirectoriesPath(), "utf8"))
  }
  return {
    ...base,
    ...parsed,
    models: models ?? base.models,
    timeouts: { ...base.timeouts, ...(parsed.timeouts ?? {}) },
    limits: { ...base.limits, ...(parsed.limits ?? {}) },
    safeDirectories: safeDirectories ?? base.safeDirectories,
    userNote: typeof parsed.userNote === "string" ? parsed.userNote : base.userNote,
  }
}

function writeAtomic(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, path)
}

export function saveConfig(config: ModeratorConfig): void {
  const root = moderatorStateRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeAtomic(configPath(), `${JSON.stringify(config, null, 2)}\n`)
  writeAtomic(modelsPath(), `${JSON.stringify(config.models, null, 2)}\n`)
  const safeYaml = ["# Moderator safe directories", "safe_directories:", ...config.safeDirectories.map((item) => `  - ${item}`), ""].join("\n")
  writeAtomic(safeDirectoriesPath(), safeYaml)
}

export function parseModelList(spec: string): ModelSelector[] {
  const items = spec.split(",").map((part) => part.trim()).filter(Boolean)
  const result: ModelSelector[] = []
  for (const item of items) {
    const [providerID, modelID] = item.split("/")
    if (!providerID || !modelID) {
      throw new Error(`model selector must be <provider>/<model>: ${item}`)
    }
    result.push({ providerID, modelID })
  }
  if (result.length === 0) throw new Error("model list must not be empty")
  return result
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`)
}

export function isSafePath(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(path))
}
