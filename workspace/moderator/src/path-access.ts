import { appendDecision, sessionDirectory } from "./audit.ts";
import type { ModeratorClient } from "./adapter.ts";
import { requireData } from "./client-read.ts";
import { assertFitsModeratorContext, buildCaseState, isAnswer, newestModeratedAssistant, selectWindow } from "./context.ts";
import { generateWithLLM, type GenerateFn } from "./generate.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_ATTEMPTS, DEFAULT_RETRY_DELAY_MS } from "./model-select.ts";
import { cachedMatch, loadPathCache, recordApproval, savePathCache } from "./path-cache.ts";
import { rulingText } from "./prompt.ts";
import { readSafeDirectories } from "./safe-directories.ts";

export const PATH_TOOL = "moderator_path";
export const PATH_DECISIONS = ["SAFE", "UNDETERMINED"] as const;
export type PathDecision = (typeof PATH_DECISIONS)[number];

export const PATH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: PATH_DECISIONS },
    reason: { type: "string" },
    extend_minutes: { type: "integer", minimum: 0 },
  },
  required: ["decision", "reason"],
  additionalProperties: false,
} as const;

export const PATH_ACCESS_SYSTEM_PROMPT = `You are the path-access moderator.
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

const PATH_TIMEOUT_MS = 30000;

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
): Promise<PathOutcome> {
  const failures: string[] = [];
  let lastError = "moderator path classifier did not run";
  let lastSelector = "";
  const system = pathSystemPrompt(input.safeDirectories ?? []);
  const prompt = `${input.caseState}\n\nRequested path access:\n${input.patterns.map((pattern) => `- ${pattern}`).join("\n")}`;
  for (const selector of selectors) {
    const name = `${selector.providerID}/${selector.modelID}`;
    lastSelector = name;
    const limit = selector.attempts ?? DEFAULT_ATTEMPTS;
    const retryDelayMs = selector.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      if (signal?.aborted) return { selector: name, error: "moderator path classification was cancelled", failures };
      try {
        assertFitsModeratorContext(`${system}\n${prompt}`);
        const response = await withTimeout(generate({
          providerID: selector.providerID,
          modelID: selector.modelID,
          system,
          prompt,
          toolName: PATH_TOOL,
          inputSchema: PATH_INPUT_SCHEMA,
          sessionID: input.sessionID,
          signal,
        }), PATH_TIMEOUT_MS);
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
const PATH_DEDUP_TTL_MS = 600000;

function pruneDecided(): void {
  const cutoff = Date.now() - PATH_DEDUP_TTL_MS;
  for (const [key, at] of pathDecided) {
    if (at < cutoff) pathDecided.delete(key);
  }
}

export async function moderatePathAccess(input: {
  client: ModeratorClient;
  request: PathRequest;
  selectors: readonly ModelSelector[];
  generate?: GenerateFn;
}): Promise<void> {
  await moderatePathAccessBatch({ client: input.client, requests: [input.request], selectors: input.selectors, generate: input.generate });
}

export async function moderatePathAccessBatch(input: {
  client: ModeratorClient;
  requests: readonly PathRequest[];
  selectors: readonly ModelSelector[];
  generate?: GenerateFn;
}): Promise<void> {
  pruneDecided();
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
    await runPathBatch(input, sessionID, accepted);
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
  },
  sessionID: string,
  accepted: Array<{ id: string; patterns: readonly string[] }>,
): Promise<void> {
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
  if (pending.length === 0) {
    decision = "SAFE";
    reason = "cached approval";
  } else {
    try {
      const [messages, todoResult] = await Promise.all([
        client.session.messages({ path: { id: sessionID } }),
        client.session.todo({ path: { id: sessionID } }),
      ]);
      const todos = requireData(todoResult, "moderator session.todo");
      const list = requireData(messages, "moderator session.messages");
      const assistant = newestModeratedAssistant(list);
      const selected = selectWindow(assistant, list);
      const caseState = buildCaseState({
        todos,
        previousResponse: selected.response,
        userMessages: selected.prompts,
        toolActivity: selected.toolActivity,
        agentMode: assistant !== undefined && isAnswer(assistant) ? "answer" : "build",
      });
      const safeDirectories = await readSafeDirectories();
      const outcome = await classifyPathAccess(selectors, { caseState, patterns: union, sessionID, safeDirectories }, input.generate ?? generateWithLLM);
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
    for (const entry of [...cached, ...pending]) {
      try {
        await reply.call(client, { path: { id: sessionID, permissionID: entry.id }, body: { response: "once" } });
        approved.push(entry.id);
      } catch (error) {
        decision = "UNDETERMINED";
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    if (pending.length > 0 && decision === "SAFE") {
      recordApproval(cache, union, extendMinutes);
      await savePathCache(sessionID, cache);
    }
  }
  const total = accepted.length;
  const line = decision === "SAFE"
    ? `✅ Automated Moderation: path access classified safe; approved ${total} request(s) (${cached.length} cached).`
    : "⚠️ Automated Moderation: moderator could not classify path access as safe; awaiting user decision.";
  await client.session.prompt({ path: { id: sessionID }, body: { noReply: true, parts: [{ type: "text", text: rulingText(line, selector) }] } });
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
