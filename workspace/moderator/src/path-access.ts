import { appendDecision, sessionDirectory } from "./audit.ts";
import type { ModeratorClient } from "./adapter.ts";
import { requireData } from "./client-read.ts";
import { assertFitsModeratorContext, buildCaseState, isAnswer, newestModeratedAssistant, selectWindow } from "./context.ts";
import { generateWithLLM, type GenerateFn } from "./generate.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_ATTEMPTS, DEFAULT_RETRY_DELAY_MS } from "./model-select.ts";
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

export function parsePathVerdict(input: Record<string, unknown> | undefined): { decision: PathDecision; reason: string } | undefined {
  if (input === undefined) return undefined;
  const keys = Object.keys(input).sort();
  if (keys.length !== 2 || keys[0] !== "decision" || keys[1] !== "reason") return undefined;
  const decision = input.decision;
  const reason = input.reason;
  if (typeof decision !== "string" || typeof reason !== "string") return undefined;
  if (!(PATH_DECISIONS as readonly string[]).includes(decision)) return undefined;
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
        return { decision: parsed.decision, reason: parsed.reason, selector: name, failures };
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
  const sessionID = input.request.sessionID;
  const requestID = input.request.id;
  const patterns = input.request.patterns ?? [];
  if (typeof sessionID !== "string" || typeof requestID !== "string" || patterns.length === 0) return;
  const key = `${sessionID}:${requestID}`;
  pruneDecided();
  if (pathInFlight.has(key) || pathDecided.has(key)) return;
  pathInFlight.add(key);
  try {
    await runPathModeration(input, sessionID, requestID, patterns);
  } finally {
    pathInFlight.delete(key);
    pathDecided.set(key, Date.now());
  }
}

async function runPathModeration(
  input: {
    client: ModeratorClient;
    request: PathRequest;
    selectors: readonly ModelSelector[];
    generate?: GenerateFn;
  },
  sessionID: string,
  requestID: string,
  patterns: readonly string[],
): Promise<void> {
  const { client, selectors } = input;
  let decision: PathDecision = "UNDETERMINED";
  let selector = "";
  let reason = "moderator could not classify path access as safe";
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
    const outcome = await classifyPathAccess(selectors, { caseState, patterns, sessionID, safeDirectories }, input.generate ?? generateWithLLM);
    selector = outcome.selector;
    if (outcome.decision === "SAFE" && !patterns.some(isBroadAccess)) {
      decision = "SAFE";
      reason = outcome.reason ?? "safe";
    } else {
      reason = outcome.error ?? outcome.reason ?? reason;
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const reply = client.postSessionIdPermissionsPermissionId;
  if (decision === "SAFE" && reply === undefined) {
    decision = "UNDETERMINED";
    reason = "moderator client cannot reply to permission requests";
  }
  if (decision === "SAFE" && reply !== undefined) {
    try {
      await reply.call(client, { path: { id: sessionID, permissionID: requestID }, body: { response: "once" } });
    } catch (error) {
      decision = "UNDETERMINED";
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  const line = decision === "SAFE"
    ? "✅ Automated Moderation: path access classified safe; approved."
    : "⚠️ Automated Moderation: moderator could not classify path access as safe; awaiting user decision.";
  await client.session.prompt({ path: { id: sessionID }, body: { noReply: true, parts: [{ type: "text", text: rulingText(line, selector) }] } });
  await client.tui.showToast({
    body: decision === "SAFE"
      ? { title: "Moderator: path access", message: "Path access classified safe; approved.", variant: "success", duration: 4000 }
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
    capture: { selector, patterns, permissionID: requestID },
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
