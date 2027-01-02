import { readFile } from "node:fs/promises";
import type { SaveTimes } from "./plugin.ts";

const REQUEST_TIMEOUT_MS = 20_000;

export interface RouterLink {
  sessionID: string;
  save: SaveTimes;
}

/**
 * The session router sets these variables for the server of each session. Other servers have no
 * link: the router's shared server, which must not count the same minutes again, and OpenCode
 * without a router.
 */
export function routerLink(directory: string, env: NodeJS.ProcessEnv = process.env): RouterLink | undefined {
  const { OC_ROUTER_REGISTRY: registry, OC_ROUTER_SESSION: sessionID, OPENCODE_DB: db } = env;
  if (!registry || !sessionID || !db) return undefined;
  const save: SaveTimes = async (target, changes) => {
    const query = new URLSearchParams({ session: target, directory });
    // A new router can have another port, so the port is read every time.
    const response = await fetch(`http://127.0.0.1:${await routerPort(registry, db)}/__oc/todo-times?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const reply = await response.text();
    if (!response.ok) throw new Error(`router answered HTTP ${response.status}: ${reply}`);
    // OpenCode answers unknown requests with its web page and status 200.
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) throw new Error(`router answered with ${type || "no content type"}, not JSON`);
  };
  return { sessionID, save };
}

async function routerPort(registry: string, db: string): Promise<number> {
  const { entries } = JSON.parse(await readFile(registry, "utf8")) as { entries?: Record<string, { port?: unknown }> };
  const port = entries?.[db]?.port;
  if (typeof port !== "number") throw new Error(`no router for ${db} in ${registry}`);
  return port;
}
