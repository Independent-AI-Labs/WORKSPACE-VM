import test from "node:test";
import assert from "node:assert/strict";
import { classifyProcessKind } from "../src/process-kind.ts";
import {
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  parseRequest,
  serializeResponse,
  type KillResponse,
} from "../src/protocol.ts";
import { socketDirectory, socketPathForPid } from "../src/socket-path.ts";

test("socket path uses XDG_RUNTIME_DIR when set", () => {
  assert.equal(socketDirectory({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000), "/run/user/1000/workspace-oc-kill");
  assert.equal(
    socketPathForPid(275842, { XDG_RUNTIME_DIR: "/run/user/1000" }, 1000),
    "/run/user/1000/workspace-oc-kill/275842.sock",
  );
});

test("socket path uses the uid directory when XDG_RUNTIME_DIR is unset", () => {
  assert.equal(socketDirectory({}, 1000), "/tmp/workspace-oc-kill-1000");
  assert.equal(socketPathForPid(12, {}, 1000), "/tmp/workspace-oc-kill-1000/12.sock");
});

test("socket path rejects invalid pids", () => {
  assert.throws(() => socketPathForPid(0, {}, 1000), /invalid process id/);
  assert.throws(() => socketPathForPid(-1, {}, 1000), /invalid process id/);
  assert.throws(() => socketPathForPid(1.5, {}, 1000), /invalid process id/);
});

test("process kind classifies tui, serve, and run command lines", () => {
  assert.equal(classifyProcessKind(["node", "opencode", "--session", "ses_abc"]), "tui");
  assert.equal(classifyProcessKind(["node", "opencode"]), "tui");
  assert.equal(classifyProcessKind(["node", "opencode", "serve", "--port", "4096"]), "serve");
  assert.equal(classifyProcessKind(["node", "opencode", "run", "hello"]), "run");
  assert.equal(classifyProcessKind(["node", "opencode", "--model", "serve"]), "tui");
  assert.equal(classifyProcessKind(["node"]), "unknown");
});

test("protocol parses ping, abort, and close requests", () => {
  assert.deepEqual(parseRequest('{"version":1,"id":"p1","op":"ping"}'), {
    ok: true,
    request: { version: PROTOCOL_VERSION, id: "p1", op: "ping" },
  });
  assert.deepEqual(
    parseRequest('{"version":1,"id":"a1","op":"abort","sessionID":"ses_abc123","directory":"/tmp/work"}'),
    {
      ok: true,
      request: {
        version: PROTOCOL_VERSION,
        id: "a1",
        op: "abort",
        sessionID: "ses_abc123",
        directory: "/tmp/work",
      },
    },
  );
  assert.equal(
    parseRequest('{"version":1,"id":"c1","op":"close","sessionID":"ses_abc123","directory":"/tmp/work"}').ok,
    true,
  );
});

test("protocol rejects malformed requests with stable reasons", () => {
  const cases: Array<[string, string]> = [
    ["not json", "invalid_request"],
    ['{"version":2,"id":"p1","op":"ping"}', "unsupported_version"],
    ['{"id":"p1","op":"ping"}', "invalid_request"],
    ['{"version":1,"id":"","op":"ping"}', "invalid_request"],
    ['{"version":1,"id":"p1","op":"stop"}', "unknown_operation"],
    ['{"version":1,"id":"p1","op":"ping","extra":true}', "invalid_request"],
    ['{"version":1,"id":"a1","op":"abort","sessionID":"bad","directory":"/tmp/work"}', "invalid_request"],
    ['{"version":1,"id":"a1","op":"abort","sessionID":"ses_ok","directory":"relative"}', "invalid_request"],
    ['{"version":1,"id":"a1","op":"abort","sessionID":"ses_ok"}', "invalid_request"],
    ['{"version":1,"id":"p1","op":"ping"}\n{}', "invalid_request"],
    ['{"version":1,"id":"p1","op":"ping"}\r', "invalid_request"],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseRequest(text);
    assert.equal(parsed.ok, false, text);
    if (!parsed.ok) assert.equal(parsed.reason, reason, text);
  }
});

test("response serialization enforces the response byte limit", () => {
  const response: KillResponse = {
    version: PROTOCOL_VERSION,
    id: "r1",
    ok: true,
    pid: 123,
    op: "abort",
    stage: "abort",
    status: { huge: "x".repeat(MAX_RESPONSE_BYTES) },
  };
  const encoded = serializeResponse(response);
  assert.equal(Buffer.byteLength(encoded, "utf8") <= MAX_RESPONSE_BYTES, true);
  const parsed = JSON.parse(encoded) as KillResponse;
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, undefined);
});
