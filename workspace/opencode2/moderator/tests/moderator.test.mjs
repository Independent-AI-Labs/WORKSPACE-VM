import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseVerdict } from "../dist/audit.js"
import {
  configPath,
  globToRegExp,
  isSafePath,
  loadConfig,
  modelsPath,
  parseModelList,
  parseSafeDirectories,
  safeDirectoriesPath,
  saveConfig,
} from "../dist/config.js"
import { classifierPrompt, classify } from "../dist/classifier.js"
import { injectUserNote } from "../dist/index.js"

test("parseVerdict reads fenced JSON", () => {
  const verdict = parseVerdict('```json\n{"decision":"continue","reason":"still working"}\n```')
  assert.deepEqual(verdict, { decision: "continue", reason: "still working" })
})

test("parseVerdict rejects unknown decisions", () => {
  assert.equal(parseVerdict('{"decision":"other"}'), undefined)
  assert.equal(parseVerdict("plain text"), undefined)
})

test("parseModelList parses comma-separated selectors", () => {
  assert.deepEqual(parseModelList("prov/a, prov/b"), [
    { providerID: "prov", modelID: "a" },
    { providerID: "prov", modelID: "b" },
  ])
  assert.throws(() => parseModelList("bad"), /provider/)
})

test("parseSafeDirectories reads yaml list", () => {
  const patterns = parseSafeDirectories("# note\nsafe_directories:\n  - /tmp/*\n  - /opt/work/*\n")
  assert.deepEqual(patterns, ["/tmp/*", "/opt/work/*"])
})

test("isSafePath matches glob patterns", () => {
  assert.equal(isSafePath("/tmp/foo/bar", ["/tmp/*"]), true)
  assert.equal(isSafePath("/etc/passwd", ["/tmp/*"]), false)
  assert.equal(globToRegExp("/mnt/*/scratch/*").test("/mnt/x/scratch/a"), true)
})

test("classifierPrompt includes operator note", () => {
  assert.match(classifierPrompt("be brief", "hello"), /be brief/)
})

test("saveConfig writes models and safe-directories state files", () => {
  const original = process.env.OC2_HOME
  const root = mkdtempSync(join(tmpdir(), "oc2-moderator-"))
  process.env.OC2_HOME = root
  try {
    const config = loadConfig()
    config.models = [{ providerID: "p", modelID: "m" }]
    config.safeDirectories = ["/tmp/*", "/srv/work/*"]
    saveConfig(config)
    assert.equal(JSON.parse(readFileSync(modelsPath(), "utf8"))[0].modelID, "m")
    assert.ok(readFileSync(safeDirectoriesPath(), "utf8").includes("/srv/work/*"))
    assert.ok(readFileSync(configPath(), "utf8").includes("providerID"))
    const loaded = loadConfig()
    assert.deepEqual(loaded.models, [{ providerID: "p", modelID: "m" }])
    assert.deepEqual(loaded.safeDirectories, ["/tmp/*", "/srv/work/*"])
  } finally {
    if (original === undefined) delete process.env.OC2_HOME
    else process.env.OC2_HOME = original
    rmSync(root, { recursive: true, force: true })
  }
})

test("loadConfig migrates models and safe directories from state files", () => {
  const original = process.env.OC2_HOME
  const root = mkdtempSync(join(tmpdir(), "oc2-moderator-"))
  process.env.OC2_HOME = root
  try {
    const config = loadConfig()
    config.models = [{ providerID: "p", modelID: "m" }]
    config.safeDirectories = ["/data/*"]
    saveConfig(config)
    rmSync(configPath())
    const loaded = loadConfig()
    assert.deepEqual(loaded.models, [{ providerID: "p", modelID: "m" }])
    assert.deepEqual(loaded.safeDirectories, ["/data/*"])
  } finally {
    if (original === undefined) delete process.env.OC2_HOME
    else process.env.OC2_HOME = original
    rmSync(root, { recursive: true, force: true })
  }
})

test("injectUserNote adds note once to the last user message", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
  ]
  injectUserNote(messages, "be concise")
  assert.equal(messages[0].content.length, 1)
  assert.equal(messages[2].content.length, 2)
  assert.equal(messages[2].content[1].text, "Moderator (user-note): be concise")
  injectUserNote(messages, "be concise")
  assert.equal(messages[2].content.length, 2)
})

test("classify waits for a model that is still loading", async () => {
  const config = { ...loadConfig(), models: [{ providerID: "p", modelID: "m" }] }
  let calls = 0
  const outcome = await classify(
    "transcript",
    async () => {
      calls += 1
      if (calls === 1) throw new Error("Model not found: p/m")
      return { text: '{"decision":"stop","reason":"done"}' }
    },
    config,
    parseVerdict,
    (selector, error) => assert.fail(`${selector}: ${error}`),
  )
  assert.equal(calls, 2)
  assert.equal(outcome?.decision, "stop")
})

test("classify uses first successful selector", async () => {
  const models = [
    { providerID: "bad", modelID: "m1" },
    { providerID: "good", modelID: "m2" },
  ]
  const config = {
    models,
    timeouts: { classifierMs: 1000, pathAccessMs: 1000, alignmentStepMs: 1000 },
    limits: { contextTokens: 1000, toolOutputChars: 100, goalBytes: 100, userNoteBytes: 100 },
    safeDirectories: [],
    userNote: "",
  }
  const failures = []
  const outcome = await classify(
    "transcript",
    async ({ model }) => {
      if (model?.providerID === "bad") throw new Error("offline")
      return { text: '{"decision":"stop","reason":"done"}' }
    },
    config,
    parseVerdict,
    (selector, error) => failures.push(`${selector}: ${error}`),
  )
  assert.deepEqual(failures, ["bad/m1: offline"])
  assert.equal(outcome?.decision, "stop")
  assert.equal(outcome?.selector, "good/m2")
})
