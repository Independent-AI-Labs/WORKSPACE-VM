import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentControlClient } from "../src/actions.ts";
import { PROTOCOL_VERSION, type StopResponse } from "../src/protocol.ts";
import { currentUid } from "../src/stop-path.ts";
import { startStopServer, type StopServer } from "../src/stop-server.ts";

const PID = 424242;

interface Fixture {
  base: string;
  work: string;
  endpoint: string;
  server: StopServer;
  events: string[];
  setAbort: (fn: AgentControlClient["session"]["abort"]) => void;
  setDispose: (fn: AgentControlClient["instance"]["dispose"]) => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function request(endpoint: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.end(text);
    });
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

function rawRequest(endpoint: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.end(text, "utf8");
    });
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

function decode(text: string): StopResponse {
  assert.equal(text.endsWith("\n"), true);
  return JSON.parse(text) as StopResponse;
}

async function fixture(options?: {
  processKind?: "tui" | "serve" | "run" | "unknown";
  requestTimeoutMs?: number;
  closeSignalDelayMs?: number;
}): Promise<{
  fixture: Fixture;
  signals: Array<[number, NodeJS.Signals]>;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-test-"));
  const work = join(base, "work");
  await mkdir(work);
  const events: string[] = [];
  const signals: Array<[number, NodeJS.Signals]> = [];
  let abortFn: AgentControlClient["session"]["abort"] = async (input) => {
    events.push(`abort:${input.path.id}:${input.query.directory}`);
    return { data: true };
  };
  let disposeFn: AgentControlClient["instance"]["dispose"] = async (input) => {
    events.push(`dispose:${input.query.directory}`);
    return { data: true };
  };
  const client: AgentControlClient = {
    session: {
      abort: (input) => abortFn(input),
    },
    instance: {
      dispose: (input) => disposeFn(input),
    },
  };
  const endpoint = join(base, `${PID}.sock`);
  const server = await startStopServer({
    endpoint,
    pid: PID,
    uid: currentUid(),
    requestTimeoutMs: options?.requestTimeoutMs ?? 2000,
    closeSignalDelayMs: options?.closeSignalDelayMs ?? 1,
    processKind: options?.processKind ?? "tui",
    signalProcess: (pid, signal) => {
      signals.push([pid, signal]);
    },
    log: () => {},
  });
  server.register({ directory: work, client });
  return {
    fixture: {
      base,
      work,
      endpoint,
      server,
      events,
      setAbort: (fn) => {
        abortFn = fn;
      },
      setDispose: (fn) => {
        disposeFn = fn;
      },
    },
    signals,
    cleanup: async () => {
      await server.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

function requestJson(id: string, op: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ version: PROTOCOL_VERSION, id, op, ...extra })}\n`;
}

test("socket server responds to ping and aborts a registered session", async () => {
  const { fixture: f, cleanup } = await fixture();
  try {
    const ping = decode(await request(f.endpoint, requestJson("p1", "ping")));
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, PID);
    assert.equal(ping.op, "ping");

    const abort = decode(
      await request(
        f.endpoint,
        requestJson("a1", "abort", { sessionID: "ses_abc123", directory: f.work }),
      ),
    );
    assert.equal(abort.ok, true);
    assert.equal(abort.stage, "abort");
    assert.deepEqual(f.events, [`abort:ses_abc123:${f.work}`]);
  } finally {
    await cleanup();
  }
});

test("socket server rejects unregistered directories and reports sdk errors", async () => {
  const { fixture: f, cleanup } = await fixture();
  try {
    const unregistered = decode(
      await request(
        f.endpoint,
        requestJson("a1", "abort", { sessionID: "ses_abc123", directory: join(f.base, "other") }),
      ),
    );
    assert.equal(unregistered.ok, false);
    assert.equal(unregistered.reason, "not_registered");

    f.setAbort(async () => {
      throw new Error("abort refused");
    });
    const failed = decode(
      await request(
        f.endpoint,
        requestJson("a2", "abort", { sessionID: "ses_abc123", directory: f.work }),
      ),
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "sdk_error");
    assert.match(failed.message ?? "", /abort refused/);
  } finally {
    await cleanup();
  }
});

test("socket server times out a hanging abort", async () => {
  const { fixture: f, cleanup } = await fixture({ requestTimeoutMs: 50 });
  try {
    f.setAbort(() => new Promise<never>(() => {}));
    const response = decode(
      await request(
        f.endpoint,
        requestJson("a1", "abort", { sessionID: "ses_abc123", directory: f.work }),
      ),
    );
    assert.equal(response.ok, false);
    assert.equal(response.reason, "timeout");
  } finally {
    await cleanup();
  }
});

test("socket server close disposes the instance and signals a TUI after responding", async () => {
  const { fixture: f, signals, cleanup } = await fixture({ processKind: "tui" });
  try {
    const response = decode(
      await request(
        f.endpoint,
        requestJson("c1", "close", { sessionID: "ses_abc123", directory: f.work }),
      ),
    );
    assert.equal(response.ok, true);
    assert.equal(response.processClosed, true);
    assert.deepEqual(f.events, [`abort:ses_abc123:${f.work}`, `dispose:${f.work}`]);
    await delay(60);
    assert.deepEqual(signals, [[PID, "SIGHUP"]]);
  } finally {
    await cleanup();
  }
});

test("socket server close does not signal non-TUI processes", async () => {
  const { fixture: f, signals, cleanup } = await fixture({ processKind: "serve" });
  try {
    const response = decode(
      await request(
        f.endpoint,
        requestJson("c1", "close", { sessionID: "ses_abc123", directory: f.work }),
      ),
    );
    assert.equal(response.ok, true);
    assert.equal(response.processClosed, false);
    assert.deepEqual(f.events, [`abort:ses_abc123:${f.work}`, `dispose:${f.work}`]);
    await delay(40);
    assert.deepEqual(signals, []);
  } finally {
    await cleanup();
  }
});

test("socket server enforces request framing, size, and permissions", async () => {
  const { fixture: f, cleanup } = await fixture();
  try {
    const endpointStat = await stat(f.endpoint);
    assert.equal(endpointStat.mode & 0o777, 0o600);
    const directoryStat = await stat(f.base);
    assert.equal((directoryStat.mode & 0o077), 0);

    const invalid = decode(await request(f.endpoint, "not json\n"));
    assert.equal(invalid.reason, "invalid_request");

    const multiple = decode(await request(f.endpoint, `${requestJson("p1", "ping")}{}\n`));
    assert.equal(multiple.reason, "invalid_request");

    const large = decode(await request(f.endpoint, `${"x".repeat(9000)}\n`));
    assert.equal(large.reason, "too_large");

    const incomplete = decode(await rawRequest(f.endpoint, '{"version":1,"id":"p1"'));
    assert.equal(incomplete.reason, "invalid_request");
  } finally {
    await cleanup();
  }
});

test("socket server refuses to bind over a live socket", async () => {
  const { fixture: f, cleanup } = await fixture();
  try {
    await assert.rejects(
      startStopServer({
        endpoint: f.endpoint,
        pid: PID,
        uid: currentUid(),
        log: () => {},
      }),
      /already live/,
    );
  } finally {
    await cleanup();
  }
});

test("socket server responds with timeout after partial idle connection", async () => {
  const { fixture: f, cleanup } = await fixture({ requestTimeoutMs: 40 });
  try {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ path: f.endpoint });
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        data += chunk;
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    const decoded = decode(response);
    assert.equal(decoded.ok, false);
    assert.equal(decoded.reason, "timeout");
  } finally {
    await cleanup();
  }
});
