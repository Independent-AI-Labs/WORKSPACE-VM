import { isAbsolute } from "node:path";

export const PROTOCOL_VERSION = 1 as const;
export const MAX_REQUEST_BYTES = 8192;
export const MAX_RESPONSE_BYTES = 65536;
export const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;

export type StopOp =
  | "ping"
  | "abort"
  | "close"
  | "prompt-list"
  | "prompt-list-all"
  | "session-activity"
  | "permission-reply"
  | "question-reply"
  | "question-reject";

export type StopErrorReason =
  | "invalid_request"
  | "unsupported_version"
  | "unknown_operation"
  | "not_registered"
  | "sdk_error"
  | "timeout"
  | "too_large";

export type StopRequest =
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "ping";
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "abort" | "close" | "prompt-list";
      sessionID: string;
      directory: string;
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "prompt-list-all" | "session-activity";
      directory: string;
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "permission-reply";
      sessionID: string;
      directory: string;
      requestID: string;
      reply: string;
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "question-reply";
      sessionID: string;
      directory: string;
      requestID: string;
      answers: unknown;
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "question-reject";
      sessionID: string;
      directory: string;
      requestID: string;
    };

export interface StopResponse {
  version: typeof PROTOCOL_VERSION;
  id: string;
  ok: boolean;
  pid: number;
  op: StopOp;
  stage: StopOp;
  reason?: StopErrorReason;
  message?: string;
  status?: unknown;
  processClosed?: boolean;
  permissions?: unknown[];
  questions?: unknown[];
  rejectedQuestionIds?: string[];
  sessions?: unknown[];
}

export interface RequestParseSuccess {
  ok: true;
  request: StopRequest;
}

export interface RequestParseFailure {
  ok: false;
  reason: StopErrorReason;
  message: string;
  id: string;
  op: StopOp;
}

export type RequestParseResult = RequestParseSuccess | RequestParseFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStopOp(value: unknown): value is StopOp {
  return (
    value === "ping" ||
    value === "abort" ||
    value === "close" ||
    value === "prompt-list" ||
    value === "prompt-list-all" ||
    value === "session-activity" ||
    value === "permission-reply" ||
    value === "question-reply" ||
    value === "question-reject"
  );
}

function isQuestionAnswers(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (typeof item === "string") return true;
    return Array.isArray(item) && item.every((entry) => typeof entry === "string");
  });
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function failure(reason: StopErrorReason, message: string, id: string, op: StopOp): RequestParseFailure {
  return { ok: false, reason, message, id: id.slice(0, 128), op };
}

export function parseRequest(text: string): RequestParseResult {
  if (text.includes("\n") || text.includes("\r")) {
    return failure("invalid_request", "request must contain one JSON line", "", "ping");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failure("invalid_request", "request is not valid JSON", "", "ping");
  }
  if (!isRecord(parsed)) {
    return failure("invalid_request", "request must be a JSON object", "", "ping");
  }
  const id = typeof parsed.id === "string" ? parsed.id : "";
  const op = isStopOp(parsed.op) ? parsed.op : "ping";
  if (!Object.hasOwn(parsed, "version")) {
    return failure("invalid_request", "request is missing version", id, op);
  }
  if (parsed.version !== PROTOCOL_VERSION) {
    return failure("unsupported_version", "unsupported protocol version", id, op);
  }
  if (typeof parsed.id !== "string" || parsed.id.length === 0 || parsed.id.length > 128) {
    return failure("invalid_request", "request id must be 1 to 128 characters", id, op);
  }
  if (!Object.hasOwn(parsed, "op") || !isStopOp(parsed.op)) {
    return failure("unknown_operation", "request operation is not supported", id, op);
  }
  if (parsed.op === "ping") {
    if (!hasExactKeys(parsed, ["version", "id", "op"])) {
      return failure("invalid_request", "ping request has unexpected fields", id, op);
    }
    return { ok: true, request: { version: PROTOCOL_VERSION, id: parsed.id, op: "ping" } };
  }
  if (parsed.op === "prompt-list-all" || parsed.op === "session-activity") {
    if (!hasExactKeys(parsed, ["version", "id", "op", "directory"])) {
      return failure("invalid_request", "request fields do not match the operation", id, op);
    }
    if (
      typeof parsed.directory !== "string" ||
      parsed.directory.length === 0 ||
      parsed.directory.includes("\0") ||
      !isAbsolute(parsed.directory)
    ) {
      return failure("invalid_request", "directory must be an absolute path", id, op);
    }
    return {
      ok: true,
      request: {
        version: PROTOCOL_VERSION,
        id: parsed.id,
        op: parsed.op,
        directory: parsed.directory,
      },
    };
  }
  const expectedKeys =
    parsed.op === "permission-reply"
      ? ["version", "id", "op", "sessionID", "directory", "requestID", "reply"]
      : parsed.op === "question-reply"
        ? ["version", "id", "op", "sessionID", "directory", "requestID", "answers"]
        : parsed.op === "question-reject"
          ? ["version", "id", "op", "sessionID", "directory", "requestID"]
          : ["version", "id", "op", "sessionID", "directory"];
  if (!hasExactKeys(parsed, expectedKeys)) {
    return failure("invalid_request", "request fields do not match the operation", id, op);
  }
  if (typeof parsed.sessionID !== "string" || !SESSION_ID_PATTERN.test(parsed.sessionID)) {
    return failure("invalid_request", "sessionID is not a valid session identifier", id, op);
  }
  if (
    typeof parsed.directory !== "string" ||
    parsed.directory.length === 0 ||
    parsed.directory.includes("\0") ||
    !isAbsolute(parsed.directory)
  ) {
    return failure("invalid_request", "directory must be an absolute path", id, op);
  }
  const base = {
    version: PROTOCOL_VERSION,
    id: parsed.id,
    sessionID: parsed.sessionID,
    directory: parsed.directory,
  };
  if (parsed.op === "abort" || parsed.op === "close" || parsed.op === "prompt-list") {
    return { ok: true, request: { ...base, op: parsed.op } };
  }
  if (
    typeof parsed.requestID !== "string" ||
    parsed.requestID.length === 0 ||
    parsed.requestID.length > 128
  ) {
    return failure("invalid_request", "requestID must be 1 to 128 characters", id, op);
  }
  if (parsed.op === "permission-reply") {
    if (typeof parsed.reply !== "string" || parsed.reply.length === 0 || parsed.reply.length > 128) {
      return failure("invalid_request", "reply must be 1 to 128 characters", id, op);
    }
    return {
      ok: true,
      request: { ...base, op: parsed.op, requestID: parsed.requestID, reply: parsed.reply },
    };
  }
  if (parsed.op === "question-reply") {
    if (!isQuestionAnswers(parsed.answers)) {
      return failure("invalid_request", "answers must contain strings or string arrays", id, op);
    }
    return {
      ok: true,
      request: { ...base, op: parsed.op, requestID: parsed.requestID, answers: parsed.answers },
    };
  }
  return {
    ok: true,
    request: { ...base, op: parsed.op, requestID: parsed.requestID },
  };
}

function responseWithinLimit(response: StopResponse): string | null {
  const encoded = `${JSON.stringify(response)}\n`;
  return Buffer.byteLength(encoded, "utf8") <= MAX_RESPONSE_BYTES ? encoded : null;
}

export function serializeResponse(response: StopResponse): string {
  const direct = responseWithinLimit(response);
  if (direct !== null) return direct;

  const withoutStatus: StopResponse = { ...response };
  delete withoutStatus.status;
  const compact = responseWithinLimit(withoutStatus);
  if (compact !== null) return compact;

  const minimal: StopResponse = {
    version: PROTOCOL_VERSION,
    id: response.id.slice(0, 128),
    ok: response.ok,
    pid: response.pid,
    op: response.op,
    stage: response.stage,
    reason: response.reason,
    message: "response exceeded protocol size limit",
    processClosed: response.processClosed,
  };
  const truncated = responseWithinLimit(minimal);
  if (truncated !== null) return truncated;
  return `${JSON.stringify({
    version: PROTOCOL_VERSION,
    id: "",
    ok: false,
    pid: response.pid,
    op: response.op,
    stage: response.stage,
    reason: "too_large",
    message: "response exceeded protocol size limit",
  })}\n`;
}
