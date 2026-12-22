import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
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
export function moderatorProviderOptions(effort: ReasoningEffort): { openai: { reasoningEffort: ReasoningEffort } } {
  return { openai: { reasoningEffort: effort } };
}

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

function llmRoot(): string {
  const workspaceRoot = process.env.WORKSPACE_ROOT;
  if (workspaceRoot === undefined || workspaceRoot.length === 0) {
    throw new Error("moderator requires WORKSPACE_ROOT to locate projects/opencode/packages/llm; export WORKSPACE_ROOT to the workspace root in the OpenCode environment");
  }
  return join(workspaceRoot, "projects/opencode/packages/llm");
}

export async function generateWithLLM(call: GenerateCall): Promise<GenerateResult> {
  if (call.signal?.aborted === true) throw new Error("moderator classification was cancelled");
  const route = await providerRoute(call.providerID);
  const api = await loadApi();
  const key = await providerKey(call.providerID);
  const routed = api.route.with({
    provider: call.providerID,
    endpoint: { baseURL: route.baseURL },
    auth: key.length > 0 ? api.bearer(key) : api.passthrough,
    headers: classificationHeaders(route.headers, call.sessionID),
  });
  const request = api.LLM.request({
    model: routed.model({ id: call.modelID, provider: call.providerID }),
    system: call.system,
    prompt: call.prompt,
    generation: { temperature: 0 },
    providerOptions: moderatorProviderOptions(call.reasoningEffort),
    tools: [{
      name: call.toolName,
      description: "Return the moderator verdict with no prose.",
      inputSchema: call.inputSchema,
    }],
    toolChoice: "required",
  });
  const response = await api.Effect.runPromise(
    api.LLMClient.generate(request).pipe(
      api.Effect.provide(api.LLMClient.layer),
      api.Effect.provide(api.RequestExecutor.fetchLayer),
    ),
  );
  const input = response.toolCalls[0]?.input;
  return {
    toolInput: input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined,
    text: response.text,
  };
}

export async function generateToolsWithLLM(call: GenerateToolsCall): Promise<GenerateToolsResult> {
  if (call.signal?.aborted === true) throw new Error("moderator alignment was cancelled");
  const route = await providerRoute(call.providerID);
  const api = await loadApi();
  const key = await providerKey(call.providerID);
  const routed = api.route.with({
    provider: call.providerID,
    endpoint: { baseURL: route.baseURL },
    auth: key.length > 0 ? api.bearer(key) : api.passthrough,
    headers: classificationHeaders(route.headers, call.sessionID),
  });
  const request = api.LLM.request({
    model: routed.model({ id: call.modelID, provider: call.providerID }),
    system: call.system,
    messages: call.messages.map((message) => toLlmMessage(api, message)),
    generation: { temperature: 0 },
    providerOptions: moderatorProviderOptions(call.reasoningEffort),
    tools: call.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    toolChoice: call.toolChoice ?? "auto",
  });
  const response = await api.Effect.runPromise(
    api.LLMClient.generate(request).pipe(
      api.Effect.provide(api.LLMClient.layer),
      api.Effect.provide(api.RequestExecutor.fetchLayer),
    ),
  );
  return {
    text: response.text,
    toolCalls: response.toolCalls.map((toolCall) => ({
      id: typeof toolCall.id === "string" ? toolCall.id : "",
      name: typeof toolCall.name === "string" ? toolCall.name : "",
      input: toolCall.input,
    })),
  };
}

function toLlmMessage(api: LlmApi, message: GenerateToolsMessage): unknown {
  if (message.role === "user") return api.Message.user(message.text);
  if (message.role === "assistant") {
    const content: unknown[] = [];
    if (message.text.length > 0) content.push({ type: "text", text: message.text });
    for (const toolCall of message.toolCalls) {
      content.push(api.ToolCallPart.make({ id: toolCall.id, name: toolCall.name, input: toolCall.input }));
    }
    return api.Message.assistant(content);
  }
  return api.Message.tool({
    id: message.id,
    name: message.name,
    result: message.result,
    resultType: message.resultType,
  });
}

interface LlmApi {
  Effect: { runPromise: (value: unknown) => Promise<LlmResponse>; provide: (layer: unknown) => unknown };
  LLM: { request: (input: Record<string, unknown>) => unknown };
  LLMClient: { generate: (request: unknown) => { pipe: (...args: unknown[]) => unknown }; layer: unknown };
  Message: {
    user: (content: string) => unknown;
    assistant: (content: unknown[]) => unknown;
    tool: (input: Record<string, unknown>) => unknown;
  };
  ToolCallPart: { make: (input: { id: string; name: string; input: unknown }) => unknown };
  bearer: (key: string) => unknown;
  passthrough: unknown;
  route: { with: (input: Record<string, unknown>) => { model: (input: { id: string; provider: string }) => unknown } };
  RequestExecutor: { fetchLayer: unknown };
}

async function loadApi(): Promise<LlmApi> {
  const root = llmRoot();
  const require = createRequire(join(root, "package.json"));
  const effect = await import(pathToFileURL(require.resolve("effect")).href);
  const llm = await import(pathToFileURL(join(root, "src/index.ts")).href);
  const compatible = await import(pathToFileURL(join(root, "src/protocols/openai-compatible-chat.ts")).href);
  const auth = await import(pathToFileURL(join(root, "src/route/auth.ts")).href);
  const executor = await import(pathToFileURL(join(root, "src/route/executor.ts")).href);
  return {
    Effect: effect.Effect,
    LLM: llm.LLM,
    LLMClient: llm.LLMClient,
    Message: llm.Message,
    ToolCallPart: llm.ToolCallPart,
    bearer: auth.bearer,
    passthrough: auth.passthrough,
    route: compatible.route,
    RequestExecutor: executor.RequestExecutor,
  };
}

interface LlmResponse {
  text: string;
  toolCalls: Array<{ id?: unknown; name?: unknown; input?: unknown }>;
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
