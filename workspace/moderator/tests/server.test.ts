import test from "node:test";
import assert from "node:assert/strict";
import { buildHooks, type ModeratorInput } from "../src/server.ts";

function input(): ModeratorInput {
  return {
    client: {
      session: {
        messages: async () => ({ data: [] }),
        get: async () => ({ data: {} }),
        todo: async () => ({ data: [] }),
        prompt: async () => ({ data: {} }),
        promptAsync: async () => ({}),
        revert: async () => ({}),
      },
      tui: { showToast: async () => ({}) },
    },
  };
}

test("plugin hooks expose no agent tool", () => {
  const hooks = buildHooks(input(), "note", [{ providerID: "p", modelID: "m" }]);
  assert.equal(Object.hasOwn(hooks, "tool"), false);
  assert.deepEqual(Object.keys(hooks).sort(), [
    "event",
    "experimental.chat.messages.transform",
    "experimental.compaction.autocontinue",
    "experimental.session.compacting",
  ]);
});

test("hooks still inject the user note", async () => {
  const hooks = buildHooks(input(), "Keep replies short.", [{ providerID: "p", modelID: "m" }]);
  const output = { messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "hello" }] as unknown[] }] };
  await hooks["experimental.chat.messages.transform"]({}, output);
  assert.deepEqual(output.messages[0].parts[1], { type: "text", text: "Moderator (user-note): Keep replies short.", synthetic: true });
});
