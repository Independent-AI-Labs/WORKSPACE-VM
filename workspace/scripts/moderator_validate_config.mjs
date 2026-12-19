import { readFileSync } from "node:fs";

const path = process.argv[2];
if (path === undefined) throw new Error("config path is required");
const parsed = JSON.parse(readFileSync(path, "utf8"));
if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("moderator config must be an object");
const efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
if (!efforts.has(parsed.reasoningEffort)) throw new Error("reasoningEffort is invalid");
checkSection(parsed.modelDefaults, "modelDefaults", [["attempts", 1], ["retryDelayMs", 0]]);
checkSection(parsed.timeouts, "timeouts", [["classifierMs", 1], ["pathAccessMs", 1], ["alignmentStepMs", 1]]);
checkSection(parsed.retries, "retries", [
  ["classifierTimeoutCycles", 1],
  ["contextLimitAttempts", 1],
  ["continuationVerifyAttempts", 1],
  ["continuationVerifyIntervalMs", 0],
]);
checkSection(parsed.limits, "limits", [
  ["contextTokens", 1],
  ["toolOutputChars", 1],
  ["alignmentSteps", 1],
  ["escalationLimit", 1],
  ["goalBytes", 1],
  ["userNoteBytes", 1],
]);
checkSection(parsed.alignmentTools, "alignmentTools", [
  ["maxOutputChars", 1],
  ["maxGlobResults", 1],
  ["maxGrepMatches", 1],
  ["maxGrepFileBytes", 1],
  ["webFetchTimeoutMs", 1],
  ["webSearchTimeoutMs", 1],
]);
checkSection(parsed.pathAccess, "pathAccess", [["batchWindowMs", 0], ["cacheFloorMs", 0], ["dedupTtlMs", 0]]);
checkSection(parsed.toasts, "toasts", [["maxPending", 1]]);
if (!Array.isArray(parsed.models) || parsed.models.length === 0) throw new Error("models array is empty");
const keys = new Set();
for (const entry of parsed.models) {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("model entry must be an object");
  if (typeof entry.providerID !== "string" || entry.providerID.length === 0) throw new Error("providerID is missing");
  if (typeof entry.modelID !== "string" || entry.modelID.length === 0) throw new Error("modelID is missing");
  if (entry.attempts !== undefined && (!Number.isInteger(entry.attempts) || entry.attempts < 1)) throw new Error("attempts must be an integer >= 1");
  if (entry.retryDelayMs !== undefined && (!Number.isInteger(entry.retryDelayMs) || entry.retryDelayMs < 0)) throw new Error("retryDelayMs must be an integer >= 0");
  const key = `${entry.providerID}/${entry.modelID}`;
  if (keys.has(key)) throw new Error(`model selector is duplicated: ${key}`);
  keys.add(key);
}

function checkSection(value, label, fields) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const [field, min] of fields) {
    const item = value[field];
    if (!Number.isInteger(item) || item < min) throw new Error(`${label}.${field} must be an integer >= ${min}`);
  }
}
