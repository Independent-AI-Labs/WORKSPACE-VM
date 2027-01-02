const PREFIX = /^\s*\u23f3\s*([^\u22c4\n]+?)\s*\u22c4\s*/;
const LEGACY_PREFIX = /^\s*\[\u23f3([^\]]+)\]\s*/i;
const SUFFIX = /\s*\[\u23f3([^\]]+)\]\s*$/i;
const PAUSED_MARK = /\s*\[PAUSED\]$/;

export function stripSuffix(content: string): string {
  const without = content.replace(SUFFIX, "").trimEnd();
  return without.endsWith(".") ? without.slice(0, -1).trimEnd() : without;
}

export function stripTimer(content: string): string {
  return content.replace(PREFIX, "").replace(LEGACY_PREFIX, "").replace(SUFFIX, "");
}

export function normalizeBase(content: string): string {
  const without = stripTimer(content).trimEnd();
  return (without.endsWith(".") ? without.slice(0, -1) : without).trim();
}

export function parseSuffixMinutes(content: string): number | undefined {
  const match = content.match(SUFFIX);
  if (match === null) return undefined;
  return parseDuration(match[1]);
}

export function parseElapsedMinutes(content: string): number | undefined {
  const match = content.match(PREFIX) ?? content.match(LEGACY_PREFIX) ?? content.match(SUFFIX);
  if (match === null) return undefined;
  return parseDuration(match[1].replace(PAUSED_MARK, ""));
}

export function isPaused(content: string): boolean {
  const timer = content.match(PREFIX)?.[1];
  return timer !== undefined && PAUSED_MARK.test(timer);
}

export function parseDuration(value: string): number | undefined {
  const tokens = value.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") return undefined;
  let total = 0;
  for (const token of tokens) {
    const match = token.match(/^(\d+)([dhm])$/i);
    if (match === null) return undefined;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isSafeInteger(amount)) return undefined;
    if (unit === "d") total += amount * 1440;
    else if (unit === "h") total += amount * 60;
    else total += amount;
  }
  return total;
}

export function formatDuration(totalMinutes: number): string {
  const minutes = Math.max(0, Math.floor(totalMinutes));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  return parts.length > 0 ? parts.join(" ") : "0m";
}

export function formatTodoContent(base: string, totalMinutes: number, paused = false): string {
  const normalized = normalizeBase(base);
  return `\u23f3${formatDuration(totalMinutes)}${paused ? " [PAUSED]" : ""} \u22c4 ${normalized}`;
}

export function isFrozenStatus(status: string): boolean {
  return status === "completed" || status === "cancelled";
}
