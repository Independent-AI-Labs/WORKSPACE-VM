export type ProcessKind = "tui" | "serve" | "run" | "unknown";

const VALUE_OPTIONS = new Set([
  "-s",
  "--session",
  "-m",
  "--model",
  "--agent",
  "-c",
  "--config",
  "--log-level",
  "--port",
  "--hostname",
  "--prompt",
  "--format",
]);

export function classifyProcessKind(argv: readonly string[] = process.argv): ProcessKind {
  if (argv.length < 2) return "unknown";
  const args = argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "serve") return "serve";
    if (arg === "run") return "run";
    if (VALUE_OPTIONS.has(arg)) index += 1;
  }
  return "tui";
}
