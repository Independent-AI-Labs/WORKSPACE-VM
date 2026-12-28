import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { completeChat, type ChatResult } from "./chat-client.ts";
import { readOpenCodeConfig } from "./config.ts";
import type { ReasoningEffort } from "./moderator-config.ts";

export interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required: readonly string[];
  additionalProperties: boolean;
}

export interface GenerateCall {
  providerID: string;
  modelID: string;
  system: string;
  prompt: string;
  toolName: string;
  inputSchema: ToolInputSchema;
  sessionID: string;
  reasoningEffort: ReasoningEffort;
  signal?: AbortSignal;
}

export interface GenerateResult {
  toolInput?: Record<string, unknown>;
  text?: string;
}

export type GenerateFn = (call: GenerateCall) => Promise<GenerateResult>;

export interface GenerateToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
}

export interface GenerateToolCall {
  id: string;
  name: string;
  input: unknown;
}

export type GenerateToolsMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: GenerateToolCall[] }
  | { role: "tool"; id: string; name: string; result: string; resultType: "text" | "error" };

export interface GenerateToolsCall {
  providerID: string;
  modelID: string;
  system: string;
  messages: readonly GenerateToolsMessage[];
  tools: readonly GenerateToolDefinition[];
  toolChoice?: "auto" | "required" | "none";
  sessionID: string;
  reasoningEffort: ReasoningEffort;
  signal?: AbortSignal;
}

export interface GenerateToolsResult {
  text: string;
  toolCalls: GenerateToolCall[];
}

export type GenerateToolsFn = (call: GenerateToolsCall) => Promise<GenerateToolsResult>;

export const PURPOSE_HEADER = "x-gateway-purpose";
export const PURPOSE_MODERATION = "moderation";

export function classificationHeaders(
  routeHeaders: Record<string, string>,
  sessionID: string,
): Record<string, string> {
  return {
    ...routeHeaders,
    "x-opencode-session": sessionID,
    [PURPOSE_HEADER]: PURPOSE_MODERATION,
  };
}

export async function generateWithLLM(call: GenerateCall): Promise<GenerateResult> {
  const response = await send(call, "moderator classification was cancelled", {
    messages: [
      { role: "system", content: call.system },
      { role: "user", content: call.prompt },
    ],
    tools: [toWireTool({
      name: call.toolName,
      description: "Return the moderator verdict with no prose.",
      inputSchema: call.inputSchema,
    })],
    tool_choice: "required",
  });
  const input = response.toolCalls[0]?.input;
  return {
    toolInput: input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined,
    text: response.text,
  };
}

export async function generateToolsWithLLM(call: GenerateToolsCall): Promise<GenerateToolsResult> {
  return send(call, "moderator alignment was cancelled", {
    messages: [{ role: "system", content: call.system }, ...call.messages.map(toWireMessage)],
    tools: call.tools.map(toWireTool),
    tool_choice: call.toolChoice ?? "auto",
  });
}

async function send(
  call: GenerateCall | GenerateToolsCall,
  cancelled: string,
  body: Record<string, unknown>,
): Promise<ChatResult> {
  if (call.signal?.aborted === true) throw new Error(cancelled);
  const route = await providerRoute(call.providerID);
  const apiKey = await providerKey(call.providerID);
  try {
    return await completeChat({
      baseURL: route.baseURL,
      headers: classificationHeaders(route.headers, call.sessionID),
      apiKey,
      body: { model: call.modelID, ...body, temperature: 0, reasoning_effort: call.reasoningEffort },
      signal: call.signal,
    });
  } catch (error) {
    if (call.signal?.aborted) throw new Error(cancelled, { cause: error });
    throw error;
  }
}

function toWireTool(tool: GenerateToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  };
}

function toWireMessage(message: GenerateToolsMessage): Record<string, unknown> {
  if (message.role === "user") return { role: "user", content: message.text };
  if (message.role === "tool") return { role: "tool", tool_call_id: message.id, content: message.result };
  const toolCalls = message.toolCalls.map((toolCall) => ({
    id: toolCall.id,
    type: "function",
    function: { name: toolCall.name, arguments: JSON.stringify(toolCall.input) },
  }));
  return {
    role: "assistant",
    content: message.text.length > 0 ? message.text : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

async function providerRoute(providerID: string): Promise<{ baseURL: string; headers: Record<string, string> }> {
  const config = await readOpenCodeConfig();
  const providers = config.provider;
  if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
    throw new Error("opencode config has no provider block");
  }
  const provider = (providers as Record<string, unknown>)[providerID];
  if (typeof provider !== "object" || provider === null || Array.isArray(provider)) {
    throw new Error(`moderator selector provider is missing: ${providerID}`);
  }
  const options = (provider as { options?: unknown }).options;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error(`moderator selector provider has no route: ${providerID}`);
  }
  const baseURL = (options as { baseURL?: unknown }).baseURL;
  if (typeof baseURL !== "string" || baseURL.length === 0) {
    throw new Error(`moderator selector provider has no baseURL: ${providerID}`);
  }
  const headers: Record<string, string> = {};
  const rawHeaders = (options as { headers?: unknown }).headers;
  if (typeof rawHeaders === "object" && rawHeaders !== null && !Array.isArray(rawHeaders)) {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  return { baseURL, headers };
}

async function providerKey(providerID: string): Promise<string> {
  const root = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.length > 0
    ? process.env.XDG_DATA_HOME
    : join(process.env.HOME ?? "", ".local", "share");
  const raw = await readFile(join(root, "opencode", "auth.json"), "utf8");
  const parsed = JSON.parse(raw) as Record<string, { key?: string }>;
  const key = parsed[providerID]?.key;
  if (typeof key !== "string") throw new Error(`moderator selector provider has no OpenCode auth entry: ${providerID}`);
  return key;
}
