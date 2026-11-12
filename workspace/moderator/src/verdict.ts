import type { ReasonCode, VerdictDecision } from "./types.ts";

export const VERDICT_TOOL = "moderator_verdict";

export const DECISIONS: readonly VerdictDecision[] = [
  "AGENT_COMPLETE",
  "AGENT_CONTINUING",
  "AGENT_STALLED",
  "AGENT_BLOCKED",
  "AGENT_STOPPED",
];

export const REASONS: readonly ReasonCode[] = [
  "WORK_COMPLETE",
  "WORK_REMAINS",
  "NO_PROGRESS",
  "AWAITING_USER",
  "AWAITING_OPERATOR",
  "USER_STOP",
];

export const VALID: Record<VerdictDecision, readonly ReasonCode[]> = {
  AGENT_COMPLETE: ["WORK_COMPLETE"],
  AGENT_CONTINUING: ["WORK_REMAINS"],
  AGENT_STALLED: ["NO_PROGRESS"],
  AGENT_BLOCKED: ["AWAITING_USER", "AWAITING_OPERATOR"],
  AGENT_STOPPED: ["USER_STOP"],
};

export const VERDICT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: DECISIONS },
    reason: { type: "string", enum: REASONS },
  },
  required: ["decision", "reason"],
  additionalProperties: false,
} as const;
