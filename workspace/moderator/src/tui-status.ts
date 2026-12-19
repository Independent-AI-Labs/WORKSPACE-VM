export type SidebarRunStatus =
  | { type: "idle" }
  | { type: "retry"; attempt: number }
  | { type: "busy" };

export function formatThinkingTokens(count: number): string {
  const tokens = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const unit = tokens === 1 ? "token" : "tokens";
  return `${tokens.toLocaleString("en-US")} thinking ${unit}`;
}

export function sidebarStatusLine(
  status: SidebarRunStatus | undefined,
  reasoningTokens: number,
): string | undefined {
  if (status?.type === "busy") {
    return `● In progress · ${formatThinkingTokens(reasoningTokens)}`;
  }
  if (status?.type === "retry") {
    return `↻ Retrying (attempt ${status.attempt}) · ${formatThinkingTokens(reasoningTokens)}`;
  }
  return undefined;
}
