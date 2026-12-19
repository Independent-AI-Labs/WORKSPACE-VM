import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALIGNMENT_INPUT_SCHEMA,
  ALIGNMENT_TOOL,
  MAX_ALIGNMENT_STEPS,
  buildAlignmentPrompt,
  parseAlignmentToolInput,
  runAlignment,
  type AlignmentInput,
} from "../src/alignment.ts";
import { executeAlignmentTool } from "../src/alignment-tools.ts";
import type { GenerateToolsFn } from "../src/generate.ts";
import { DEFAULT_MODERATOR_CONFIG } from "../src/moderator-config.ts";

const baseInput: AlignmentInput = {
  parentSessionID: "ses_align",
  directory: tmpdir(),
  trigger: "stall",
  todos: [{ status: "pending", content: "Finish the parser" }],
  goals: [{ source: "/GOALS.md", content: "Deliver the parser." }],
  previousResponse: "I stopped here.",
  userMessages: ["finish the parser"],
  toolActivity: [],
  agentMode: "build",
};

test("alignment parser accepts trigger actions and rejects mismatches", () => {
  assert.deepEqual(parseAlignmentToolInput({ action: "prompt_agent", feedback: "Run the tests." }, "stall"), {
    action: "prompt_agent",
    feedback: "Run the tests.",
  });
  assert.deepEqual(parseAlignmentToolInput({ action: "block", feedback: "Keep the active task." }, "todowrite"), {
    action: "block",
    feedback: "Keep the active task.",
  });
  assert.equal(parseAlignmentToolInput({ action: "allow", feedback: "ok" }, "stall"), undefined);
  assert.equal(parseAlignmentToolInput({ action: "block", feedback: "   " }, "todowrite"), undefined);
  assert.equal(parseAlignmentToolInput({ action: "block", feedback: "x", extra: true }, "todowrite"), undefined);
});

test("alignment feedback schema requires terse imperative feedback", () => {
  assert.match(ALIGNMENT_INPUT_SCHEMA.properties.feedback.description, /at most 2 short sentences and 32 words/);
});

test("alignment prompt includes the proposed todo update", () => {
  const prompt = buildAlignmentPrompt({
    ...baseInput,
    trigger: "todowrite",
    proposedTodos: [{ status: "completed", content: "Finish the parser" }],
  });
  assert.match(prompt, /Task Alignment trigger: todowrite/);
  assert.match(prompt, /Current todos:\n- \[pending\] Finish the parser/);
  assert.match(prompt, /Proposed todo update \(judge this\):\n- \[completed\] Finish the parser/);
});

test("alignment loop executes read tools before the final tool call", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-alignment-"));
  try {
    await writeFile(join(root, "notes.txt"), "parser evidence\n", "utf8");
    const calls: Parameters<GenerateToolsFn>[0][] = [];
    const generateTools: GenerateToolsFn = async (call) => {
      calls.push(call);
      if (calls.length === 1) {
        return {
          text: "",
          toolCalls: [{ id: "call_1", name: "read", input: { path: "notes.txt" } }],
        };
      }
      return {
        text: "",
        toolCalls: [{
          id: "call_2",
          name: ALIGNMENT_TOOL,
          input: { action: "prompt_agent", feedback: "Use notes.txt evidence and finish the parser." },
        }],
      };
    };
    const outcome = await runAlignment([{ providerID: "p", modelID: "m" }], { ...baseInput, directory: root }, generateTools);
    assert.equal(outcome.action, "prompt_agent");
    assert.equal(outcome.feedback, "Use notes.txt evidence and finish the parser.");
    assert.equal(outcome.selector, "p/m");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.messages.length, 1);
    assert.equal(calls[1]?.messages.length, 3);
    const toolMessage = calls[1]?.messages[2];
    assert.equal(toolMessage?.role, "tool");
    assert.equal(toolMessage?.role === "tool" ? toolMessage.result.includes("1: parser evidence") : false, true);
    assert.equal(calls[0]?.tools.some((tool) => tool.name === "websearch"), true);
    assert.equal(calls[0]?.tools.some((tool) => tool.name === "webfetch"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("alignment allows more than eight tool steps before the final call", async () => {
  assert.equal(MAX_ALIGNMENT_STEPS, 256);
  let calls = 0;
  const generateTools: GenerateToolsFn = async () => {
    calls += 1;
    if (calls <= 9) {
      return {
        text: "",
        toolCalls: [{ id: `step_${calls}`, name: "glob", input: { pattern: "*.md" } }],
      };
    }
    return {
      text: "",
      toolCalls: [{
        id: "final",
        name: ALIGNMENT_TOOL,
        input: { action: "prompt_agent", feedback: "Continue after the inspection." },
      }],
    };
  };
  const outcome = await runAlignment([{ providerID: "p", modelID: "m" }], baseInput, generateTools);
  assert.equal(outcome.action, "prompt_agent");
  assert.equal(calls, 10);
});

test("alignment filesystem tools stay inside the session directory", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-alignment-root-"));
  const root = join(base, "work");
  const outside = join(base, "secret.txt");
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "one.ts"), "const answer = 42;\n", "utf8");
    await writeFile(join(root, "src", "two.md"), "docs\n", "utf8");
    await writeFile(outside, "outside\n", "utf8");
    await symlink(outside, join(root, "link.txt"));
    const globbed = await executeAlignmentTool("glob", { pattern: "**/*.ts" }, { root });
    assert.equal(globbed, "src/one.ts");
    const grepped = await executeAlignmentTool("grep", { pattern: "answer" }, { root });
    assert.match(grepped, /src\/one\.ts:1: const answer = 42;/);
    await assert.rejects(executeAlignmentTool("read", { path: "../secret.txt" }, { root }), /escapes/);
    await assert.rejects(executeAlignmentTool("read", { path: "link.txt" }, { root }), /escapes/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("alignment internet tools fetch text and parse search responses", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-alignment-web-"));
  try {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://mcp.exa.ai/")) {
        return new Response(`data: {"result":{"content":[{"type":"text","text":"Search result text"}]}}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("<html><script>ignore()</script><body>Hello <b>World</b></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
    const fetched = await executeAlignmentTool("webfetch", { url: "https://example.test/page" }, { root, fetchImpl });
    assert.equal(fetched.includes("Hello World"), true);
    assert.equal(fetched.includes("ignore"), false);
    const searched = await executeAlignmentTool("websearch", { query: "task alignment" }, { root, fetchImpl });
    assert.equal(searched, "Search result text");
    await assert.rejects(executeAlignmentTool("webfetch", { url: "file:///etc/passwd" }, { root, fetchImpl }), /only supports/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("alignment moves to the next selector after a format failure", async () => {
  const calls: string[] = [];
  const generateTools: GenerateToolsFn = async (call) => {
    calls.push(`${call.providerID}/${call.modelID}`);
    if (call.modelID === "one") return { text: "no tool", toolCalls: [] };
    return {
      text: "",
      toolCalls: [{ id: "c1", name: ALIGNMENT_TOOL, input: { action: "show_user", feedback: "Ask the operator." } }],
    };
  };
  const outcome = await runAlignment([
    { providerID: "p", modelID: "one", attempts: 3, retryDelayMs: 0 },
    { providerID: "p", modelID: "two" },
  ], baseInput, generateTools);
  assert.equal(outcome.action, "show_user");
  assert.equal(outcome.selector, "p/two");
  assert.deepEqual(calls, ["p/one", "p/two"]);
});

test("alignment retries the same selector after transport failure", async () => {
  let calls = 0;
  const generateTools: GenerateToolsFn = async () => {
    calls += 1;
    if (calls === 1) throw new Error("RequestExecutor.execute: HTTP transport failed");
    return {
      text: "",
      toolCalls: [{ id: "c1", name: ALIGNMENT_TOOL, input: { action: "prompt_agent", feedback: "Continue." } }],
    };
  };
  const outcome = await runAlignment([{ providerID: "p", modelID: "one", attempts: 2, retryDelayMs: 0 }], baseInput, generateTools);
  assert.equal(outcome.action, "prompt_agent");
  assert.equal(calls, 2);
  assert.equal(outcome.attempts, 2);
});

test("alignment prompt adds older user requests as the limit grows", () => {
  const older = `older request ${"x".repeat(80)}`;
  const input: AlignmentInput = {
    ...baseInput,
    userMessages: [older, "latest request"],
  };
  const small = buildAlignmentPrompt(input, DEFAULT_MODERATOR_CONFIG, 100);
  const large = buildAlignmentPrompt(input, DEFAULT_MODERATOR_CONFIG, 200);
  assert.equal(small.includes(`- ${older}`), false);
  assert.match(small, /- latest request/);
  assert.match(large, new RegExp(`- ${older}\\n- latest request`));
});

test("alignment doubles the context limit and retries after overflow", async () => {
  const config = {
    ...DEFAULT_MODERATOR_CONFIG,
    limits: { ...DEFAULT_MODERATOR_CONFIG.limits, contextTokens: 800 },
    retries: { ...DEFAULT_MODERATOR_CONFIG.retries, contextLimitAttempts: 2 },
  };
  const prompts: string[] = [];
  const generateTools: GenerateToolsFn = async (call) => {
    const first = call.messages[0];
    prompts.push(first?.role === "user" ? first.text : "");
    return {
      text: "",
      toolCalls: [{ id: "c1", name: ALIGNMENT_TOOL, input: { action: "prompt_agent", feedback: "Continue." } }],
    };
  };
  const outcome = await runAlignment(
    [{ providerID: "p", modelID: "one" }],
    { ...baseInput, previousResponse: "x".repeat(1600) },
    generateTools,
    undefined,
    undefined,
    config,
  );
  assert.equal(outcome.action, "prompt_agent", JSON.stringify(outcome));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /User request\(s\):/);
});

test("alignment fails closed after the final context rung overflows", async () => {
  const config = {
    ...DEFAULT_MODERATOR_CONFIG,
    limits: { ...DEFAULT_MODERATOR_CONFIG.limits, contextTokens: 1 },
    retries: { ...DEFAULT_MODERATOR_CONFIG.retries, contextLimitAttempts: 2 },
  };
  let calls = 0;
  const generateTools: GenerateToolsFn = async () => {
    calls += 1;
    return { text: "", toolCalls: [] };
  };
  const outcome = await runAlignment([{ providerID: "p", modelID: "one" }], baseInput, generateTools, undefined, undefined, config);
  assert.equal(outcome.action, undefined);
  assert.match(outcome.error ?? "", /moderator context is/);
  assert.equal(outcome.attempts, 0);
  assert.equal(calls, 0);
});
