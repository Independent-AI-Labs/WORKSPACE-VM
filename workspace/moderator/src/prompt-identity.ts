export interface PromptModelIdentity {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface PromptIdentity {
  agent: string;
  model: PromptModelIdentity;
}

export type ModerationKind =
  | "completion"
  | "continuation"
  | "path-access"
  | "task-alignment"
  | "todowrite"
  | "error"
  | "awaiting-user"
  | "awaiting-operator";

export function parsePromptIdentity(sessionID: string, raw: { agent?: unknown; model?: unknown }): PromptIdentity {
  const agent = raw.agent;
  if (typeof agent !== "string" || agent.length === 0) {
    throw new Error(`moderator session '${sessionID}' has no active agent`);
  }
  const model = raw.model;
  if (typeof model !== "object" || model === null || Array.isArray(model)) {
    throw new Error(`moderator session '${sessionID}' has no active model`);
  }
  const modelRecord = model as Record<string, unknown>;
  const providerID = modelRecord.providerID;
  const modelID = modelRecord.id;
  if (typeof providerID !== "string" || providerID.length === 0 || typeof modelID !== "string" || modelID.length === 0) {
    throw new Error(`moderator session '${sessionID}' model requires providerID and id`);
  }
  const variant = modelRecord.variant;
  if (variant !== undefined && typeof variant !== "string") {
    throw new Error(`moderator session '${sessionID}' model variant must be a string`);
  }
  return {
    agent,
    model: {
      providerID,
      modelID,
      ...(typeof variant === "string" && variant.length > 0 && variant !== "default" ? { variant } : {}),
    },
  };
}

export function moderatorTextPart(
  text: string,
  kind: ModerationKind,
  options: { synthetic?: boolean } = {},
): Record<string, unknown> {
  return {
    type: "text",
    text,
    ...(options.synthetic === true ? { synthetic: true } : {}),
    metadata: { moderation: true, moderationKind: kind },
  };
}

export function moderatorPromptBody(identity: PromptIdentity, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    ...extra,
    agent: identity.agent,
    model: { providerID: identity.model.providerID, modelID: identity.model.modelID },
    ...(identity.model.variant === undefined ? {} : { variant: identity.model.variant }),
  };
}
