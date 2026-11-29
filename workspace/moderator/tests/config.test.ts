import test from "node:test";
import assert from "node:assert/strict";
import { modelDisplayName, stripJsonComments, validateAgainstConfig, validateAgainstProviders } from "../src/config.ts";
import { parseModels, parseSelectorList } from "../src/model-select.ts";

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
