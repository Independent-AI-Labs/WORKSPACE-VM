import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_LOG_FILE, createPluginLog, logFilePath } from "../src/plugin-log.ts";

test("plugin log appends timestamped lines to the file next to the socket", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-log-"));
  try {
    const pluginLog = createPluginLog(base, () => Date.parse("2026-12-20T12:00:00.000Z"));
    pluginLog.log("listening pid=7");
    pluginLog.log("abort ok pid=7 session=ses_abc");
    pluginLog.check();
    assert.equal(
      await readFile(logFilePath(base), "utf8"),
      [
        `2026-12-20T12:00:00.000Z [workspace-agent-control-bridge] listening pid=7`,
        `2026-12-20T12:00:00.000Z [workspace-agent-control-bridge] abort ok pid=7 session=ses_abc`,
        "",
      ].join("\n"),
    );
    assert.equal(PLUGIN_LOG_FILE, "plugin.log");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("plugin log reports a failed write through check instead of the terminal", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-log-fail-"));
  try {
    const missing = join(base, "missing-dir");
    const pluginLog = createPluginLog(missing);
    pluginLog.log("abort ok pid=7");
    assert.throws(() => pluginLog.check(), /plugin log write failed/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("plugin log never writes to the console", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-control-bridge-log-console-"));
  const originalError = console.error;
  const originalLog = console.log;
  const writes: unknown[] = [];
  console.error = (...args: unknown[]) => { writes.push(args); };
  console.log = (...args: unknown[]) => { writes.push(args); };
  try {
    const pluginLog = createPluginLog(base);
    pluginLog.log("listening pid=7");
    pluginLog.log("abort failed pid=7");
    pluginLog.check();
    assert.deepEqual(writes, []);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await rm(base, { recursive: true, force: true });
  }
});
