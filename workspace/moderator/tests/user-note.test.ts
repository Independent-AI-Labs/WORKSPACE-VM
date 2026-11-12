import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectUserNote, readUserNote, type TransformMessage } from "../src/user-note.ts";

async function withNote(content: string, run: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "moderator-note-"));
  const path = join(directory, "user-note.md");
  try {
    await writeFile(path, content, "utf8");
    await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("readUserNote returns the configured file", async () => {
  await withNote("be brief", async (path) => {
    assert.equal(await readUserNote(path), "be brief");
  });
});

test("readUserNote rejects an oversized note", async () => {
  await withNote("x".repeat(17000), async (path) => {
    await assert.rejects(readUserNote(path), /exceeds 16384 bytes/);
  });
});

test("readUserNote rejects a missing note", async () => {
  await assert.rejects(readUserNote(join(tmpdir(), "moderator-note-missing.md")));
});

test("injectUserNote appends the labelled note to every user message", () => {
  const messages: TransformMessage[] = [
    { info: { role: "user" }, parts: [] },
    { info: { role: "assistant" }, parts: [] },
    { info: { role: "user" }, parts: [{ type: "text", text: "question" }] },
  ];
  injectUserNote("be brief", messages);
  assert.deepEqual(messages[0].parts, [
    { type: "text", text: "Moderator (user-note): be brief", synthetic: true },
  ]);
  assert.deepEqual(messages[1].parts, []);
  assert.deepEqual(messages[2].parts, [
    { type: "text", text: "question" },
    { type: "text", text: "Moderator (user-note): be brief", synthetic: true },
  ]);
});