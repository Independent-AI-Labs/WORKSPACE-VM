import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ModeratorClient } from "../src/adapter.ts";
import type { GenerateFn } from "../src/generate.ts";
import { buildHooks } from "../src/server.ts";
import {
  classifyPathAccess,
  isBroadAccess,
  moderatePathAccess,
  parsePathVerdict,
  pathSystemPrompt,
  PATH_ACCESS_SYSTEM_PROMPT,
  PATH_INPUT_SCHEMA,
} from "../src/path-access.ts";
import { MODERATOR_BREVITY_RULES } from "../src/prompt.ts";
import { readSafeDirectories } from "../src/safe-directories.ts";
import { cachedMatch, cacheExpiry, loadPathCache, PATH_CACHE_FLOOR_MS, recordApproval } from "../src/path-cache.ts";
import { moderatePathAccessBatch } from "../src/path-access.ts";
import { PATH_BATCH_WINDOW_MS, queuePathAccess } from "../src/path-batch.ts";
import type { MessageFact } from "../src/types.ts";

const selectors = [{ providerID: "p", modelID: "one" }];

function history(): MessageFact[] {
  return [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "read the log" }] },
    { info: { id: "a1", role: "assistant", parentID: "u1", finish: "stop", time: { created: 2 } }, parts: [{ type: "text", text: "reading" }] },
  ];
}

interface Harness {
  client: ModeratorClient;
  replies: Array<{ permissionID: string; response: string }>;
  traces: string[];
  promptBodies: Record<string, unknown>[];
  toasts: string[];
}

function harness(): Harness {
  const replies: Array<{ permissionID: string; response: string }> = [];
  const traces: string[] = [];
  const promptBodies: Record<string, unknown>[] = [];
  const toasts: string[] = [];
  const messages = history();
  const client = {
    session: {
      async messages() { return { data: messages }; },
      async get() { return { data: { directory: "/", agent: "plan", model: { id: "m1", providerID: "p1", variant: "high" } } }; },
      async todo() { return { data: [] }; },
      async prompt(input: { body: Record<string, unknown> }) {
        promptBodies.push(input.body);
        const parts = input.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${traces.length}` } } };
      },
      async promptAsync() { return {}; },
      async revert() { return { data: {} }; },
      async unrevert() { return { data: {} }; },
    },
    async postSessionIdPermissionsPermissionId(input: { path: { permissionID: string }; body: { response: string } }) {
      replies.push({ permissionID: input.path.permissionID, response: input.body.response });
      return {};
    },
    tui: {
      async showToast(input: { body: Record<string, unknown> }) {
        toasts.push(String(input.body.message ?? ""));
        return {};
      },
    },
  } as ModeratorClient;
  return { client, replies, traces, promptBodies, toasts };
}

let runCounter = 0;

async function run(value: Harness, generate: GenerateFn, patterns: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  runCounter += 1;
  const id = `per_run_${runCounter}`;
  await moderatePathAccess({
    client: value.client,
    request: { id, sessionID: "s1", permission: "external_directory", patterns },
    selectors,
    generate,
  });
  return id;
}

test("path parser accepts only the two decisions", () => {
  assert.equal(parsePathVerdict({ decision: "SAFE", reason: "tmp" })?.decision, "SAFE");
  assert.equal(parsePathVerdict({ decision: "UNDETERMINED", reason: "broad" })?.decision, "UNDETERMINED");
  assert.equal(parsePathVerdict({ decision: "MAYBE", reason: "x" }), undefined);
  assert.equal(parsePathVerdict({ decision: "SAFE", reason: "x", extra: true }), undefined);
});

test("broad access veto covers projects roots, workspace root and home root", () => {
  assert.equal(isBroadAccess("/tmp/build/*"), false);
  assert.equal(isBroadAccess("/opt/tool/*"), false);
  assert.equal(isBroadAccess("/WORKSPACE-FM/projects/SC2/*"), false);
  assert.equal(isBroadAccess("/WORKSPACE-FM/projects/*"), true);
  assert.equal(isBroadAccess("/WORKSPACE-FM/projects"), true);
  assert.equal(isBroadAccess(process.cwd()), true);
  assert.equal(isBroadAccess("/"), true);
});

test("path prompt requires aggressive brevity and a short reason", () => {
  assert.equal(PATH_ACCESS_SYSTEM_PROMPT.includes(MODERATOR_BREVITY_RULES), true);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /Keep reason at most 12 words/);
  assert.match(PATH_INPUT_SCHEMA.properties.reason.description, /at most 12 words/);
});

test("path prompt lists safe and undetermined examples", () => {
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /\/tmp\/\* and \/opt\/\* are explicitly SAFE scratch roots/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /\/opt\/\.\.\. and \/tmp\/\.\.\. reads or writes/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /A specific path inside the user's home/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /One individual project directory or a glob inside it/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /A trailing \/\* glob is allowed anywhere except at the root level of the user's home \(~\) or a projects root/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /A glob inside one individual project directory is SAFE/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /general access to every project is not recommended/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /When the agent needs the whole workspace root, that is UNDETERMINED/);
});

test("path classifier falls back to the next selector on a bad verdict", async () => {
  const calls: string[] = [];
  const sessions: string[] = [];
  const generate: GenerateFn = async (call) => {
    calls.push(call.modelID);
    sessions.push(call.sessionID);
    if (call.modelID === "one") return { text: "no tool" };
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  const outcome = await classifyPathAccess([
    { providerID: "p", modelID: "one" },
    { providerID: "p", modelID: "two" },
  ], { caseState: "case", patterns: ["/tmp/x/*"], sessionID: "s1" }, generate);
  assert.equal(outcome.decision, "SAFE");
  assert.deepEqual(calls, ["one", "two"]);
  assert.deepEqual(sessions, ["s1", "s1"]);
});

test("safe tmp path is auto-approved once and traced", async () => {
  const value = harness();
  const id = await run(value, async () => ({ toolInput: { decision: "SAFE", reason: "tmp" } }), ["/tmp/build/*"]);
  assert.deepEqual(value.replies, [{ permissionID: id, response: "once" }]);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("path access classified safe"), true);
  assert.equal(value.promptBodies[0]?.agent, "plan");
  assert.deepEqual(value.promptBodies[0]?.model, { providerID: "p1", modelID: "m1" });
  assert.equal(value.promptBodies[0]?.variant, "high");
  assert.deepEqual(
    (value.promptBodies[0]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata,
    { moderation: true, moderationKind: "path-access" },
  );
});

test("path case state includes session goals", async () => {
  const value = harness();
  const base = await mkdtemp(join(tmpdir(), "moderator-path-goals-"));
  const goalsRoot = join(base, "goals");
  const work = join(base, "work");
  await mkdir(work, { recursive: true });
  const goalPath = join(goalsRoot, relative("/", work), "GOALS.md");
  await mkdir(dirname(goalPath), { recursive: true });
  await writeFile(goalPath, "Path goal text.", "utf8");
  value.client.session.get = async () => ({ data: { directory: work, agent: "plan", model: { id: "m1", providerID: "p1" } } });
  process.env.XDG_STATE_HOME = join(base, "state");
  let prompt = "";
  await moderatePathAccess({
    client: value.client,
    request: { id: "per_goal", sessionID: "sp", permission: "external_directory", patterns: ["/tmp/build/*"] },
    selectors,
    goalsRoot,
    generate: async (call) => {
      prompt = call.prompt;
      return { toolInput: { decision: "SAFE", reason: "tmp" } };
    },
  });
  assert.equal(prompt.includes("Path goal text."), true);
});

test("path classifier advertises the path schema, not the completion schema", async () => {
  const seen: Array<{ toolName: string; decisions: readonly string[] }> = [];
  const generate: GenerateFn = async (call) => {
    const decision = call.inputSchema.properties.decision as { enum?: readonly string[] };
    seen.push({ toolName: call.toolName, decisions: decision.enum ?? [] });
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  await classifyPathAccess(selectors, { caseState: "case", patterns: ["/tmp/x/*"], sessionID: "s1" }, generate);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.toolName, "moderator_path");
  assert.deepEqual(seen[0]?.decisions, ["SAFE", "UNDETERMINED"]);
});

test("a repeated permission request is classified and answered exactly once", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  const request = { id: "per_dup", sessionID: "s_dup", permission: "external_directory", patterns: ["/tmp/build/*"] };
  await Promise.all([
    moderatePathAccess({ client: value.client, request, selectors, generate }),
    moderatePathAccess({ client: value.client, request, selectors, generate }),
  ]);
  await moderatePathAccess({ client: value.client, request, selectors, generate });
  assert.equal(calls, 1);
  assert.deepEqual(value.replies, [{ permissionID: "per_dup", response: "once" }]);
  assert.equal(value.traces.length, 1);
  assert.equal(value.toasts.length, 1);
});

test("broad projects access is never auto-approved even when the model says safe", async () => {
  const value = harness();
  await run(value, async () => ({ toolInput: { decision: "SAFE", reason: "projects" } }), ["/WORKSPACE-FM/projects/*"]);
  assert.deepEqual(value.replies, []);
  assert.equal(value.traces[0]?.includes("could not classify path access as safe"), true);
});

test("undetermined verdict proxies to the user with a trace", async () => {
  const value = harness();
  await run(value, async () => ({ toolInput: { decision: "UNDETERMINED", reason: "unclear" } }), ["/some/other/*"]);
  assert.deepEqual(value.replies, []);
  assert.equal(value.traces[0]?.includes("could not classify path access as safe"), true);
  assert.equal(value.toasts.some((text) => text.includes("awaiting user")), true);
});

test("classifier failure never auto-approves", async () => {
  const value = harness();
  await run(value, async () => { throw new Error("transport failed"); }, ["/tmp/build/*"]);
  assert.deepEqual(value.replies, []);
  assert.equal(value.traces[0]?.includes("could not classify path access as safe"), true);
});

test("server event hook routes external_directory permission to path moderation", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const hooks = buildHooks({ client: value.client, generate: async () => ({ toolInput: { decision: "SAFE", reason: "tmp" } }) }, undefined, selectors);
  await hooks.event({ type: "permission.asked", properties: { id: "per_9", sessionID: "s9", permission: "external_directory", patterns: ["/tmp/x/*"] } });
  await new Promise((resolve) => { setTimeout(resolve, 600); });
  assert.deepEqual(value.replies, [{ permissionID: "per_9", response: "once" }]);
  assert.equal(value.traces[0]?.includes("path access classified safe"), true);
});

test("manual user approval writes a moderator system decision", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const hooks = buildHooks({ client: value.client, generate: async () => ({ toolInput: { decision: "UNDETERMINED", reason: "unclear" } }) }, undefined, selectors);
  await hooks.event({ type: "permission.asked", properties: { id: "per_manual", sessionID: "s_manual", permission: "external_directory", patterns: ["/some/other/*"] } });
  await new Promise((resolve) => { setTimeout(resolve, 600); });
  await hooks.event({ type: "permission.replied", properties: { sessionID: "s_manual", requestID: "per_manual", reply: "once" } });
  assert.equal(value.traces.some((text) => text.includes("path access approved by user; approved 1 pattern(s)")), true);
});

test("moderator auto-approval does not write a manual approval trace", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const hooks = buildHooks({ client: value.client, generate: async () => ({ toolInput: { decision: "SAFE", reason: "tmp" } }) }, undefined, selectors);
  await hooks.event({ type: "permission.asked", properties: { id: "per_auto", sessionID: "s_auto", permission: "external_directory", patterns: ["/tmp/x/*"] } });
  await new Promise((resolve) => { setTimeout(resolve, 600); });
  await hooks.event({ type: "permission.replied", properties: { sessionID: "s_auto", requestID: "per_auto", reply: "once" } });
  assert.equal(value.traces.some((text) => text.includes("path access approved by user")), false);
});

test("safe directories yaml loads a user-controlled list", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-safe-"));
  const path = join(root, "safe-directories.yaml");
  await writeFile(path, "# comment\nsafe_directories:\n  - /tmp/*\n  - /mnt/ws-fast/*/scratch/*\n");
  assert.deepEqual(await readSafeDirectories(path), ["/tmp/*", "/mnt/ws-fast/*/scratch/*"]);
});

test("missing safe directories file yields an empty list", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-safe-"));
  assert.deepEqual(await readSafeDirectories(join(root, "absent.yaml")), []);
});

test("malformed safe directories yaml is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-safe-"));
  const path = join(root, "safe-directories.yaml");
  await writeFile(path, "safe_directories: not-a-list\n");
  await assert.rejects(() => readSafeDirectories(path));
  await writeFile(path, "safe_directories:\n  - 5\n");
  await assert.rejects(() => readSafeDirectories(path));
});

test("user safe directories are injected into the path system prompt", async () => {
  const system = pathSystemPrompt(["/tmp/*", "/mnt/ws-fast/*/scratch/*"]);
  assert.match(system, /User-approved safe directories/);
  assert.match(system, /- \/tmp\/\*/);
  assert.match(system, /- \/mnt\/ws-fast\/\*\/scratch\/\*/);
  assert.equal(pathSystemPrompt([]), PATH_ACCESS_SYSTEM_PROMPT);
  const seen: string[] = [];
  const generate: GenerateFn = async (call) => {
    seen.push(call.system);
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  await classifyPathAccess(selectors, { caseState: "case", patterns: ["/tmp/x/*"], sessionID: "s1", safeDirectories: ["/tmp/*"] }, generate);
  assert.equal(seen.length, 1);
  assert.match(seen[0] ?? "", /User-approved safe directories/);
});

test("a burst of permission requests is aggregated into one ruling", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-batch-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  queuePathAccess({ client: value.client, request: { id: "b1", sessionID: "sb", permission: "external_directory", patterns: ["/tmp/a/*"] }, selectors, generate });
  queuePathAccess({ client: value.client, request: { id: "b2", sessionID: "sb", permission: "external_directory", patterns: ["/tmp/b/*"] }, selectors, generate });
  await new Promise((resolve) => { setTimeout(resolve, PATH_BATCH_WINDOW_MS + 200); });
  assert.equal(calls, 1);
  assert.deepEqual(value.replies.map((r) => r.permissionID), ["b1", "b2"]);
  assert.equal(value.traces.length, 1);
  assert.equal(value.toasts.length, 1);
});

test("a request arriving after the window forms a second batch", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-batch-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  queuePathAccess({ client: value.client, request: { id: "c1", sessionID: "sc", permission: "external_directory", patterns: ["/tmp/a/*"] }, selectors, generate });
  await new Promise((resolve) => { setTimeout(resolve, PATH_BATCH_WINDOW_MS + 200); });
  queuePathAccess({ client: value.client, request: { id: "c2", sessionID: "sc", permission: "external_directory", patterns: ["/tmp/b/*"] }, selectors, generate });
  await new Promise((resolve) => { setTimeout(resolve, PATH_BATCH_WINDOW_MS + 200); });
  assert.equal(calls, 2);
  assert.equal(value.traces.length, 2);
});

test("a broad pattern in a batch makes the whole batch undetermined", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-batch-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  await moderatePathAccessBatch({
    client: value.client,
    requests: [
      { id: "d1", sessionID: "sd", permission: "external_directory", patterns: ["/tmp/a/*"] },
      { id: "d2", sessionID: "sd", permission: "external_directory", patterns: ["/WORKSPACE-FM/projects/*"] },
    ],
    selectors,
    generate: async () => ({ toolInput: { decision: "SAFE", reason: "tmp" } }),
  });
  assert.deepEqual(value.replies, []);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("could not classify path access as safe"), true);
});

test("a cached approval auto-approves without re-running the classifier", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-cache-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  await moderatePathAccessBatch({ client: value.client, requests: [{ id: "e1", sessionID: "se", permission: "external_directory", patterns: ["/tmp/a/*"] }], selectors, generate });
  await moderatePathAccessBatch({ client: value.client, requests: [{ id: "e2", sessionID: "se", permission: "external_directory", patterns: ["/tmp/a/sub/*"] }], selectors, generate });
  assert.equal(calls, 1);
  assert.deepEqual(value.replies.map((r) => r.permissionID), ["e1", "e2"]);
  const cache = await loadPathCache("se");
  assert.equal(cachedMatch(cache, "/tmp/a/*"), true);
});

test("cache approvals are scoped to one conversation", async () => {
  const value = harness();
  const root = await mkdtemp(join(tmpdir(), "moderator-cache-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  let calls = 0;
  const generate: GenerateFn = async () => {
    calls += 1;
    return { toolInput: { decision: "SAFE", reason: "tmp" } };
  };
  await moderatePathAccessBatch({ client: value.client, requests: [{ id: "f1", sessionID: "sf1", permission: "external_directory", patterns: ["/tmp/a/*"] }], selectors, generate });
  await moderatePathAccessBatch({ client: value.client, requests: [{ id: "f2", sessionID: "sf2", permission: "external_directory", patterns: ["/tmp/a/*"] }], selectors, generate });
  assert.equal(calls, 2);
});

test("approval cache honors a five minute floor and classifier extension", () => {
  const now = 1000000;
  assert.equal(cacheExpiry(undefined, now), now + PATH_CACHE_FLOOR_MS);
  assert.equal(cacheExpiry(1, now), now + PATH_CACHE_FLOOR_MS);
  assert.equal(cacheExpiry(10, now), now + 600000);
  const entries = new Map<string, number>();
  recordApproval(entries, ["/tmp/a/*"], 10, now);
  assert.equal(entries.get("/tmp/a/*"), now + 600000);
  assert.equal(cachedMatch(entries, "/tmp/a/*", now + 600001), false);
});

test("path verdict parser accepts an optional extend_minutes", () => {
  assert.equal(parsePathVerdict({ decision: "SAFE", reason: "x", extend_minutes: 10 })?.extendMinutes, 10);
  assert.equal(parsePathVerdict({ decision: "SAFE", reason: "x", extend_minutes: -1 }), undefined);
  assert.equal(parsePathVerdict({ decision: "SAFE", reason: "x", extend_minutes: 1.5 }), undefined);
});
