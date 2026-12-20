import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModeratorAdapter, type ModeratorClient, type OpenCodeEvent } from "./adapter.ts";
import { guardTodoWrite } from "./alignment-hook.ts";
import { appendDecision, sessionDirectory } from "./audit.ts";
import { requireData } from "./client-read.ts";
import type { GenerateFn, GenerateToolsFn } from "./generate.ts";
import { DEFAULT_GOALS_ROOT, formatGoals, loadGoalChain } from "./goals.ts";
import { DEFAULT_MODERATOR_CONFIG, readModeratorConfig, type ModeratorConfig } from "./moderator-config.ts";
import type { ModelSelector } from "./model-select.ts";
import type { PathRequest } from "./path-access.ts";
import { queuePathAccess } from "./path-batch.ts";
import { rulingText } from "./prompt.ts";
import { moderatorPromptBody, moderatorTextPart } from "./prompt-identity.ts";
import { loadSessionView } from "./session-data.ts";
import { injectUserNote, readUserNote, type MessagesTransformOutput, type TransformMessage } from "./user-note.ts";

export interface ModeratorInput {
  client: ModeratorClient;
  generate?: GenerateFn;
  generateTools?: GenerateToolsFn;
  goalsRoot?: string;
  fetchImpl?: typeof fetch;
}

interface ModeratorOptions {
  userNote?: unknown;
}

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

export function userNotePath(options: ModeratorOptions): string {
  const configured = options.userNote;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new Error("moderator requires a non-empty 'userNote' file path");
  }
  return isAbsolute(configured) ? configured : join(moduleDirectory, configured);
}

async function readOptionsFile(): Promise<ModeratorOptions> {
  const path = join(moduleDirectory, "options.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new Error(`moderator options.json is missing: ${path}; run make install-moderator`);
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`moderator options.json is not a mapping: ${path}`);
  }
  return parsed as ModeratorOptions;
}

export interface ModeratorHooks {
  event: (incoming: { event?: { type: string; properties?: Record<string, unknown> }; type?: string; properties?: Record<string, unknown> }) => Promise<void>;
  "experimental.chat.messages.transform": (incoming: Record<string, never>, output: MessagesTransformOutput) => Promise<void>;
  "experimental.session.compacting": (input: { sessionID?: string }) => Promise<void>;
  "experimental.compaction.autocontinue": (input: { sessionID?: string }) => Promise<void>;
  "tool.execute.before": (input: { tool: string; sessionID: string; callID: string }, output: { args: Record<string, unknown> }) => Promise<void>;
}

export function buildHooks(input: ModeratorInput, note: string | undefined, models: readonly ModelSelector[], config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG): ModeratorHooks {
  const effective = { ...config, models: [...models] };
  return hooksFromAdapter(createModeratorAdapter(input, models, effective), note, input, effective);
}

function hooksFromAdapter(adapter: ReturnType<typeof createModeratorAdapter>, note: string | undefined, input: ModeratorInput, config: ModeratorConfig): ModeratorHooks {
  const pathRequests = new Map<string, { sessionID: string; patterns: readonly string[]; auto: boolean }>();
  return {
    event: async (incoming) => {
      const event = incoming.event ?? incoming;
      if (event.type === undefined) return;
      if (event.type === "permission.asked") {
        const request = (event.properties ?? {}) as PathRequest;
        if (request.permission === "external_directory") {
          if (typeof request.id === "string" && typeof request.sessionID === "string") {
            pathRequests.set(request.id, { sessionID: request.sessionID, patterns: [...(request.patterns ?? [])], auto: false });
          }
          queuePathAccess({
            client: input.client,
            request,
            selectors: config.models,
            generate: input.generate,
            goalsRoot: input.goalsRoot ?? DEFAULT_GOALS_ROOT,
            config,
            onAutoApprove: (permissionIDs) => {
              for (const permissionID of permissionIDs) {
                const entry = pathRequests.get(permissionID);
                if (entry !== undefined) entry.auto = true;
              }
            },
          });
        }
      }
      if (event.type === "permission.replied") {
        await handlePermissionReplied(input.client, event.properties ?? {}, pathRequests);
      }
      adapter.event({ type: event.type, properties: event.properties as OpenCodeEvent["properties"] });
    },
    "experimental.chat.messages.transform": async (_incoming, output) => {
      if (note !== undefined) injectUserNote(note, output.messages);
      await injectGoalReminders(input.client, input.goalsRoot ?? DEFAULT_GOALS_ROOT, output.messages, config.limits.goalBytes);
    },
    "experimental.session.compacting": adapter["experimental.session.compacting"],
    "experimental.compaction.autocontinue": adapter["experimental.compaction.autocontinue"],
    "tool.execute.before": async (hookInput, output) => {
      if (hookInput.tool !== "todowrite") return;
      await guardTodoWrite({
        client: input.client,
        sessionID: hookInput.sessionID,
        args: output.args,
        selectors: config.models,
        generateTools: input.generateTools,
        goalsRoot: input.goalsRoot ?? DEFAULT_GOALS_ROOT,
        fetchImpl: input.fetchImpl,
        config,
      });
    },
  };
}

async function handlePermissionReplied(
  client: ModeratorClient,
  properties: Record<string, unknown>,
  pathRequests: Map<string, { sessionID: string; patterns: readonly string[]; auto: boolean }>,
): Promise<void> {
  const requestID = properties.requestID;
  if (typeof requestID !== "string") return;
  const entry = pathRequests.get(requestID);
  if (entry === undefined) return;
  pathRequests.delete(requestID);
  if (entry.auto) return;
  const reply = properties.reply;
  if (reply !== "once" && reply !== "always") return;
  await recordManualPathApproval(client, entry.sessionID, requestID, entry.patterns, reply);
}

async function recordManualPathApproval(
  client: ModeratorClient,
  sessionID: string,
  requestID: string,
  patterns: readonly string[],
  reply: "once" | "always",
): Promise<void> {
  const view = await loadSessionView(client, sessionID);
  const line = `✅ Automated Moderation: path access approved by user; approved ${patterns.length} pattern(s).`;
  const body = moderatorPromptBody(view.identity, {
    noReply: true,
    parts: [moderatorTextPart(rulingText(line, ""), "path-access")],
  });
  await client.session.prompt({ path: { id: sessionID }, body });
  await appendDecision(sessionDirectory(sessionID), {
    timestamp: new Date().toISOString(),
    schemaVersion: 1,
    sessionID,
    assistantID: null,
    event: "PERMISSION_REPLIED",
    decision: "path-access-user-approved",
    reason: "user approved path access",
    previousPhase: "IDLE",
    nextPhase: "IDLE",
    ignored: false,
    verdict: null,
    capture: { selector: "user", patterns, permissionIDs: [requestID], approvedIDs: [requestID], reply },
    error: null,
    effects: [],
    effectResults: [],
    previousState: null,
    stateSnapshot: null,
  });
}

async function injectGoalReminders(client: ModeratorClient, root: string, messages: readonly TransformMessage[], maxGoalBytes: number): Promise<void> {
  const cache = new Map<string, string>();
  for (const message of messages) {
    if (message.info.role !== "user") continue;
    const sessionID = message.info.sessionID;
    if (typeof sessionID !== "string" || sessionID.length === 0) {
      throw new Error("moderator reminder message has no session id");
    }
    let goalsText = cache.get(sessionID);
    if (goalsText === undefined) {
      const session = requireData(await client.session.get({ path: { id: sessionID } }), "moderator session.get");
      const directory = session.directory;
      if (typeof directory !== "string" || directory.length === 0) {
        throw new Error(`moderator session '${sessionID}' has no working directory`);
      }
      goalsText = formatGoals(await loadGoalChain(root, sessionID, directory, maxGoalBytes));
      cache.set(sessionID, goalsText);
    }
    if (goalsText.length > 0) {
      message.parts.push({ type: "text", text: `Moderator (goals): ${goalsText}`, synthetic: true });
    }
  }
}

export interface ReplayRequest {
  sessionID: string;
  force: boolean;
}

export function consumeReplayRequest(env: NodeJS.ProcessEnv): ReplayRequest | null {
  const enabled = env.AGENTCI_RUN_MOD === "1";
  const sessionID = env.AGENTCI_RUN_MOD_SESSION;
  const force = env.AGENTCI_RUN_MOD_FORCE === "1";
  delete env.AGENTCI_RUN_MOD;
  delete env.AGENTCI_RUN_MOD_SESSION;
  delete env.AGENTCI_RUN_MOD_FORCE;
  if (!enabled) return null;
  if (typeof sessionID !== "string" || sessionID.length === 0) {
    throw new Error("AGENTCI_RUN_MOD_SESSION must name a session when AGENTCI_RUN_MOD=1");
  }
  return { sessionID, force };
}

export default {
  id: "moderator-server",
  server: async (input: ModeratorInput, options: ModeratorOptions = {}) => {
    const replayRequest = consumeReplayRequest(process.env);
    const fileOptions = await readOptionsFile();
    const configuredNote = options.userNote ?? fileOptions.userNote;
    const config = await readModeratorConfig();
    const note = configuredNote === undefined ? undefined : await readUserNote(userNotePath({ userNote: configuredNote }), config.limits.userNoteBytes);
    const adapter = createModeratorAdapter(input, config.models, config);
    if (replayRequest !== null) {
      adapter.replay(replayRequest.sessionID, replayRequest.force).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
    return hooksFromAdapter(adapter, note, input, config);
  },
};