import { readFile } from "node:fs/promises";
import { DEFAULT_MODERATOR_CONFIG } from "./moderator-config.ts";

const LABEL = "Moderator (user-note):";
const MAX_NOTE_BYTES = DEFAULT_MODERATOR_CONFIG.limits.userNoteBytes;

export interface TransformMessage {
  info: { role: unknown; sessionID?: unknown };
  parts: unknown[];
}

export interface MessagesTransformOutput {
  messages: TransformMessage[];
}

export async function readUserNote(path: string, maxBytes: number = MAX_NOTE_BYTES): Promise<string> {
  const content = await readFile(path, "utf8");
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    throw new Error(`moderator user note exceeds ${maxBytes} bytes: ${path}`);
  }
  return content;
}

export function injectUserNote(text: string, messages: readonly TransformMessage[]): void {
  const note = `${LABEL} ${text}`;
  for (const message of messages) {
    if (message.info.role !== "user") continue;
    message.parts.push({ type: "text", text: note, synthetic: true });
  }
}