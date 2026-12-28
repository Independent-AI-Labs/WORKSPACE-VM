// Minimal OpenAI-compatible chat client for the moderator. It depends only on
// the platform fetch: the installed plugin must never load code from a source
// checkout or any path outside its own release directory.

export interface ChatToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ChatResult {
  text: string;
  toolCalls: ChatToolCall[];
}

export interface ChatRequest {
  baseURL: string;
  headers: Record<string, string>;
  apiKey: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

const MAX_RETRIES = 2;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;
const ERROR_BODY_LIMIT = 500;
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 503, 504, 529]);

export async function completeChat(request: ChatRequest): Promise<ChatResult> {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "text/event-stream");
  if (request.apiKey.length > 0) headers.set("authorization", `Bearer ${request.apiKey}`);
  const url = `${request.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const body = JSON.stringify({ ...request.body, stream: true, stream_options: { include_usage: true } });
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, { method: "POST", headers, body, signal: request.signal });
    if (response.ok) return parseChatStream(await response.text());
    const detail = redact(await response.text(), request.apiKey);
    if (!RETRYABLE_STATUS.has(response.status) || attempt >= MAX_RETRIES) {
      const suffix = detail.length > 0 ? `: ${detail.slice(0, ERROR_BODY_LIMIT)}` : "";
      throw new Error(`Provider request failed with HTTP ${response.status}${suffix}`);
    }
    await sleep(retryDelay(response.headers, attempt), request.signal);
  }
}

export function parseChatStream(stream: string): ChatResult {
  const pending = new Map<number, PendingToolCall>();
  let text = "";
  let finished = false;
  for (const data of sseData(stream)) {
    if (data === "[DONE]") continue;
    const event = parseObject(data, "Provider stream event is not a JSON object");
    if (event.error !== undefined && event.error !== null) {
      throw new Error(`Provider stream failed: ${JSON.stringify(event.error).slice(0, ERROR_BODY_LIMIT)}`);
    }
    const choice = Array.isArray(event.choices) ? asRecord(event.choices[0]) : undefined;
    if (choice === undefined) continue;
    const delta = asRecord(choice.delta);
    if (typeof delta?.content === "string") text += delta.content;
    if (Array.isArray(delta?.tool_calls)) {
      for (const part of delta.tool_calls) appendToolCall(pending, asRecord(part));
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) finished = true;
  }
  if (!finished) throw new Error("Provider stream ended without a finish reason");
  return { text, toolCalls: [...pending.values()].map(finishToolCall) };
}

function appendToolCall(pending: Map<number, PendingToolCall>, part: Record<string, unknown> | undefined): void {
  if (part === undefined || typeof part.index !== "number") {
    throw new Error("Provider tool call delta is missing its index");
  }
  const fn = asRecord(part.function);
  const current = pending.get(part.index);
  const id = nonEmpty(part.id) ?? current?.id;
  const name = nonEmpty(fn?.name) ?? current?.name;
  if (id === undefined || name === undefined) throw new Error("Provider tool call delta is missing id or name");
  const chunk = typeof fn?.arguments === "string" ? fn.arguments : "";
  pending.set(part.index, { id, name, arguments: `${current?.arguments ?? ""}${chunk}` });
}

function finishToolCall(call: PendingToolCall): ChatToolCall {
  const raw = call.arguments.length > 0 ? call.arguments : "{}";
  try {
    return { id: call.id, name: call.name, input: JSON.parse(raw) as unknown };
  } catch (error) {
    throw new Error(`Provider sent invalid JSON input for tool call ${call.name}`, { cause: error });
  }
}

function sseData(stream: string): string[] {
  return stream
    .split(/\r?\n\r?\n/)
    .map((block) => block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n"))
    .filter((data) => data.length > 0);
}

function parseObject(raw: string, message: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  const record = asRecord(value);
  if (record === undefined) throw new Error(message);
  return record;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function redact(body: string, apiKey: string): string {
  return apiKey.length > 0 ? body.split(apiKey).join("<redacted>") : body;
}

function retryDelay(headers: Headers, attempt: number): number {
  const seconds = Number(headers.get("retry-after") ?? Number.NaN);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : BASE_DELAY_MS * 2 ** attempt;
  return Math.min(Math.max(0, delay), MAX_DELAY_MS);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
