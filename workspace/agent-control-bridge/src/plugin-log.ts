import { appendFileSync } from "node:fs";
import { join } from "node:path";

export const PLUGIN_LOG_FILE = "plugin.log";

export interface PluginLog {
  log: (message: string) => void;
  check: () => void;
}

export function logFilePath(directory: string): string {
  return join(directory, PLUGIN_LOG_FILE);
}

/**
 * Plugin log that never writes to the terminal. The plugin runs inside the
 * OpenCode TUI, where any console write lands on the rendered screen, so every
 * line is appended to a file next to the plugin socket instead.
 *
 * A failed append is recorded and reported by `check`, which the caller runs
 * once at startup. Later failures keep the first error for the next `check`.
 */
export function createPluginLog(directory: string, now: () => number = Date.now): PluginLog {
  const path = logFilePath(directory);
  let failure: Error | undefined;
  const append = (message: string): void => {
    const line = `${new Date(now()).toISOString()} [workspace-agent-control-bridge] ${message}\n`;
    try {
      appendFileSync(path, line, { mode: 0o600 });
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
    }
  };
  return {
    log: append,
    check: (): void => {
      if (failure !== undefined) throw new Error(`plugin log write failed for ${path}: ${failure.message}`);
    },
  };
}
