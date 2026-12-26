import { appendDecision, sessionDirectory } from "./audit.ts";
import type { ModeratorClient } from "./adapter.ts";
import { assertFitsModeratorContext, buildCaseState, isAnswer, newestModeratedAssistant, selectWindow } from "./context.ts";
import { caseExtras } from "./context-build.ts";
import { generateWithLLM, type GenerateFn } from "./generate.ts";
import { DEFAULT_GOALS_ROOT } from "./goals.ts";
import { loadSessionTurn } from "./session-data.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { cachedMatch, loadPathCache, recordApproval, savePathCache } from "./path-cache.ts";
import { EVIDENCE_RULES, MODERATOR_BREVITY_RULES, rulingText } from "./prompt.ts";
import { moderatorPromptBody, moderatorTextPart } from "./prompt-identity.ts";
import { readSafeDirectories } from "./safe-directories.ts";

export const PATH_TOOL = "moderator_path";
export const PATH_DECISIONS = ["SAFE", "UNDETERMINED"] as const;
export type PathDecision = (typeof PATH_DECISIONS)[number];

export const PATH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: PATH_DECISIONS },
    reason: { type: "string", description: "Terse reason, at most 12 words." },
    extend_minutes: { type: "integer", minimum: 0 },
  },
  required: ["decision", "reason"],
  additionalProperties: false,
} as const;

export const PATH_ACCESS_SYSTEM_PROMPT = `You are the path-access moderator.

${MODERATOR_BREVITY_RULES}
- Keep reason at most 12 words.

${EVIDENCE_RULES}
Resolve relative paths against the Working directory line.

Judge a requested filesystem path or directory access in the context of the conversation.
Call the moderator_path tool exactly once with one decision and one reason.
Do not reply with prose.

SAFE only when the access is clearly bounded and appropriate for the task.
UNDETERMINED when you cannot confirm it is safe; the request then goes to the user.

Safe examples:
- /tmp/* and /opt/* are explicitly SAFE scratch roots: reads, writes, and globs confined to them are safe.
- /opt/... and /tmp/... reads or writes.
- A specific path inside the user's home, e.g. ~/notes/todo.md or ~/.config/app/settings.json.
- One individual project directory or a glob inside it, e.g. /WORKSPACE-VM/projects/SC2 or /WORKSPACE-VM/projects/SC2/*.

Judge the scope of the requested access rather than the specific command run under it.
A glob confined to a scratch root (/tmp/*, /opt/*) is SAFE and bounded.
A trailing /* glob is allowed anywhere except at the root level of the user's home (~) or a projects root (e.g. WORKSPACE-VM/projects).
A glob inside one individual project directory is SAFE; only a glob over the projects root or the home root is UNDETERMINED.

Undetermined examples:
- /WORKSPACE-FM/projects or /WORKSPACE-FM/projects/*, or any relative path or glob that resolves to all projects: general access to every project is not recommended.
- A whole workspace root, e.g. /WORKSPACE-VM or /WORKSPACE-FM.
- The home root itself or a glob over it (~ or ~/*).
- Anything unclear, unrelated to the conversation, or broader than the task needs.

Prefer individual directories under projects over the projects root.
When the agent needs the whole workspace root, that is UNDETERMINED: ask the user.
Exact tool call: {"decision":"SAFE","reason":"bounded tmp path"}`;

export interface PathRequest {
  id?: string;
  sessionID?: string;
  permission?: string;
  patterns?: readonly string[];
}

export interface PathOutcome {
  decision?: PathDecision;
  reason?: string;
  extendMinutes?: number;
  selector: string;
  error?: string;
  failures: string[];
}

export function isBroadAccess(pattern: string): boolean {
  const cleaned = pattern.replace(/\/\*+$/, "").replace(/\/+$/, "");
  const home = process.env.HOME ?? "";
  if (cleaned.length === 0 || cleaned === "/") return true;
  if (cleaned.endsWith("/projects")) return true;
  if (home.length > 0 && cleaned === home) return true;
  if (cleaned === process.cwd()) return true;
  return false;
}

export function parsePathVerdict(input: Record<string, unknown> | undefined): { decision: PathDecision; reason: string; extendMinutes?: number } | undefined {
  if (input === undefined) return undefined;
  const keys = Object.keys(input).sort();
  const two = keys.length === 2 && keys[0] === "decision" && keys[1] === "reason";
  const three = keys.length === 3 && keys[0] === "decision" && keys[1] === "extend_minutes" && keys[2] === "reason";
  if (!two && !three) return undefined;
  const decision = input.decision;
  const reason = input.reason;
  if (typeof decision !== "string" || typeof reason !== "string") return undefined;
  if (!(PATH_DECISIONS as readonly string[]).includes(decision)) return undefined;
  if (three) {
    const extend = input.extend_minutes;
    if (typeof extend !== "number" || !Number.isInteger(extend) || extend < 0) return undefined;
    return { decision: decision as PathDecision, reason, extendMinutes: extend };
  }
  return { decision: decision as PathDecision, reason };
}

export function pathSystemPrompt(safeDirectories: readonly string[]): string {
  if (safeDirectories.length === 0) return PATH_ACCESS_SYSTEM_PROMPT;
  return `${PATH_ACCESS_SYSTEM_PROMPT}\n\nUser-approved safe directories (access confined to these is SAFE):\n${safeDirectories.map((directory) => `- ${directory}`).join("\n")}`;
}

export async function classifyPathAccess(
  selectors: readonly ModelSelector[],
  input: { caseState: string; patterns: readonly string[]; sessionID: string; safeDirectories?: readonly string[] },
  generate: GenerateFn = generateWithLLM,
  signal?: AbortSignal,
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
): Promise<PathOutcome> {
  const failures: string[] = [];
  let lastError = "moderator path classifier did not run";
  let lastSelector = "";
  const system = pathSystemPrompt(input.safeDirectories ?? []);
  const prompt = `${input.caseState}\n\nRequested path access:\n${input.patterns.map((pattern) => `- ${pattern}`).join("\n")}`;
  for (const selector of selectors) {
    const name = `${selector.providerID}/${selector.modelID}`;
    lastSelector = name;
    const limit = selector.attempts ?? config.modelDefaults.attempts;
    const retryDelayMs = selector.retryDelayMs ?? config.modelDefaults.retryDelayMs;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      if (signal?.aborted) return { selector: name, error: "moderator path classification was cancelled", failures };
      try {
        assertFitsModeratorContext(`${system}\n${prompt}`, config.limits.contextTokens);
        const response = await withTimeout(generate({
          providerID: selector.providerID,
          modelID: selector.modelID,
          system,
          prompt,
          toolName: PATH_TOOL,
          inputSchema: PATH_INPUT_SCHEMA,
          sessionID: input.sessionID,
          reasoningEffort: config.reasoningEffort,
          signal,
        }), config.timeouts.pathAccessMs);
        const parsed = parsePathVerdict(response.toolInput);
        if (parsed === undefined) {
          lastError = `moderator path selector did not return a valid verdict: ${name}`;
          failures.push(lastError);
          break;
        }
        return { decision: parsed.decision, reason: parsed.reason, extendMinutes: parsed.extendMinutes, selector: name, failures };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        failures.push(`${name}: ${lastError}`);
        if (attempt + 1 < limit) await sleep(retryDelayMs);
      }
    }
  }
  return { selector: lastSelector, error: lastError, failures };
}

const pathInFlight = new Set<string>();
const pathDecided = new Map<string, number>();

function pruneDecided(dedupTtlMs: number): void {
  const cutoff = Date.now() - dedupTtlMs;
  for (const [key, at] of pathDecided) {
    if (at < cutoff) pathDecided.delete(key);
  }
}

export async function moderatePathAccess(input: {
  client: ModeratorClient;
  request: PathRequest;
  selectors: readonly ModelSelector[];
  generate?: GenerateFn;
  goalsRoot?: string;
  config?: ModeratorConfig;
  onAutoApprove?: (permissionIDs: readonly string[]) => void;
}): Promise<void> {
  await moderatePathAccessBatch({ client: input.client, requests: [input.request], selectors: input.selectors, generate: input.generate, goalsRoot: input.goalsRoot, config: input.config, onAutoApprove: input.onAutoApprove });
}

export async function moderatePathAccessBatch(input: {
  client: ModeratorClient;
  requests: readonly PathRequest[];
  selectors: readonly ModelSelector[];
  generate?: GenerateFn;
  goalsRoot?: string;
  config?: ModeratorConfig;
  onAutoApprove?: (permissionIDs: readonly string[]) => void;
}): Promise<void> {
  const config = input.config ?? DEFAULT_MODERATOR_CONFIG;
  pruneDecided(config.pathAccess.dedupTtlMs);
  const accepted: Array<{ id: string; patterns: readonly string[] }> = [];
  let sessionID = "";
  for (const request of input.requests) {
    const sid = request.sessionID;
    const id = request.id;
    const patterns = request.patterns ?? [];
    if (typeof sid !== "string" || typeof id !== "string" || patterns.length === 0) continue;
    if (sessionID === "") sessionID = sid;
    if (sid !== sessionID) continue;
    const key = `${sid}:${id}`;
    if (pathInFlight.has(key) || pathDecided.has(key)) continue;
    pathInFlight.add(key);
    accepted.push({ id, patterns });
  }
  if (accepted.length === 0) return;
  try {
    await runPathBatch({ ...input, config }, sessionID, accepted);
  } finally {
    for (const entry of accepted) {
      const key = `${sessionID}:${entry.id}`;
      pathInFlight.delete(key);
      pathDecided.set(key, Date.now());
    }
  }
}

async function runPathBatch(
  input: {
    client: ModeratorClient;
    selectors: readonly ModelSelector[];
    generate?: GenerateFn;
    goalsRoot?: string;
    config?: ModeratorConfig;
    onAutoApprove?: (permissionIDs: readonly string[]) => void;
  },
  sessionID: string,
  accepted: Array<{ id: string; patterns: readonly string[] }>,
): Promise<void> {
  const config = input.config ?? DEFAULT_MODERATOR_CONFIG;
  const { client, selectors } = input;
  const reply = client.postSessionIdPermissionsPermissionId;
  const cache = await loadPathCache(sessionID);
  const cached: Array<{ id: string; patterns: readonly string[] }> = [];
  const pending: Array<{ id: string; patterns: readonly string[] }> = [];
  for (const entry of accepted) {
    if (reply !== undefined && entry.patterns.every((pattern) => cachedMatch(cache, pattern))) cached.push(entry);
    else pending.push(entry);
  }
  let decision: PathDecision = "UNDETERMINED";
  let selector = "";
  let reason = "moderator could not classify path access as safe";
  let extendMinutes: number | undefined;
  const union = pending.flatMap((entry) => entry.patterns);
  const { messages: list, todos, goals, identity, scope } = await loadSessionTurn(client, sessionID, input.goalsRoot ?? DEFAULT_GOALS_ROOT, config.limits.goalBytes);
  if (pending.length === 0) {
    decision = "SAFE";
    reason = "cached approval";
  } else {
    try {
      const assistant = newestModeratedAssistant(list);
      const selected = selectWindow(assistant, list, config);
      const caseState = buildCaseState({
        todos,
        goals,
        previousResponse: selected.response,
        userMessages: selected.prompts,
        toolActivity: selected.toolActivity,
        agentMode: assistant !== undefined && isAnswer(assistant) ? "answer" : "build",
        extras: caseExtras(selected, assistant, scope),
      }, config.limits.contextTokens);
      const safeDirectories = await readSafeDirectories();
      const outcome = await classifyPathAccess(selectors, { caseState, patterns: union, sessionID, safeDirectories }, input.generate ?? generateWithLLM, undefined, config);
      selector = outcome.selector;
      extendMinutes = outcome.extendMinutes;
      if (outcome.decision === "SAFE" && !union.some(isBroadAccess)) {
        decision = "SAFE";
        reason = outcome.reason ?? "safe";
      } else {
        reason = outcome.error ?? outcome.reason ?? reason;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (decision === "SAFE" && reply === undefined) {
    decision = "UNDETERMINED";
    reason = "moderator client cannot reply to permission requests";
  }
  const approved: string[] = [];
  if (decision === "SAFE" && reply !== undefined) {
    const approving = [...cached, ...pending];
    input.onAutoApprove?.(approving.map((entry) => entry.id));
    for (const entry of approving) {
      try {
        await reply.call(client, { path: { id: sessionID, permissionID: entry.id }, body: { response: "once" } });
        approved.push(entry.id);
      } catch (error) {
        decision = "UNDETERMINED";
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    if (pending.length > 0 && decision === "SAFE") {
      recordApproval(cache, union, extendMinutes, Date.now(), config.pathAccess.cacheFloorMs);
      await savePathCache(sessionID, cache);
    }
  }
  const total = accepted.length;
  const line = decision === "SAFE"
    ? `✅ Automated Moderation: path access classified safe; approved ${total} request(s) (${cached.length} cached).`
    : "⚠️ Automated Moderation: moderator could not classify path access as safe; awaiting user decision.";
  const body = moderatorPromptBody(identity, {
    noReply: true,
    parts: [moderatorTextPart(rulingText(line, selector), "path-access")],
  });
  await client.session.prompt({ path: { id: sessionID }, body });
  await client.tui.showToast({
    body: decision === "SAFE"
      ? { title: "Moderator: path access", message: `Path access safe; approved ${total} request(s).`, variant: "success", duration: 4000 }
      : { title: "Moderator: path access", message: "Could not classify path access as safe; awaiting user.", variant: "warning", duration: 8000 },
  });
  await appendDecision(sessionDirectory(sessionID), {
    timestamp: new Date().toISOString(),
    schemaVersion: 1,
    sessionID,
    assistantID: null,
    event: "PATH_ACCESS",
    decision: decision === "SAFE" ? "path-access-safe" : "path-access-undetermined",
    reason,
    previousPhase: "IDLE",
    nextPhase: "IDLE",
    ignored: false,
    verdict: null,
    capture: { selector, patterns: union, permissionIDs: accepted.map((entry) => entry.id), cachedIDs: cached.map((entry) => entry.id), approvedIDs: approved, extendMinutes: extendMinutes ?? null },
    error: decision === "SAFE" ? null : reason,
    effects: [],
    effectResults: [],
    previousState: null,
    stateSnapshot: null,
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("moderator path classifier timed out")), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
