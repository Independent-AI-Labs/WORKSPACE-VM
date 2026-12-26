import test from "node:test"
import assert from "node:assert/strict"
import { defaultConfig } from "../dist/config.js"
import { buildCaseState } from "../dist/context.js"

// Message shapes follow @opencode/schema 2.6.7 (session-message.js). The error
// texts are the ones the 2.6.7 binary produces.
const user = (id, text, extra = {}) => ({ id, type: "user", text, ...extra })
const assistant = (id, ...content) => ({ id, type: "assistant", content })
const text = (value) => ({ type: "text", text: value })
const tool = (name, state) => ({ type: "tool", id: `call-${name}`, name, state })
const done = (input, output) => ({ status: "completed", input, content: [{ type: "text", text: output }] })
const failed = (input, type, message) => ({ status: "error", input, error: { type, message } })

function reader(sessions) {
  return {
    async get(id) {
      return { location: { directory: `/work/${id}` }, ...sessions[id].info }
    },
    async context(id) {
      return sessions[id].messages
    },
  }
}

async function state(messages, info = {}, config = defaultConfig()) {
  return buildCaseState(reader({ s: { messages, info } }), "s", config)
}

test("the last text is judged and every step of the turn is kept", async () => {
  const result = await state([
    user("m1", "old request"),
    assistant("m2", text("old reply"), tool("shell", done({ command: "old-call" }, "x"))),
    user("m3", "fix it"),
    assistant("m4", text("looking"), tool("shell", done({ command: "first-call" }, "out"))),
    assistant("m5", tool("shell", failed({ command: "second-call" }, "tool.execution", "exit code 2"))),
    assistant("m6", text("all done")),
  ])
  assert.equal(result.assistantID, "m6")
  assert.match(result.text, /latest response \(judge this\):\nall done/)
  assert.match(result.text, /context only\):\n- looking/)
  assert.match(result.text, /first-call/)
  assert.match(result.text, /second-call.*error=tool\.execution: exit code 2/)
  assert.match(result.text, /- old request\n- fix it/)
  assert.doesNotMatch(result.text, /old-call|old reply/)
  assert.match(result.text, /Working directory: \/work\/s/)
})

test("answers, dismissals and declined calls are user decisions", async () => {
  const input = { questions: [{ question: "Include oc2?" }] }
  const result = await state([
    user("m1", "go"),
    assistant("m2", tool("question", done(input, 'User has answered your questions: "Include oc2?"="Yes".'))),
    assistant("m3", tool("question", failed(input, "tool.execution", "The user dismissed this question"))),
    assistant("m4", tool("shell", failed({ command: "deploy" }, "aborted", "The user declined this tool call"))),
    assistant("m5", tool("edit", failed({ path: "x" }, "permission.rejected", "Permission denied: edit"))),
    assistant("m6", text("done")),
  ])
  const decisions = result.text.split("User decisions (oldest first):\n")[1].split("\n\n")[0].split("\n")
  assert.equal(decisions.length, 3)
  assert.match(decisions[0], /"Include oc2\?"="Yes"/)
  assert.match(decisions[1], /User dismissed the question: .*Include oc2/)
  assert.match(decisions[2], /User declined: shell .*deploy/)
})

test("moderator messages neither start a turn nor count as requests", async () => {
  const result = await state([
    user("m1", "real request"),
    assistant("m2", text("working"), tool("shell", done({ command: "before-note" }, "ok"))),
    user("m3", "Automated Moderation: work remains\nContinue the task."),
    assistant("m4", text("done")),
    { id: "m5", type: "synthetic", text: "Automated Moderation: finished", description: "moderator" },
  ])
  assert.match(result.text, /User requests \(oldest first\):\n- real request\n\n/)
  assert.match(result.text, /before-note/)
  assert.match(result.text, /not from the user\):\n- Automated Moderation: work remains/)
})

test("the compaction summary, attachments and shell runs are kept", async () => {
  const result = await state([
    { id: "m0", type: "compaction", status: "completed", reason: "auto", summary: "The user asked for a parser." },
    { id: "m1", type: "shell", command: "git status", status: "exited", exit: 0 },
    user("m2", "continue", { files: [{ name: "log.txt", mime: "text/plain" }] }),
    assistant("m3", text("done")),
  ])
  assert.match(result.text, /compacted earlier conversation:\nThe user asked for a parser\./)
  assert.match(result.text, /ran a shell command: git status status=exited exit=0/)
  assert.match(result.text, /continue\n\[attached file: log\.txt\]/)
})

test("a large session stays within the configured size and keeps the newest evidence", async () => {
  const config = defaultConfig()
  const calls = Array.from({ length: 400 }, (_, index) => tool("shell", done({ command: `call-${index}-` }, "x".repeat(5000))))
  const result = await state([user("m1", "go"), assistant("m2", ...calls), assistant("m3", text(`${"y".repeat(300000)} final words`))], {}, config)
  assert.ok(result.text.length < config.limits.contextTokens * 4, `length ${result.text.length}`)
  assert.match(result.text, /final words/)
  assert.match(result.text, /call-399-/)
  assert.doesNotMatch(result.text, /call-0-/)
  assert.match(result.text, /\[\d+ older omitted\]/)
})

test("a child session receives parent requests, and a parent cycle fails", async () => {
  const messages = [user("c1", "child task"), assistant("c2", text("done"))]
  const parent = [user("p1", "parent request"), assistant("p2", text("delegating"))]
  const result = await buildCaseState(reader({ c: { messages, info: { parentID: "p" } }, p: { messages: parent } }), "c", defaultConfig())
  assert.match(result.text, /Parent session user requests:\n- parent request/)
  const cycle = reader({ c: { messages, info: { parentID: "p" } }, p: { messages: parent, info: { parentID: "c" } } })
  await assert.rejects(buildCaseState(cycle, "c", defaultConfig()), /parent session cycle/)
})

test("reverted messages are left out, and an unanswered request is not judged", async () => {
  const messages = [user("m1", "keep"), assistant("m2", text("kept")), user("m3", "reverted"), assistant("m4", text("gone"))]
  const result = await state(messages, { revert: { messageID: "m3" } })
  assert.equal(result.assistantID, "m2")
  assert.doesNotMatch(result.text, /reverted|gone/)
  assert.equal(await state(messages.slice(0, 3)), undefined)
})
