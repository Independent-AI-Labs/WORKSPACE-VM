import test from "node:test"
import assert from "node:assert/strict"
import { parseRequest } from "../dist/protocol.js"
import { bridgeSocketPath, bridgeDirectory } from "../dist/socket.js"

test("parseRequest accepts ping", () => {
  assert.deepEqual(parseRequest('{"id":"1","op":"ping"}'), { id: "1", op: "ping" })
})

test("parseRequest accepts abort and close", () => {
  assert.deepEqual(parseRequest('{"op":"abort","sessionID":"ses_1"}'), { id: undefined, op: "abort", sessionID: "ses_1" })
  assert.equal(parseRequest('{"op":"close","sessionID":"ses_2"}').op, "close")
})

test("parseRequest validates prompt fields", () => {
  assert.deepEqual(parseRequest('{"op":"prompt","sessionID":"ses_1","text":"hi"}'), {
    id: undefined,
    op: "prompt",
    sessionID: "ses_1",
    text: "hi",
  })
  assert.throws(() => parseRequest('{"op":"prompt","sessionID":"ses_1"}'), /text/)
})

test("parseRequest rejects invalid input", () => {
  assert.throws(() => parseRequest("not json"), /invalid JSON/)
  assert.throws(() => parseRequest('{"op":"unknown"}'), /unknown operation/)
})

test("socket path lives under OC2_HOME", () => {
  const original = process.env.OC2_HOME
  process.env.OC2_HOME = "/tmp/oc2-test-home"
  try {
    assert.equal(bridgeDirectory(), "/tmp/oc2-test-home/run/agent-control-bridge")
    assert.equal(bridgeSocketPath(42), "/tmp/oc2-test-home/run/agent-control-bridge/bridge-42.sock")
  } finally {
    if (original === undefined) delete process.env.OC2_HOME
    else process.env.OC2_HOME = original
  }
})
