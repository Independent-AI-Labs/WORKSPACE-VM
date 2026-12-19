import test from "node:test";
import assert from "node:assert/strict";
import { moderatorPromptBody, moderatorTextPart, parsePromptIdentity } from "../src/prompt-identity.ts";
import { loadSessionView } from "../src/session-data.ts";

test("prompt identity requires an active agent and model", () => {
  assert.throws(() => parsePromptIdentity("s1", { model: { id: "m", providerID: "p" } }), /no active agent/);
  assert.throws(() => parsePromptIdentity("s1", { agent: "plan" }), /no active model/);
  assert.throws(() => parsePromptIdentity("s1", { agent: "plan", model: { id: "m" } }), /requires providerID and id/);
});

test("prompt identity keeps the agent and model and omits the default variant", () => {
  const identity = parsePromptIdentity("s1", {
    agent: "plan",
    model: { id: "m1", providerID: "p1", variant: "default" },
  });
  assert.deepEqual(identity, { agent: "plan", model: { providerID: "p1", modelID: "m1" } });
  assert.deepEqual(moderatorPromptBody(identity, { noReply: true }), {
    noReply: true,
    agent: "plan",
    model: { providerID: "p1", modelID: "m1" },
  });
});

test("prompt identity preserves a non-default model variant", () => {
  const identity = parsePromptIdentity("s1", {
    agent: "plan",
    model: { id: "m1", providerID: "p1", variant: "high" },
  });
  assert.deepEqual(moderatorPromptBody(identity, { parts: [] }), {
    parts: [],
    agent: "plan",
    model: { providerID: "p1", modelID: "m1" },
    variant: "high",
  });
});

test("moderator text parts carry explicit moderation metadata", () => {
  assert.deepEqual(moderatorTextPart("**done**", "completion"), {
    type: "text",
    text: "**done**",
    metadata: { moderation: true, moderationKind: "completion" },
  });
  assert.deepEqual(moderatorTextPart("directive", "continuation", { synthetic: true }), {
    type: "text",
    text: "directive",
    synthetic: true,
    metadata: { moderation: true, moderationKind: "continuation" },
  });
});

test("session view fails visibly when session identity is missing", async () => {
  const client = {
    session: {
      async messages() { return { data: [] }; },
      async get() { return { data: { directory: "/" } }; },
      async todo() { return { data: [] }; },
    },
  };
  await assert.rejects(loadSessionView(client, "s1"), /has no active agent/);
});
