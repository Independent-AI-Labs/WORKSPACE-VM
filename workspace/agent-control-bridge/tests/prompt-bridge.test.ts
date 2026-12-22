import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentControlClient } from "../src/actions.ts";
import { PromptStore } from "../src/prompt-state.ts";
import { PROTOCOL_VERSION, type StopResponse } from "../src/protocol.ts";
import { currentUid } from "../src/stop-path.ts";
import { startStopServer, type StopServer } from "../src/stop-server.ts";

const PID = 424243;

function request(endpoint: string, payload: Record<string, unknown>): Promise<StopResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.end(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(JSON.parse(data) as StopResponse));
    socket.on("error", reject);
  });
}

function bridgeClient(events: string[]): AgentControlClient {
  return {
    session: {
      abort: async () => ({ data: true }),
    },
    instance: {
      dispose: async () => ({ data: true }),
    },
    permission: {
      list: async (input) => {
        events.push(`permission-list:${input.query.directory}`);
        return { data: [{ id: "perm_1", sessionID: "ses_prompt", permission: "question" }] };
      },
      reply: async (input) => {
        events.push(`permission-reply:${input.path.requestID}:${input.query.directory}:${input.body.reply}`);
        return { data: true };
      },
    },
    question: {
      list: async (input) => {
        events.push(`question-list:${input.query.directory}`);
        return { data: [{ id: "q_1", sessionID: "ses_prompt", questions: [] }] };
      },
      reply: async (input) => {
        events.push(`question-reply:${input.path.requestID}:${JSON.stringify(input.body.answers)}`);
        return { data: true };
      },
      reject: async (input) => {
        events.push(`question-reject:${input.path.requestID}:${input.query.directory}`);
        return { data: true };
      },
    },
  };
}

test("prompt store tracks events and replaces stale session entries", () => {
  const store = new PromptStore();
  store.recordEvent("/work", {
    type: "permission.asked",
    properties: { id: "perm_1", sessionID: "ses_a", permission: "edit" },
  });
  store.recordEvent("/work", {
    type: "question.asked",
    properties: { request: { id: "q_1", sessionID: "ses_a", questions: [{ question: "ok?" }] } },
  });
  assert.equal(store.list("/work", "ses_a").permissions.length, 1);
  assert.equal(store.list("/work", "ses_a").questions.length, 1);
  store.recordEvent("/work", { type: "permission.replied", properties: { id: "perm_1" } });
  store.recordEvent("/work", { type: "question.rejected", properties: { id: "q_1" } });
  assert.deepEqual(store.list("/work", "ses_a"), {
    permissions: [],
    questions: [],
    rejectedQuestionIds: ["q_1"],
  });
  store.recordEvent("/work", {
    type: "permission.asked",
    properties: { id: "perm_2", sessionID: "ses_a", permission: "edit" },
  });
  const replaced = store.replaceList("/work", "ses_a", [], undefined);
  assert.equal(replaced.permissions.length, 0);
});

test("prompt store normalizes v2 permission events", () => {
  const store = new PromptStore();
  store.recordEvent("/work", {
    type: "permission.v2.asked",
    properties: {
      id: "perm_v2",
      sessionID: "ses_v2",
      action: "external_directory",
      resources: ["/work/*"],
      save: ["/work/*"],
    },
  });
  store.recordEvent("/work", {
    type: "question.v2.asked",
    properties: { id: "q_v2", sessionID: "ses_v2", questions: [{ question: "ok?" }] },
  });
  const listed = store.list("/work", "ses_v2");
  assert.equal(listed.permissions.length, 1);
  assert.equal(listed.permissions[0]?.permission, "external_directory");
  assert.deepEqual(listed.permissions[0]?.patterns, ["/work/*"]);
  assert.deepEqual(listed.permissions[0]?.always, ["/work/*"]);
  assert.equal(listed.questions.length, 1);
  assert.equal(store.versionOf("/work", "perm_v2"), 2);
  assert.equal(store.versionOf("/work", "q_v2"), 2);
  const afterList = store.replaceAllList("/work", [], []);
  assert.equal(afterList.permissions.length, 1);
  assert.equal(afterList.questions.length, 1);
  store.recordEvent("/work", {
    type: "permission.v2.replied",
    properties: { id: "perm_v2", sessionID: "ses_v2", requestID: "perm_v2", reply: "once" },
  });
  assert.equal(store.list("/work", "ses_v2").permissions.length, 0);
  store.recordEvent("/work", {
    type: "question.v2.rejected",
    properties: { id: "q_v2", sessionID: "ses_v2", requestID: "q_v2" },
  });
  assert.deepEqual(store.list("/work", "ses_v2").rejectedQuestionIds, ["q_v2"]);
});

test("socket lists and dispatches pending permission and question prompts", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-prompts-"));
  const work = join(base, "work");
  await mkdir(work);
  const events: string[] = [];
  const endpoint = join(base, `${PID}.sock`);
  const server: StopServer = await startStopServer({
    endpoint,
    pid: PID,
    uid: currentUid(),
    log: () => {},
  });
  server.register({ directory: work, client: bridgeClient(events) });
  try {
    const listed = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "l1",
      op: "prompt-list",
      sessionID: "ses_prompt",
      directory: work,
    });
    assert.equal(listed.ok, true);
    assert.equal((listed.permissions ?? []).length, 1);
    assert.equal((listed.questions ?? []).length, 1);

    const listedAll = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "l2",
      op: "prompt-list-all",
      directory: work,
    });
    assert.equal(listedAll.ok, true);
    assert.equal((listedAll.permissions ?? []).length, 1);
    assert.equal((listedAll.questions ?? []).length, 1);

    const reply = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "p1",
      op: "permission-reply",
      sessionID: "ses_prompt",
      directory: work,
      requestID: "perm_1",
      reply: "once",
    });
    assert.equal(reply.ok, true);

    const answer = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "q1",
      op: "question-reply",
      sessionID: "ses_prompt",
      directory: work,
      requestID: "q_1",
      answers: [["yes"]],
    });
    assert.equal(answer.ok, true);

    const reject = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "q2",
      op: "question-reject",
      sessionID: "ses_prompt",
      directory: work,
      requestID: "q_2",
    });
    assert.equal(reject.ok, true);
    assert.deepEqual(events, [
      `permission-list:${work}`,
      `question-list:${work}`,
      `permission-list:${work}`,
      `question-list:${work}`,
      `permission-reply:perm_1:${work}:once`,
      'question-reply:q_1:[["yes"]]',
      `question-reject:q_2:${work}`,
    ]);
  } finally {
    await server.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("socket reports prompt list sdk errors", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-prompts-fail-"));
  const work = join(base, "work");
  await mkdir(work);
  const endpoint = join(base, `${PID + 1}.sock`);
  const client = bridgeClient([]);
  client.permission = {
    list: async () => {
      throw new Error("permission list failed");
    },
  };
  const server = await startStopServer({
    endpoint,
    pid: PID + 1,
    uid: currentUid(),
    log: () => {},
  });
  server.register({ directory: work, client });
  try {
    const response = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "l1",
      op: "prompt-list",
      sessionID: "ses_prompt",
      directory: work,
    });
    assert.equal(response.ok, false);
    assert.equal(response.reason, "sdk_error");
    assert.match(response.message ?? "", /permission list failed/);
  } finally {
    await server.close();
    await rm(base, { recursive: true, force: true });
  }
});
