import test from "node:test";
import assert from "node:assert/strict";
import { classify, parseToolInput, type ContextRetryStatus } from "../src/classifier.ts";
import { buildCaseState, isContextLimitError } from "../src/context.ts";
import { CLASSIFIER_SYSTEM_PROMPT } from "../src/prompt.ts";
import type { GenerateFn } from "../src/generate.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "../src/moderator-config.ts";

function configWithContext(contextTokens: number): ModeratorConfig {
  return { ...DEFAULT_MODERATOR_CONFIG, limits: { ...DEFAULT_MODERATOR_CONFIG.limits, contextTokens } };
}

const input = {
  parentSessionID: "parent",
  todos: [],
  previousResponse: "work remains",
  userMessages: ["work"],
  toolActivity: [],
  agentMode: "build" as const,
};

test("parser accepts a valid tool pair", () => {
  const result = parseToolInput({ decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" });
  assert.equal(result?.verdict.decision, "AGENT_COMPLETE");
});

test("parser rejects extra arguments", () => {
  assert.equal(parseToolInput({ decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE", extra: true }), undefined);
});

test("parser rejects a mismatched pair", () => {
  assert.equal(parseToolInput({ decision: "AGENT_COMPLETE", reason: "NO_PROGRESS" }), undefined);
});

test("classifier moves to the next selector and writes no session", async () => {
  const calls: string[] = [];
  const generate: GenerateFn = async (call) => {
    calls.push(`${call.providerID}/${call.modelID}`);
    if (calls.length === 1) return { text: "not a tool" };
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const result = await classify([
    { providerID: "p", modelID: "one" },
    { providerID: "p", modelID: "two" },
  ], input, generate);
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.equal(result.capture.attempts, 2);
  assert.equal(result.capture.sessionID, null);
  assert.deepEqual(calls, ["p/one", "p/two"]);
});

test("capture records the judged prompt and the system prompt hash", async () => {
  const generate: GenerateFn = async () => ({ toolInput: { decision: "AGENT_STOPPED", reason: "USER_STOP" } });
  const result = await classify([{ providerID: "p", modelID: "one" }], input, generate);
  assert.equal(result.verdict?.decision, "AGENT_STOPPED");
  assert.match(result.capture.prompt ?? "", /^The agent's latest response \(judge this\):\nwork remains$/m);
  assert.match(result.capture.prompt ?? "", /User request\(s\):\n- work/m);
  assert.match(result.capture.systemSha256 ?? "", /^[0-9a-f]{64}$/);
});

test("timeout cycles through the selector list", async () => {
  const calls: string[] = [];
  const generate: GenerateFn = async (call) => {
    calls.push(`${call.modelID}`);
    if (calls.length < 4) throw new Error("moderator classifier timed out");
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const config: ModeratorConfig = {
    ...DEFAULT_MODERATOR_CONFIG,
    retries: { ...DEFAULT_MODERATOR_CONFIG.retries, classifierTimeoutCycles: 2 },
  };
  const result = await classify([
    { providerID: "p", modelID: "one" },
    { providerID: "p", modelID: "two" },
  ], input, generate, undefined, undefined, config);
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.deepEqual(calls, ["one", "two", "one", "two"]);
});

test("format failure does not start another cycle", async () => {
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { text: "no verdict" };
  };
  const result = await classify([{ providerID: "p", modelID: "one" }], input, generate);
  assert.equal(result.verdict, undefined);
  assert.equal(calls, 1);
});

test("classifier fails closed after every selector", async () => {
  const generate: GenerateFn = async () => ({ text: "no verdict" });
  const result = await classify([{ providerID: "p", modelID: "one" }, { providerID: "p", modelID: "two" }], input, generate);
  assert.equal(result.verdict, undefined);
  assert.equal(result.capture.selector, "p/two");
  assert.equal(result.capture.sessionID, null);
  assert.ok(result.error);
});

test("transport failure retries the same selector", async () => {
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    if (calls === 1) throw new Error("RequestExecutor.execute: HTTP transport failed");
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const result = await classify([{ providerID: "p", modelID: "one", attempts: 2, retryDelayMs: 0 }], input, generate);
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.equal(calls, 2);
  assert.equal(result.capture.attempts, 2);
  assert.deepEqual(result.capture.failures, ["p/one: RequestExecutor.execute: HTTP transport failed"]);
});

test("exhausted attempts move to the next selector", async () => {
  const calls: string[] = [];
  const generate: GenerateFn = async (call) => {
    calls.push(call.modelID);
    if (call.modelID === "one") throw new Error("RequestExecutor.execute: HTTP transport failed");
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const result = await classify([
    { providerID: "p", modelID: "one", attempts: 3, retryDelayMs: 0 },
    { providerID: "p", modelID: "two", attempts: 3, retryDelayMs: 0 },
  ], input, generate);
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.deepEqual(calls, ["one", "one", "one", "two"]);
  assert.equal(result.capture.failures?.length, 3);
});

test("format failure is not retried", async () => {
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { text: "no verdict" };
  };
  await classify([{ providerID: "p", modelID: "one", attempts: 3, retryDelayMs: 0 }], input, generate);
  assert.equal(calls, 1);
});

test("absent attempts uses three calls", async () => {
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    throw new Error("RequestExecutor.execute: HTTP transport failed");
  };
  const result = await classify([{ providerID: "p", modelID: "one", retryDelayMs: 0 }], input, generate);
  assert.equal(calls, 3);
  assert.equal(result.capture.attempts, 3);
});

function caseTokens(): number {
  const text = buildCaseState(input, 1_000_000);
  return Math.ceil((CLASSIFIER_SYSTEM_PROMPT.length + 1 + text.length) / 4);
}

test("context limit retries at doubled budget and succeeds", async () => {
  const base = caseTokens() - 1;
  const statuses: ContextRetryStatus[] = [];
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const result = await classify([{ providerID: "p", modelID: "one" }], input, generate, undefined, (status) => statuses.push(status), configWithContext(base));
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.equal(calls, 1);
  assert.equal(result.capture.attempts, 2);
  assert.deepEqual(statuses, [{ attempt: 2, limit: base * 2 }]);
  assert.equal(result.capture.failures?.length, 1);
});

test("context escalation reaches the third attempt", async () => {
  const base = Math.floor(caseTokens() / 2) - 1;
  const statuses: ContextRetryStatus[] = [];
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } };
  };
  const result = await classify([{ providerID: "p", modelID: "one" }], input, generate, undefined, (status) => statuses.push(status), configWithContext(base));
  assert.equal(result.verdict?.decision, "AGENT_CONTINUING");
  assert.equal(calls, 1);
  assert.equal(result.capture.attempts, 3);
  assert.deepEqual(statuses, [{ attempt: 2, limit: base * 2 }, { attempt: 3, limit: base * 4 }]);
});

test("context limit exhausts three attempts and fails closed", async () => {
  const statuses: ContextRetryStatus[] = [];
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } };
  };
  const result = await classify([{ providerID: "p", modelID: "one" }], input, generate, undefined, (status) => statuses.push(status), configWithContext(1));
  assert.equal(result.verdict, undefined);
  assert.equal(calls, 0);
  assert.equal(result.capture.attempts, 3);
  assert.deepEqual(statuses, [{ attempt: 2, limit: 2 }, { attempt: 3, limit: 4 }]);
  assert.equal(isContextLimitError(result.error ?? ""), true);
  assert.equal(result.capture.failures?.length, 3);
});

test("context limit fails fast without trying the next selector", async () => {
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } };
  };
  const result = await classify([
    { providerID: "p", modelID: "one" },
    { providerID: "p", modelID: "two" },
  ], input, generate, undefined, undefined, configWithContext(1));
  assert.equal(calls, 0);
  assert.equal(result.capture.selector, "p/one");
  assert.equal(result.capture.attempts, 3);
});

test("transport failure does not escalate the context budget", async () => {
  const statuses: ContextRetryStatus[] = [];
  const generate: GenerateFn = async () => {
    throw new Error("RequestExecutor.execute: HTTP transport failed");
  };
  const result = await classify([{ providerID: "p", modelID: "one", attempts: 2, retryDelayMs: 0 }], input, generate, undefined, (status) => statuses.push(status), configWithContext(1_000_000));
  assert.equal(result.verdict, undefined);
  assert.deepEqual(statuses, []);
});
