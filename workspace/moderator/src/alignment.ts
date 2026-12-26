import { assertFitsModeratorContext, buildCaseState, isContextLimitError, summarizeTodos } from "./context.ts";
import type { GoalFact } from "./goals.ts";
import { generateToolsWithLLM, type GenerateToolCall, type GenerateToolsFn, type GenerateToolDefinition, type GenerateToolsMessage } from "./generate.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { TASK_ALIGNMENT_SYSTEM_PROMPT, type AlignmentTrigger } from "./prompt.ts";
import { ALIGNMENT_TOOL_DEFINITIONS, executeAlignmentTool } from "./alignment-tools.ts";
import type { AgentMode, AlignmentAction, CaseExtras, TodoFact } from "./types.ts";

export const ALIGNMENT_TOOL = "task_alignment";
export const MAX_ALIGNMENT_STEPS = DEFAULT_MODERATOR_CONFIG.limits.alignmentSteps;

export interface AlignmentInput {
  parentSessionID: string;
  directory: string;
  trigger: AlignmentTrigger;
  todos: readonly TodoFact[];
  goals?: readonly GoalFact[];
  previousResponse: string;
  userMessages: readonly string[];
  toolActivity: readonly string[];
  agentMode: AgentMode;
  extras?: CaseExtras;
  proposedTodos?: readonly TodoFact[];
}

export interface AlignmentOutcome {
  action?: AlignmentAction;
  feedback?: string;
  selector: string;
  attempts: number;
  error?: string;
  failures: string[];
}

export const ALIGNMENT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["prompt_agent", "show_user", "allow", "block"] },
    feedback: { type: "string", description: "Terse imperative feedback, at most 2 short sentences and 32 words." },
  },
  required: ["action", "feedback"],
  additionalProperties: false,
} as const;

const ALIGNMENT_TOOLS: readonly GenerateToolDefinition[] = [
  ...ALIGNMENT_TOOL_DEFINITIONS,
  {
    name: ALIGNMENT_TOOL,
    description: "Return the final Task Alignment action and terse feedback with no prose.",
    inputSchema: ALIGNMENT_INPUT_SCHEMA,
  },
];

export function buildAlignmentPrompt(
  input: AlignmentInput,
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
  limit: number = config.limits.contextTokens,
): string {
  const caseState = buildCaseState({
    todos: input.todos,
    goals: input.goals,
    previousResponse: input.previousResponse,
    userMessages: input.userMessages,
    toolActivity: input.toolActivity,
    agentMode: input.agentMode,
    extras: input.extras,
  }, limit);
  const sections = [caseState, "", `Task Alignment trigger: ${input.trigger}.`];
  if (input.trigger === "stall") {
    sections.push("The no-progress limit was reached. Decide whether to guide the agent again or show guidance to the user.");
  } else {
    sections.push("Validate the proposed todo update before the todowrite tool runs.");
    sections.push("", "Current todos:", input.todos.length > 0 ? summarizeTodos(input.todos) : "(none)");
    const proposed = input.proposedTodos ?? [];
    sections.push("", "Proposed todo update (judge this):", proposed.length > 0 ? summarizeTodos(proposed) : "(empty list)");
  }
  return sections.join("\n");
}

export function parseAlignmentToolInput(
  input: unknown,
  trigger: AlignmentTrigger,
): { action: AlignmentAction; feedback: string } | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "action" || keys[1] !== "feedback") return undefined;
  const action = record.action;
  const feedback = record.feedback;
  if (typeof action !== "string" || typeof feedback !== "string") return undefined;
  if (feedback.trim().length === 0) return undefined;
  const valid = trigger === "stall"
    ? action === "prompt_agent" || action === "show_user"
    : action === "allow" || action === "block";
  if (!valid) return undefined;
  return { action: action as AlignmentAction, feedback };
}

export async function runAlignment(
  selectors: readonly ModelSelector[],
  input: AlignmentInput,
  generateTools: GenerateToolsFn = generateToolsWithLLM,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
): Promise<AlignmentOutcome> {
  const failures: string[] = [];
  let attempts = 0;
  let lastError = "moderator alignment did not run";
  let lastSelector = selectors[0];
  const maxRungs = Math.max(1, config.retries.contextLimitAttempts);
  for (let rung = 1; rung <= maxRungs; rung += 1) {
    const limit = config.limits.contextTokens * 2 ** (rung - 1);
    let prompt: string;
    try {
      prompt = buildAlignmentPrompt(input, config, limit);
      assertFitsModeratorContext(`${TASK_ALIGNMENT_SYSTEM_PROMPT}\n${prompt}`, limit);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      failures.push(`context limit ${limit}: ${lastError}`);
      if (isContextLimitError(lastError) && rung < maxRungs) continue;
      return failed(lastSelector, attempts, lastError, failures);
    }
    let contextExceeded = false;
    for (const selector of selectors) {
      lastSelector = selector;
      const name = `${selector.providerID}/${selector.modelID}`;
      const attemptLimit = selector.attempts ?? config.modelDefaults.attempts;
      const retryDelayMs = selector.retryDelayMs ?? config.modelDefaults.retryDelayMs;
      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        attempts += 1;
        if (signal?.aborted) return failed(selector, attempts, "moderator alignment was cancelled", failures);
        try {
          const loop = await runLoop(selector, prompt, input, generateTools, signal, fetchImpl, config);
          if (loop.result !== undefined) {
            return {
              action: loop.result.action,
              feedback: loop.result.feedback,
              selector: name,
              attempts,
              failures,
            };
          }
          lastError = loop.formatError ?? `moderator alignment selector did not return a valid result: ${name}`;
          failures.push(`${name}: ${lastError}`);
          break;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          failures.push(`${name}: ${lastError}`);
          if (isContextLimitError(lastError)) {
            contextExceeded = true;
            break;
          }
          if (lastError === "moderator alignment timed out") break;
          if (attempt + 1 < attemptLimit) await sleep(retryDelayMs);
        }
      }
      if (contextExceeded) break;
    }
    if (!contextExceeded) return failed(lastSelector, attempts, lastError, failures);
    if (rung === maxRungs) return failed(lastSelector, attempts, lastError, failures);
  }
  return failed(lastSelector, attempts, lastError, failures);
}

async function runLoop(
  selector: ModelSelector,
  prompt: string,
  input: AlignmentInput,
  generateTools: GenerateToolsFn,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch | undefined,
  config: ModeratorConfig,
): Promise<{ result?: { action: AlignmentAction; feedback: string }; formatError?: string }> {
  const messages: GenerateToolsMessage[] = [{ role: "user", text: prompt }];
  for (let step = 0; step < config.limits.alignmentSteps; step += 1) {
    if (signal?.aborted) throw new Error("moderator alignment was cancelled");
    const response = await withTimeout(generateTools({
      providerID: selector.providerID,
      modelID: selector.modelID,
      system: TASK_ALIGNMENT_SYSTEM_PROMPT,
      messages: [...messages],
      tools: ALIGNMENT_TOOLS,
      toolChoice: "auto",
      sessionID: input.parentSessionID,
      reasoningEffort: config.reasoningEffort,
      signal,
    }), config.timeouts.alignmentStepMs);
    const calls: GenerateToolCall[] = response.toolCalls.map((call, index) => ({
      id: call.id.length > 0 ? call.id : `alignment_${step}_${index}`,
      name: call.name,
      input: call.input,
    }));
    const finalCall = calls.find((call) => call.name === ALIGNMENT_TOOL);
    if (finalCall !== undefined) {
      const parsed = parseAlignmentToolInput(finalCall.input, input.trigger);
      if (parsed === undefined) {
        return { formatError: `moderator alignment returned an invalid task_alignment input: ${JSON.stringify(finalCall.input)}` };
      }
      return { result: parsed };
    }
    if (calls.length === 0) {
      return { formatError: `moderator alignment selector returned no tool call: text=${response.text}` };
    }
    messages.push({ role: "assistant", text: response.text, toolCalls: calls });
    for (const call of calls) {
      let result: string;
      let resultType: "text" | "error" = "text";
      try {
        result = await executeAlignmentTool(call.name, call.input, { root: input.directory, fetchImpl, config });
      } catch (error) {
        result = `Tool error: ${error instanceof Error ? error.message : String(error)}`;
        resultType = "error";
      }
      messages.push({ role: "tool", id: call.id, name: call.name, result, resultType });
    }
  }
  return { formatError: `moderator alignment exceeded ${config.limits.alignmentSteps} tool steps` };
}

function failed(selector: ModelSelector | undefined, attempts: number, error: string, failures: string[]): AlignmentOutcome {
  return {
    selector: selector === undefined ? "" : `${selector.providerID}/${selector.modelID}`,
    attempts,
    error,
    failures,
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("moderator alignment timed out")), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
