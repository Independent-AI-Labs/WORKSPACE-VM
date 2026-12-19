import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelDisplayName, stripJsonComments, validateAgainstConfig, validateAgainstProviders } from "../src/config.ts";
import {
  DEFAULT_MODERATOR_CONFIG,
  parseModels,
  parseModeratorConfig,
  parseSelectorList,
  readModeratorConfig,
  replaceTopModel,
  writeModels,
} from "../src/moderator-config.ts";

test("display name comes from the provider model name", () => {
  const name = modelDisplayName({ provider: { p: { models: { one: { name: "GPT-6 Luna" } } } } }, "p/one");
  assert.equal(name, "GPT-6 Luna");
});

test("selector list parses provider and model pairs", () => {
  const models = parseSelectorList("p/one,p/two");
  assert.deepEqual(models, [{ providerID: "p", modelID: "one" }, { providerID: "p", modelID: "two" }]);
});

test("selector list rejects duplicates", () => {
  assert.throws(() => parseSelectorList("p/one,p/one"), /duplicate/);
});

test("model source rejects an empty list", () => {
  assert.throws(() => parseModels({ models: [] }), /non-empty/);
});

test("model source defaults attempts and delay", () => {
  const [model] = parseModels({ models: [{ providerID: "p", modelID: "one" }] });
  assert.equal(model.attempts, 3);
  assert.equal(model.retryDelayMs, 1000);
});

test("model source reads attempts and delay", () => {
  const [model] = parseModels({ models: [{ providerID: "p", modelID: "one", attempts: 5, retryDelayMs: 250 }] });
  assert.equal(model.attempts, 5);
  assert.equal(model.retryDelayMs, 250);
});

test("model source rejects invalid attempts and delay", () => {
  assert.throws(() => parseModels({ models: [{ providerID: "p", modelID: "one", attempts: 0 }] }), /attempts/);
  assert.throws(() => parseModels({ models: [{ providerID: "p", modelID: "one", attempts: 1.5 }] }), /attempts/);
  assert.throws(() => parseModels({ models: [{ providerID: "p", modelID: "one", retryDelayMs: -1 }] }), /retryDelayMs/);
});

test("jsonc stripping keeps strings and removes comments", () => {
  const text = stripJsonComments(`{"url":"https://x//y","models":["a",],}`);
  assert.equal(JSON.parse(text).url, "https://x//y");
  assert.deepEqual(JSON.parse(text).models, ["a"]);
});

test("provider validation rejects absent selectors", () => {
  assert.throws(() => validateAgainstProviders([{ providerID: "p", modelID: "missing" }], [{ id: "p", models: { one: {} } }]), /not available/);
});

test("config validation accepts present selectors", () => {
  const result = validateAgainstConfig([{ providerID: "p", modelID: "one" }], { provider: { p: { models: { one: {} } } } });
  assert.equal(result.length, 1);
});

test("central config template matches defaults and sets all timeouts to 90 seconds", async () => {
  const raw = await readFile(new URL("../../config/opencode/moderator/moderator.template.json", import.meta.url), "utf8");
  const parsed = parseModeratorConfig(JSON.parse(raw) as unknown);
  assert.deepEqual(parsed, DEFAULT_MODERATOR_CONFIG);
  assert.equal(parsed.timeouts.classifierMs, 90000);
  assert.equal(parsed.timeouts.pathAccessMs, 90000);
  assert.equal(parsed.timeouts.alignmentStepMs, 90000);
  assert.equal(parsed.reasoningEffort, "low");
});

test("model updates preserve every non-model setting in config.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-config-"));
  const path = join(root, "config.json");
  try {
    await writeFile(path, `${JSON.stringify(DEFAULT_MODERATOR_CONFIG, null, 2)}\n`, "utf8");
    await writeModels([{ providerID: "p", modelID: "one" }], path);
    const updated = await readModeratorConfig(path);
    assert.deepEqual(updated.models, [{ providerID: "p", modelID: "one", attempts: 3, retryDelayMs: 1000 }]);
    assert.deepEqual(updated.timeouts, DEFAULT_MODERATOR_CONFIG.timeouts);
    assert.deepEqual(updated.limits, DEFAULT_MODERATOR_CONFIG.limits);
    assert.equal(updated.reasoningEffort, "low");
    const next = await replaceTopModel({ providerID: "p", modelID: "two" }, path);
    const final = await readModeratorConfig(path);
    assert.deepEqual(final.models, next);
    assert.equal(final.models[0]?.modelID, "two");
    assert.deepEqual(final.alignmentTools, DEFAULT_MODERATOR_CONFIG.alignmentTools);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("central config rejects missing sections and invalid timeout values", () => {
  const missing = { ...DEFAULT_MODERATOR_CONFIG } as Record<string, unknown>;
  delete missing.timeouts;
  assert.throws(() => parseModeratorConfig(missing), /timeouts/);
  const invalid = {
    ...DEFAULT_MODERATOR_CONFIG,
    timeouts: { ...DEFAULT_MODERATOR_CONFIG.timeouts, classifierMs: 0 },
  };
  assert.throws(() => parseModeratorConfig(invalid), /classifierMs/);
});
