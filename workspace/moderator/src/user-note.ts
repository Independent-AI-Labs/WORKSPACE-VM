import { readFile } from "node:fs/promises";

const LABEL = "Moderator (user-note):";
const MAX_NOTE_BYTES = 16384;

export interface TransformMessage {
  info: { role: unknown };
  parts: unknown[];
}

export interface MessagesTransformOutput {
  messages: TransformMessage[];
}

export async function readUserNote(path: string): Promise<string> {
  const content = await readFile(path, "utf8");
  if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
    throw new Error(`moderator user note exceeds ${MAX_NOTE_BYTES} bytes: ${path}`);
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