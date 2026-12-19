import test from "node:test";
import assert from "node:assert/strict";
import {
  KillTimeoutError,
  abortSession,
  closeInstance,
  disposeInstance,
  withTimeout,
  type KillSwitchClient,
} from "../src/close.ts";

function client(): KillSwitchClient {
  return {
    session: {
      abort: async () => ({ data: true }),
    },
    instance: {
      dispose: async () => ({ data: true }),
    },
  };
}

test("withTimeout rejects with a kill timeout error", async () => {
  await assert.rejects(
    withTimeout(new Promise<never>(() => {}), 10, "operation"),
    (error: unknown) => error instanceof KillTimeoutError && error.reason === "timeout",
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
