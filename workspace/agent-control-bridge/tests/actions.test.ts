import test from "node:test";
import assert from "node:assert/strict";
import {
  StopTimeoutError,
  abortSession,
  closeInstance,
  disposeInstance,
  listProcessPrompts,
  rejectQuestion,
  replyPermission,
  replyQuestion,
  withTimeout,
  type AgentControlClient,
} from "../src/actions.ts";

function client(): AgentControlClient {
  return {
    session: {
      abort: async () => ({ data: true }),
    },
    instance: {
      dispose: async () => ({ data: true }),
    },
  };
}

test("v1 client prompt operations use raw transport fallback", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const base = client();
  base._client = {
    get: async (input) => {
      calls.push({ method: "get", ...input });
      return { data: [] };
    },
    post: async (input) => {
      calls.push({ method: "post", ...input });
      return { data: true };
    },
  };
  const lists = await listProcessPrompts(base, "/tmp/work", 100);
  assert.deepEqual(lists, { permissions: [], questions: [] });
  await replyPermission(base, "perm_1", "/tmp/work", "once", 100, "ses_abc");
  await replyQuestion(base, "que_1", "/tmp/work", [["yes"]], 100);
  await rejectQuestion(base, "que_1", "/tmp/work", 100);
  assert.deepEqual(calls[0], { method: "get", url: "/permission", query: { directory: "/tmp/work" } });
  assert.deepEqual(calls[1], { method: "get", url: "/question", query: { directory: "/tmp/work" } });
  assert.deepEqual(calls[2], {
    method: "post",
    url: "/session/{id}/permissions/{permissionID}",
    path: { id: "ses_abc", permissionID: "perm_1" },
    query: { directory: "/tmp/work" },
    body: { response: "once" },
    headers: { "Content-Type": "application/json" },
  });
  assert.deepEqual(calls[3], {
    method: "post",
    url: "/question/{requestID}/reply",
    path: { requestID: "que_1" },
    query: { directory: "/tmp/work" },
    body: { answers: [["yes"]] },
    headers: { "Content-Type": "application/json" },
  });
  assert.deepEqual(calls[4], {
    method: "post",
    url: "/question/{requestID}/reject",
    path: { requestID: "que_1" },
    query: { directory: "/tmp/work" },
    headers: { "Content-Type": "application/json" },
  });
});

test("withTimeout rejects with a stop timeout error", async () => {
  await assert.rejects(
    withTimeout(new Promise<never>(() => {}), 10, "operation"),
    (error: unknown) => error instanceof StopTimeoutError && error.reason === "timeout",
  );
});

test("abortSession passes session id and directory", async () => {
  const calls: unknown[] = [];
  const base = client();
  base.session.abort = async (input) => {
    calls.push(input);
    return { data: true };
  };
  await abortSession(base, "ses_abc", "/tmp/work", 100);
  assert.deepEqual(calls, [{ path: { id: "ses_abc" }, query: { directory: "/tmp/work" } }]);
});

test("disposeInstance passes directory", async () => {
  const calls: unknown[] = [];
  const base = client();
  base.instance.dispose = async (input) => {
    calls.push(input);
    return { data: true };
  };
  await disposeInstance(base, "/tmp/work", 100);
  assert.deepEqual(calls, [{ query: { directory: "/tmp/work" } }]);
});

test("closeInstance aborts then disposes and continues after abort failure", async () => {
  const order: string[] = [];
  const base = client();
  base.session.abort = async () => {
    order.push("abort");
    throw new Error("already stopped");
  };
  base.instance.dispose = async () => {
    order.push("dispose");
    return { data: true };
  };
  await closeInstance(base, "ses_abc", "/tmp/work", 1000);
  assert.deepEqual(order, ["abort", "dispose"]);
});
