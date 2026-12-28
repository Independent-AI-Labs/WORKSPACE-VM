import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChatStream } from "../src/chat-client.ts";
import { generateToolsWithLLM, generateWithLLM, type GenerateCall } from "../src/generate.ts";

interface Seen { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }

const SCHEMA = { type: "object", properties: {}, required: [], additionalProperties: false } as const;
const CALL: GenerateCall = {
  providerID: "p", modelID: "m", system: "sys", prompt: "hi", toolName: "verdict",
  inputSchema: SCHEMA, sessionID: "ses_1", reasoningEffort: "low",
};

function sse(...events: unknown[]): string {
  return [...events.map((event) => `data: ${JSON.stringify(event)}\n\n`), "data: [DONE]\n\n"].join("");
}

function toolDelta(delta: Record<string, unknown>): unknown {
  return { choices: [{ delta: { tool_calls: [delta] }, finish_reason: null }] };
}

const FINISH = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
const VERDICT = sse(
  { choices: [{ delta: { content: "ok" } }] },
  toolDelta({ index: 0, id: "c1", function: { name: "verdict", arguments: "{\"a\"" } }),
  toolDelta({ index: 0, function: { arguments: ":1}" } }),
  FINISH,
  { choices: [], usage: { prompt_tokens: 1 } },
);

async function withGateway(
  reply: (response: ServerResponse, count: number) => void,
  run: (seen: Seen[]) => Promise<void>,
  key = "secret-key",
): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += String(chunk); });
    request.on("end", () => {
      seen.push({ url: request.url ?? "", headers: request.headers, body: JSON.parse(raw) as Record<string, unknown> });
      reply(response, seen.length);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const root = await mkdtemp(join(tmpdir(), "moderator-chat-"));
  const saved = { config: process.env.XDG_CONFIG_HOME, data: process.env.XDG_DATA_HOME, workspace: process.env.WORKSPACE_ROOT };
  try {
    await mkdir(join(root, "opencode"));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
    await writeFile(join(root, "opencode", "opencode.jsonc"), JSON.stringify({
      provider: { p: { options: { baseURL, headers: { "X-User-ID": "agent" } } } },
    }));
    await writeFile(join(root, "opencode", "auth.json"), JSON.stringify({ p: { key } }));
    process.env.XDG_CONFIG_HOME = root;
    process.env.XDG_DATA_HOME = root;
    delete process.env.WORKSPACE_ROOT;
    await run(seen);
  } finally {
    restore("XDG_CONFIG_HOME", saved.config);
    restore("XDG_DATA_HOME", saved.data);
    restore("WORKSPACE_ROOT", saved.workspace);
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await rm(root, { recursive: true, force: true });
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("classifier call sends the chat request and assembles the streamed tool call", async () => {
  await withGateway((response) => { response.end(VERDICT); }, async (seen) => {
    assert.deepEqual(await generateWithLLM(CALL), { toolInput: { a: 1 }, text: "ok" });
    const request = seen[0];
    assert.equal(request?.url, "/v1/chat/completions");
    assert.equal(request?.headers.authorization, "Bearer secret-key");
    assert.equal(request?.headers["x-user-id"], "agent");
    assert.equal(request?.headers["x-gateway-purpose"], "moderation");
    assert.equal(request?.headers["x-opencode-session"], "ses_1");
    assert.deepEqual(request?.body, {
      model: "m",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "verdict", description: "Return the moderator verdict with no prose.", parameters: SCHEMA } }],
      tool_choice: "required",
      temperature: 0,
      reasoning_effort: "low",
      stream: true,
      stream_options: { include_usage: true },
    });
  });
});

test("an empty key sends no authorization header", async () => {
  await withGateway((response) => { response.end(VERDICT); }, async (seen) => {
    await generateWithLLM(CALL);
    assert.equal(seen[0]?.headers.authorization, undefined);
  }, "");
});

test("alignment history keeps tool calls and tool results", async () => {
  await withGateway((response) => { response.end(VERDICT); }, async (seen) => {
    const result = await generateToolsWithLLM({
      providerID: "p", modelID: "m", system: "sys", sessionID: "ses_1", reasoningEffort: "low",
      tools: [{ name: "read", description: "Read", inputSchema: SCHEMA }],
      messages: [
        { role: "user", text: "go" },
        { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "read", input: { path: "x" } }] },
        { role: "tool", id: "t1", name: "read", result: "body", resultType: "text" },
      ],
    });
    assert.deepEqual(result.toolCalls, [{ id: "c1", name: "verdict", input: { a: 1 } }]);
    assert.equal(seen[0]?.body.tool_choice, "auto");
    assert.deepEqual(seen[0]?.body.messages, [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }] },
      { role: "tool", tool_call_id: "t1", content: "body" },
    ]);
  });
});

test("HTTP errors report status and body without leaking the key", async () => {
  await withGateway((response) => { response.writeHead(400).end("bad secret-key"); }, async (seen) => {
    await assert.rejects(generateWithLLM(CALL), /^Error: Provider request failed with HTTP 400: bad <redacted>$/);
    assert.equal(seen.length, 1);
  });
});

test("overload responses are retried twice at most", async () => {
  await withGateway((response, count) => {
    if (count === 1) response.writeHead(503, { "retry-after": "0" }).end();
    else response.end(VERDICT);
  }, async (seen) => {
    await generateWithLLM(CALL);
    assert.equal(seen.length, 2);
  });
  await withGateway((response) => { response.writeHead(429, { "retry-after": "0" }).end(); }, async (seen) => {
    await assert.rejects(generateWithLLM(CALL), /HTTP 429/);
    assert.equal(seen.length, 3);
  });
});

test("abort cancels an in-flight request", async () => {
  const controller = new AbortController();
  await withGateway(() => { controller.abort(); }, async () => {
    await assert.rejects(generateWithLLM({ ...CALL, signal: controller.signal }), /moderator classification was cancelled/);
  });
});

test("malformed streams are rejected", () => {
  assert.throws(() => parseChatStream("data: nope\n\n"), /not a JSON object/);
  assert.throws(() => parseChatStream(sse({ error: { message: "boom" } })), /Provider stream failed: .*boom/);
  assert.throws(() => parseChatStream(sse({ choices: [{ delta: { content: "cut" } }] })), /without a finish reason/);
  assert.throws(() => parseChatStream(sse(toolDelta({ index: 0, function: { arguments: "{}" } }), FINISH)), /missing id or name/);
  assert.throws(() => parseChatStream(sse(toolDelta({ index: 0, id: "c", function: { name: "v", arguments: "{" } }), FINISH)), /invalid JSON input for tool call v/);
});

test("CRLF streams parse", () => {
  assert.equal(parseChatStream(sse({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }).replaceAll("\n", "\r\n")).text, "hi");
});

test("moderator source loads no code from outside the package", async () => {
  const root = join(process.cwd(), "src");
  for (const file of await readdir(root)) {
    const source = await readFile(join(root, file), "utf8");
    assert.doesNotMatch(source, /projects\/(?:TOOLS\/)?opencode|packages\/llm|createRequire|pathToFileURL/, file);
  }
});
