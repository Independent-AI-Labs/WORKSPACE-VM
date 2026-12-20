import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentControlClient } from "../src/actions.ts";
import { PROTOCOL_VERSION, type StopResponse } from "../src/protocol.ts";
import plugin from "../src/server.ts";
import { socketPathForPid } from "../src/stop-path.ts";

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

function client(events: string[], name: string, statuses: Record<string, unknown> = {}): AgentControlClient {
  return {
    session: {
      status: async (input) => {
        events.push(`${name}:status:${input.query.directory}`);
        return { data: statuses };
      },
      abort: async (input) => {
        events.push(`${name}:abort:${input.path.id}:${input.query.directory}`);
        return { data: true };
      },
    },
    instance: {
      dispose: async (input) => {
        events.push(`${name}:dispose:${input.query.directory}`);
        return { data: true };
      },
    },
  };
}

test("plugin event hook records pending prompts for the socket", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-prompts-event-"));
  const work = join(base, "work");
  await mkdir(work);
  const endpoint = socketPathForPid(process.pid);
  const hooks = await plugin.server({ directory: work, client: client([], "a") });
  try {
    hooks.event({
      type: "permission.asked",
      properties: { id: "perm_event", sessionID: "ses_event", permission: "edit" },
    });
    const listed = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "l1",
      op: "prompt-list",
      sessionID: "ses_event",
      directory: work,
    });
    assert.equal(listed.ok, true);
    assert.equal((listed.permissions ?? []).length, 1);
  } finally {
    await hooks.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test("plugin reports the sessions a process really works on, not its command line", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-activity-"));
  const work = join(base, "work");
  await mkdir(work);
  const endpoint = socketPathForPid(process.pid);
  const hooks = await plugin.server({
    directory: work,
    client: client([], "a", { ses_new: { type: "busy" } }),
  });
  try {
    // The TUI was started with `-s ses_old` and later switched to `ses_new`.
    hooks.event({ type: "message.part.updated", properties: { sessionID: "ses_old", part: { id: "prt_1" } } });
    hooks.event({ type: "message.updated", properties: { info: { sessionID: "ses_new" } } });
    hooks.event({ type: "message.part.updated", properties: { part: { id: "prt_x" } } });
    const listed = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "s1",
      op: "session-activity",
      directory: work,
    });
    assert.equal(listed.ok, true);
    const sessions = listed.sessions as Array<{ sessionID: string; status?: string }>;
    assert.deepEqual(
      sessions.map((session) => [session.sessionID, session.status ?? null]).sort(),
      [["ses_new", "busy"], ["ses_old", null]],
    );
    const otherDirectory = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "s2",
      op: "session-activity",
      directory: base,
    });
    assert.equal(otherDirectory.reason, "not_registered");
  } finally {
    await hooks.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test("plugin shares one listener per process and cleans up at refcount zero", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-plugin-"));
  const dirA = join(base, "a");
  const dirB = join(base, "b");
  await mkdir(dirA);
  await mkdir(dirB);
  const events: string[] = [];
  const endpoint = socketPathForPid(process.pid);
  const first = await plugin.server({ directory: dirA, client: client(events, "a") });
  const second = await plugin.server({ directory: dirB, client: client(events, "b") });
  try {
    const ping = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "p1",
      op: "ping",
    });
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, process.pid);

    const abortA = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "a1",
      op: "abort",
      sessionID: "ses_abc",
      directory: dirA,
    });
    const abortB = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "b1",
      op: "abort",
      sessionID: "ses_def",
      directory: dirB,
    });
    assert.equal(abortA.ok, true);
    assert.equal(abortB.ok, true);
    assert.deepEqual(events, [
      `a:abort:ses_abc:${dirA}`,
      `b:abort:ses_def:${dirB}`,
    ]);

    await first.dispose();
    const afterFirst = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "p2",
      op: "ping",
    });
    assert.equal(afterFirst.ok, true);
    const stillB = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "b2",
      op: "abort",
      sessionID: "ses_ghi",
      directory: dirB,
    });
    assert.equal(stillB.ok, true);
    const removedA = await request(endpoint, {
      version: PROTOCOL_VERSION,
      id: "a2",
      op: "abort",
      sessionID: "ses_ghi",
      directory: dirA,
    });
    assert.equal(removedA.reason, "not_registered");
  } finally {
    await first.dispose();
    await second.dispose();
    await second.dispose();
    await rm(base, { recursive: true, force: true });
  }
  await assert.rejects(
    stat(endpoint),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
  );
});
