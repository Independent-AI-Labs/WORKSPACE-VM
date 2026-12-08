import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModeratorClient } from "../src/adapter.ts";
import type { GenerateFn } from "../src/generate.ts";
import { buildHooks } from "../src/server.ts";
import {
  classifyPathAccess,
  isBroadAccess,
  moderatePathAccess,
  parsePathVerdict,
  PATH_ACCESS_SYSTEM_PROMPT,
} from "../src/path-access.ts";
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
  toasts: string[];
}

function harness(): Harness {
  const replies: Array<{ permissionID: string; response: string }> = [];
  const traces: string[] = [];
  const toasts: string[] = [];
  const messages = history();
  const client = {
    session: {
      async messages() { return { data: messages }; },
      async get() { return { data: {} }; },
      async todo() { return { data: [] }; },
      async prompt(input: { body: Record<string, unknown> }) {
        const parts = input.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${traces.length}` } } };
      },
      async promptAsync() { return {}; },
      async revert() { return {}; },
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
  return { client, replies, traces, toasts };
}

async function run(value: Harness, generate: GenerateFn, patterns: string[]): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "moderator-path-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  await moderatePathAccess({
    client: value.client,
    request: { id: "per_1", sessionID: "s1", permission: "external_directory", patterns },
    selectors,
    generate,
  });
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

test("path prompt lists safe and undetermined examples", () => {
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /\/opt\/\.\.\. and \/tmp\/\.\.\. reads or writes/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /A specific path inside the user's home/);
  assert.match(PATH_ACCESS_SYSTEM_PROMPT, /One individual project directory/);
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
  await run(value, async () => ({ toolInput: { decision: "SAFE", reason: "tmp" } }), ["/tmp/build/*"]);
  assert.deepEqual(value.replies, [{ permissionID: "per_1", response: "once" }]);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("path access classified safe"), true);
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
  hooks.event({ type: "permission.asked", properties: { id: "per_9", sessionID: "s9", permission: "external_directory", patterns: ["/tmp/x/*"] } });
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.deepEqual(value.replies, [{ permissionID: "per_9", response: "once" }]);
  assert.equal(value.traces[0]?.includes("path access classified safe"), true);
});
