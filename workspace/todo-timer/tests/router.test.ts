import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { routerLink } from "../src/router.ts";

const CHANGES = [{ position: 0, before: "⏳0m ⋄ Task", after: "⏳1m ⋄ Task" }];

async function link(t: TestContext, status: number, type: string, reply: string) {
  const requests: { url?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    requests.push({ url: req.url, body });
    res.writeHead(status, { "content-type": type }).end(reply);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(path.join(tmpdir(), "todo-timer-"));
  t.after(async () => {
    server.close();
    await rm(directory, { recursive: true });
  });
  const registry = path.join(directory, "registry.json");
  await writeFile(registry, JSON.stringify({ entries: { "a.db": { port: (server.address() as AddressInfo).port } } }));
  const env = { OC_ROUTER_REGISTRY: registry, OC_ROUTER_SESSION: "s1", OPENCODE_DB: "a.db" };
  const found = routerLink("/work", env);
  assert.ok(found);
  return { requests, ...found };
}

test("sends the changes of a session to the router of its database", async (t) => {
  const { requests, save, sessionID } = await link(t, 200, "application/json", '{"saved":1}');
  await save(sessionID, CHANGES);
  assert.equal(requests[0]?.url, "/__oc/todo-times?session=s1&directory=%2Fwork");
  assert.deepEqual(JSON.parse(requests[0]?.body ?? ""), { changes: CHANGES });
});

test("a web page with status 200 is a failure", async (t) => {
  const { save } = await link(t, 200, "text/html", "<html></html>");
  await assert.rejects(save("s1", CHANGES), /not JSON/);
});

test("an error of the router is a failure", async (t) => {
  const { save } = await link(t, 500, "application/json", '{"error":"broken"}');
  await assert.rejects(save("s1", CHANGES), /HTTP 500.*broken/);
});

test("a server without its own session has no link", () => {
  assert.equal(routerLink("/work", { OPENCODE_DB: "a.db" }), undefined);
});
