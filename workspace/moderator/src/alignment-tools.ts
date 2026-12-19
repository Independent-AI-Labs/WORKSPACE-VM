import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GenerateToolDefinition } from "./generate.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const EXA_URL = "https://mcp.exa.ai/mcp";

export const ALIGNMENT_TOOL_DEFINITIONS: readonly GenerateToolDefinition[] = [
  {
    name: "read",
    description: "Read a text file inside the session working directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the session working directory." },
        offset: { type: "integer", minimum: 1, description: "First 1-based line to return." },
        limit: { type: "integer", minimum: 1, maximum: 400, description: "Maximum lines to return." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "glob",
    description: "List files matching a glob inside the session working directory.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern such as **/*.ts." },
        path: { type: "string", description: "Directory relative to the session working directory." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "grep",
    description: "Search text files inside the session working directory with a regular expression.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search." },
        path: { type: "string", description: "File or directory relative to the session working directory." },
        glob: { type: "string", description: "Optional glob filter for files." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "webfetch",
    description: "Fetch an HTTP or HTTPS URL and return bounded text.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "HTTP or HTTPS URL." },
        format: { type: "string", enum: ["text", "markdown"], description: "Requested output format." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "websearch",
    description: "Search the web and return relevant result text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        numResults: { type: "integer", minimum: 1, maximum: 10, description: "Number of results." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

export interface AlignmentToolContext {
  root: string;
  fetchImpl?: typeof fetch;
  config?: ModeratorConfig;
}

export async function executeAlignmentTool(name: string, rawInput: unknown, context: AlignmentToolContext): Promise<string> {
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) {
    throw new Error(`alignment tool '${name}' requires an object input`);
  }
  const input = rawInput as Record<string, unknown>;
  const config = context.config ?? DEFAULT_MODERATOR_CONFIG;
  if (name === "read") return readTool(input, context.root, config);
  if (name === "glob") return globTool(input, context.root, config);
  if (name === "grep") return grepTool(input, context.root, config);
  if (name === "webfetch") return webFetchTool(input, context.fetchImpl ?? fetch, config);
  if (name === "websearch") return webSearchTool(input, context.fetchImpl ?? fetch, config);
  throw new Error(`alignment tool is unknown: ${name}`);
}

async function readTool(input: Record<string, unknown>, root: string, config: ModeratorConfig): Promise<string> {
  const requested = requireString(input, "path");
  const offset = optionalInteger(input, "offset", 1, 1, 1_000_000);
  const limit = optionalInteger(input, "limit", 200, 1, 400);
  const path = await resolveExistingInside(root, requested);
  const info = await stat(path);
  if (!info.isFile()) throw new Error("read path is not a file");
  const text = await readFile(path, "utf8");
  if (text.includes("\u0000")) throw new Error("read path is not a text file");
  const lines = text.split("\n");
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  const numbered = selected.map((line, index) => `${offset + index}: ${line}`).join("\n");
  return boundOutput(numbered, config.alignmentTools.maxOutputChars);
}

async function globTool(input: Record<string, unknown>, root: string, config: ModeratorConfig): Promise<string> {
  const pattern = requireString(input, "pattern");
  const requestedPath = typeof input.path === "string" && input.path.length > 0 ? input.path : ".";
  const base = await resolveExistingInside(root, requestedPath);
  const info = await stat(base);
  const matcher = globMatcher(pattern);
  if (info.isFile()) {
    const rel = relative(await realpath(root), base).split(sep).join("/");
    return matcher.test(rel) ? rel : "No paths matched.";
  }
  const realRoot = await realpath(root);
  const files = await walkFiles(base, realRoot);
  const relativeFiles = files.map((file) => relative(realRoot, file).split(sep).join("/"));
  const matches = relativeFiles.filter((file) => matcher.test(file)).slice(0, config.alignmentTools.maxGlobResults);
  if (matches.length === 0) return "No paths matched.";
  return boundOutput(matches.join("\n"), config.alignmentTools.maxOutputChars);
}

async function grepTool(input: Record<string, unknown>, root: string, config: ModeratorConfig): Promise<string> {
  const patternText = requireString(input, "pattern");
  let expression: RegExp;
  try {
    expression = new RegExp(patternText);
  } catch (error) {
    throw new Error(`grep pattern is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const requestedPath = typeof input.path === "string" && input.path.length > 0 ? input.path : ".";
  const base = await resolveExistingInside(root, requestedPath);
  const info = await stat(base);
  const realRoot = await realpath(root);
  const globText = typeof input.glob === "string" && input.glob.length > 0 ? input.glob : undefined;
  const matcher = globText === undefined ? undefined : globMatcher(globText);
  const files = info.isFile() ? [base] : await walkFiles(base, realRoot);
  const matches: string[] = [];
  for (const file of files) {
    const rel = relative(realRoot, file).split(sep).join("/");
    if (matcher !== undefined && !matcher.test(info.isFile() ? rel.split("/").at(-1) ?? rel : rel)) continue;
    const fileInfo = await stat(file);
    if (fileInfo.size > config.alignmentTools.maxGrepFileBytes) continue;
    const text = await readFile(file, "utf8");
    if (text.includes("\u0000")) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (!expression.test(lines[index])) continue;
      matches.push(`${rel}:${index + 1}: ${lines[index].slice(0, 400)}`);
      if (matches.length >= config.alignmentTools.maxGrepMatches) return boundOutput(matches.join("\n"), config.alignmentTools.maxOutputChars);
    }
  }
  return matches.length === 0 ? "No matches." : boundOutput(matches.join("\n"), config.alignmentTools.maxOutputChars);
}

async function webFetchTool(input: Record<string, unknown>, fetchImpl: typeof fetch, config: ModeratorConfig): Promise<string> {
  const rawUrl = requireString(input, "url");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("webfetch url is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("webfetch only supports http and https");
  const response = await fetchImpl(url, {
    headers: { Accept: "text/html, text/plain, application/json, application/xml;q=0.9, */*;q=0.1", "User-Agent": "opencode-task-alignment" },
    signal: AbortSignal.timeout(config.alignmentTools.webFetchTimeoutMs),
  });
  if (!response.ok) throw new Error(`webfetch failed with HTTP ${response.status}`);
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const text = contentType.includes("html") ? htmlToText(body) : body;
  return boundOutput(text.trim(), config.alignmentTools.maxOutputChars);
}

async function webSearchTool(input: Record<string, unknown>, fetchImpl: typeof fetch, config: ModeratorConfig): Promise<string> {
  const query = requireString(input, "query");
  const numResults = optionalInteger(input, "numResults", 8, 1, 10);
  const key = process.env.EXA_API_KEY;
  const url = typeof key === "string" && key.length > 0
    ? `${EXA_URL}?exaApiKey=${encodeURIComponent(key)}`
    : EXA_URL;
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "web_search_exa",
      arguments: { query, type: "auto", numResults, contextMaxCharacters: 10000 },
    },
  };
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": "opencode-task-alignment" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.alignmentTools.webSearchTimeoutMs),
  });
  if (!response.ok) throw new Error(`websearch failed with HTTP ${response.status}`);
  const text = extractSearchText(await response.text());
  return boundOutput(text ?? `No search results found for query: ${query}`, config.alignmentTools.maxOutputChars);
}

function extractSearchText(body: string): string | undefined {
  const direct = parseSearchPayload(body.trim());
  if (direct !== undefined) return direct;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const parsed = parseSearchPayload(line.slice(6).trim());
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function parseSearchPayload(payload: string): string | undefined {
  if (!payload.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch (error) {
    console.error("moderator search payload is not valid JSON:", error);
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const result = (parsed as { result?: unknown }).result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text === "string" && text.length > 0) return text;
  }
  return undefined;
}

async function resolveExistingInside(root: string, requested: string): Promise<string> {
  const base = await realpath(root);
  const target = resolve(base, requested);
  assertContained(base, target);
  const real = await realpath(target);
  assertContained(base, real);
  return real;
}

function assertContained(base: string, target: string): void {
  const rel = relative(base, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("alignment path escapes the session working directory");
  }
}

async function walkFiles(directory: string, root: string): Promise<string[]> {
  const result: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      result.push(...await walkFiles(full, root));
      continue;
    }
    if (!entry.isFile()) continue;
    const real = await realpath(full);
    assertContained(root, real);
    result.push(real);
  }
  return result;
}

function globMatcher(pattern: string): RegExp {
  let output = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        output += "(?:.*/)?";
      } else {
        output += ".*";
      }
      continue;
    }
    if (char === "*") {
      output += "[^/]*";
      continue;
    }
    if (char === "?") {
      output += "[^/]";
      continue;
    }
    output += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${output}$`);
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`alignment tool requires non-empty '${key}'`);
  return value;
}

function optionalInteger(input: Record<string, unknown>, key: string, defaultValue: number, min: number, max: number): number {
  const value = input[key];
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`alignment tool field '${key}' must be an integer from ${min} to ${max}`);
  }
  return value;
}

function boundOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated]`;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ");
}
