import { messageID } from "./adapter-support.ts";
import { alignmentRuling, continuationNote, type AlignmentTrigger } from "./prompt.ts";
import { moderatorPromptBody, moderatorTextPart, type ModerationKind, type PromptIdentity } from "./prompt-identity.ts";
import type { AgentMode, AlignmentAction } from "./types.ts";

export interface AlignmentDeliveryClient {
  session: {
    prompt(input: { path: { id: string }; body: Record<string, unknown> }): Promise<{ data?: { info?: { id?: string } } }>;
    promptAsync(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>;
  };
}

export async function deliverAlignment(
  client: AlignmentDeliveryClient,
  sessionID: string,
  identity: PromptIdentity,
  action: AlignmentAction,
  trigger: AlignmentTrigger,
  feedback: string,
  selector: string,
  agentMode: AgentMode,
  goalsText: string,
  todosText: string,
): Promise<string | null> {
  const visible = alignmentRuling(action, trigger, feedback, selector, goalsText, todosText);
  const directive = `${alignmentRuling(action, trigger, feedback, selector, "", "")}\n\n${continuationNote(agentMode)}`;
  const kind: ModerationKind = trigger === "todowrite" ? "todowrite" : "task-alignment";
  const parts = [
    moderatorTextPart(directive, kind, { synthetic: true }),
    moderatorTextPart(visible, kind),
  ];
  const body = moderatorPromptBody(identity, { parts });
  return messageID(await client.session.promptAsync({ path: { id: sessionID }, body }));
}

export async function traceAlignment(
  client: AlignmentDeliveryClient,
  sessionID: string,
  identity: PromptIdentity,
  action: AlignmentAction | "error",
  trigger: AlignmentTrigger,
  feedback: string,
  selector: string,
  goalsText: string,
  todosText: string,
): Promise<string | null> {
  const text = alignmentRuling(action, trigger, feedback, selector, goalsText, todosText);
  const kind: ModerationKind = trigger === "todowrite" ? "todowrite" : "task-alignment";
  const body = moderatorPromptBody(identity, { noReply: true, parts: [moderatorTextPart(text, kind)] });
  const response = await client.session.prompt({ path: { id: sessionID }, body });
  const id = response.data?.info?.id;
  return typeof id === "string" ? id : null;
}
