import { createHash } from "node:crypto";
import { assertFitsModeratorContext, buildCaseState, isContextLimitError } from "./context.ts";
import type { GoalFact } from "./goals.ts";
import type { ClassifierOutcome, ReasonCode, TodoFact, Verdict, VerdictDecision } from "./types.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { CLASSIFIER_SYSTEM_PROMPT } from "./prompt.ts";
import { generateWithLLM, type GenerateFn } from "./generate.ts";
import { DECISIONS, REASONS, VALID, VERDICT_INPUT_SCHEMA, VERDICT_TOOL } from "./verdict.ts";

const SYSTEM_SHA256 = createHash("sha256").update(CLASSIFIER_SYSTEM_PROMPT).digest("hex");

export interface ContextRetryStatus {
  attempt: number;
  limit: number;
}

export interface ClassifyInput {
  parentSessionID: string;
  todos: readonly TodoFact[];
  goals?: readonly GoalFact[];
  previousResponse: string;
  userMessages: readonly string[];
  toolActivity: readonly string[];
  agentMode: "build" | "answer";
}

export async function classify(
  selectors: readonly ModelSelector[],
  input: ClassifyInput,
  generate: GenerateFn = generateWithLLM,
  signal?: AbortSignal,
  onStatus?: (status: ContextRetryStatus) => void,
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
): Promise<ClassifierOutcome> {
  const startedAt = Date.now();
  const cycles = config.retries.classifierTimeoutCycles;
  const failures: string[] = [];
  let lastError = "moderator classifier did not run";
  let attempts = 0;
  let lastSelector = selectors[0];
  let lastPrompt: string | null = null;
  let limit = config.limits.contextTokens;
  const maxRungs = config.retries.contextLimitAttempts;
  for (let rung = 1; rung <= maxRungs; rung += 1) {
    let contextExceeded = false;
    for (let cycle = 0; cycle < cycles && !contextExceeded; cycle += 1) {
      let timedOut = false;
      for (let index = 0; index < selectors.length && !contextExceeded; index += 1) {
        const selector = selectors[index];
        lastSelector = selector;
        const name = `${selector.providerID}/${selector.modelID}`;
        const attemptLimit = selector.attempts ?? config.modelDefaults.attempts;
        const retryDelayMs = selector.retryDelayMs ?? config.modelDefaults.retryDelayMs;
        for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
          attempts += 1;
          if (signal?.aborted) return captureOutcome(selector, attempts, startedAt, "moderator classification was cancelled", lastPrompt, failures);
          try {
            const prompt = buildCaseState(input, limit);
            lastPrompt = prompt;
            assertFitsModeratorContext(`${CLASSIFIER_SYSTEM_PROMPT}\n${prompt}`, limit);
            const response = await withTimeout(generate({
              providerID: selector.providerID,
              modelID: selector.modelID,
              system: CLASSIFIER_SYSTEM_PROMPT,
              prompt,
              toolName: VERDICT_TOOL,
              inputSchema: VERDICT_INPUT_SCHEMA,
              sessionID: input.parentSessionID,
              reasoningEffort: config.reasoningEffort,
              signal,
            }), config.timeouts.classifierMs);
            const parsed = parseToolInput(response.toolInput);
            if (parsed === undefined) {
              lastError = `moderator selector did not return a valid verdict: ${name} input=${JSON.stringify(response.toolInput ?? null)} text=${response.text ?? ""}`;
              failures.push(lastError);
              break;
            }
            return { verdict: parsed.verdict, capture: { selector: name, sessionID: null, attempts, durationMs: Date.now() - startedAt, input: parsed.input, prompt, systemSha256: SYSTEM_SHA256, failures } };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            failures.push(`${name}: ${lastError}`);
            if (isContextLimitError(lastError)) {
              contextExceeded = true;
              break;
            }
            if (lastError === "moderator classifier timed out") {
              timedOut = true;
              break;
            }
            if (attempt + 1 < attemptLimit) await sleep(retryDelayMs);
          }
        }
      }
      if (!timedOut) break;
    }
    if (!contextExceeded || rung === maxRungs) break;
    limit *= 2;
    onStatus?.({ attempt: rung + 1, limit });
  }
  return captureOutcome(lastSelector, attempts, startedAt, lastError, lastPrompt, failures);
}

export function parseToolInput(input: Record<string, unknown> | undefined): { verdict: Verdict; input: Record<string, unknown> } | undefined {
  if (input === undefined) return undefined;
  const keys = Object.keys(input).sort();
  if (keys.length !== 2 || keys[0] !== "decision" || keys[1] !== "reason") return undefined;
  const decision = input.decision;
  const reasonCode = input.reason;
  if (typeof decision !== "string" || typeof reasonCode !== "string") return undefined;
  if (!isDecision(decision) || !isReason(reasonCode)) return undefined;
  if (!VALID[decision].includes(reasonCode)) return undefined;
  return { verdict: { decision, reasonCode, reason: `Classifier decision ${decision} (${reasonCode}).` }, input };
}

function captureOutcome(selector: ModelSelector | undefined, attempts: number, startedAt: number, error: string, prompt: string | null, failures: string[]): ClassifierOutcome {
  return {
    capture: {
      selector: selector === undefined ? "" : `${selector.providerID}/${selector.modelID}`,
      sessionID: null,
      attempts,
      durationMs: Date.now() - startedAt,
      input: null,
      prompt,
      systemSha256: prompt === null ? null : SYSTEM_SHA256,
      failures,
    },
    error,
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDecision(value: string): value is VerdictDecision {
  return (DECISIONS as readonly string[]).includes(value);
}

function isReason(value: string): value is ReasonCode {
  return (REASONS as readonly string[]).includes(value);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("moderator classifier timed out")), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
