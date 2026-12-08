import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModeratorAdapter, type ModeratorClient } from "./adapter.ts";
import type { GenerateFn } from "./generate.ts";
import { readModels, type ModelSelector } from "./model-select.ts";
import { moderatePathAccess, type PathRequest } from "./path-access.ts";
import { injectUserNote, readUserNote, type MessagesTransformOutput } from "./user-note.ts";

export interface ModeratorInput {
  client: ModeratorClient;
  generate?: GenerateFn;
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
  event: (incoming: { event?: { type: string; properties?: Record<string, unknown> }; type?: string; properties?: Record<string, unknown> }) => void;
  "experimental.chat.messages.transform": (incoming: Record<string, never>, output: MessagesTransformOutput) => Promise<void>;
  "experimental.session.compacting": (input: { sessionID?: string }) => Promise<void>;
  "experimental.compaction.autocontinue": (input: { sessionID?: string }) => Promise<void>;
}

export function buildHooks(input: ModeratorInput, note: string | undefined, models: readonly ModelSelector[]): ModeratorHooks {
  return hooksFromAdapter(createModeratorAdapter(input, models), note, input, models);
}

function hooksFromAdapter(adapter: ReturnType<typeof createModeratorAdapter>, note: string | undefined, input: ModeratorInput, models: readonly ModelSelector[]): ModeratorHooks {
  return {
    event: (incoming) => {
      const event = incoming.event ?? incoming;
      if (event.type === undefined) return;
      if (event.type === "permission.asked") {
        const request = (event.properties ?? {}) as PathRequest;
        if (request.permission === "external_directory") {
          moderatePathAccess({ client: input.client, request, selectors: models, generate: input.generate }).catch((error: unknown) => {
            console.error(`moderator path access error: ${String(error)}`);
          });
        }
      }
      adapter.event({ type: event.type, properties: event.properties as { sessionID?: string; status?: { type?: string } } });
    },
    "experimental.chat.messages.transform": async (_incoming, output) => {
      if (note !== undefined) injectUserNote(note, output.messages);
    },
    "experimental.session.compacting": adapter["experimental.session.compacting"],
    "experimental.compaction.autocontinue": adapter["experimental.compaction.autocontinue"],
  };
}

export default {
  id: "moderator-server",
  server: async (input: ModeratorInput, options: ModeratorOptions = {}) => {
    const fileOptions = await readOptionsFile();
    const configuredNote = options.userNote ?? fileOptions.userNote;
    const note = configuredNote === undefined ? undefined : await readUserNote(userNotePath({ userNote: configuredNote }));
    const models = await readModels();
    const adapter = createModeratorAdapter(input, models);
    const replayID = process.env.AGENTCI_RUN_MOD === "1" ? process.env.AGENTCI_RUN_MOD_SESSION : undefined;
    if (replayID !== undefined && replayID.length > 0) {
      adapter.replay(replayID, process.env.AGENTCI_RUN_MOD_FORCE === "1").catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
    return hooksFromAdapter(adapter, note, input, models);
  },
};