import { isAbsolute } from "node:path";

export const PROTOCOL_VERSION = 1 as const;
export const MAX_REQUEST_BYTES = 8192;
export const MAX_RESPONSE_BYTES = 8192;
export const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;

export type KillOp = "ping" | "abort" | "close";

export type KillErrorReason =
  | "invalid_request"
  | "unsupported_version"
  | "unknown_operation"
  | "not_registered"
  | "sdk_error"
  | "timeout"
  | "too_large";

export type KillRequest =
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "ping";
    }
  | {
      version: typeof PROTOCOL_VERSION;
      id: string;
      op: "abort" | "close";
      sessionID: string;
      directory: string;
    };

export interface KillResponse {
  version: typeof PROTOCOL_VERSION;
  id: string;
  ok: boolean;
  pid: number;
  op: KillOp;
  stage: KillOp;
  reason?: KillErrorReason;
  message?: string;
  status?: unknown;
  processClosed?: boolean;
}

export interface RequestParseSuccess {
  ok: true;
  request: KillRequest;
}

export interface RequestParseFailure {
  ok: false;
  reason: KillErrorReason;
  message: string;
  id: string;
  op: KillOp;
}

export type RequestParseResult = RequestParseSuccess | RequestParseFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKillOp(value: unknown): value is KillOp {
  return value === "ping" || value === "abort" || value === "close";
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function failure(reason: KillErrorReason, message: string, id: string, op: KillOp): RequestParseFailure {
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
  const op = isKillOp(parsed.op) ? parsed.op : "ping";
  if (!Object.hasOwn(parsed, "version")) {
    return failure("invalid_request", "request is missing version", id, op);
  }
  if (parsed.version !== PROTOCOL_VERSION) {
    return failure("unsupported_version", "unsupported protocol version", id, op);
  }
  if (typeof parsed.id !== "string" || parsed.id.length === 0 || parsed.id.length > 128) {
    return failure("invalid_request", "request id must be 1 to 128 characters", id, op);
  }
  if (!Object.hasOwn(parsed, "op") || !isKillOp(parsed.op)) {
    return failure("unknown_operation", "request operation is not supported", id, op);
  }
  if (parsed.op === "ping") {
    if (!hasExactKeys(parsed, ["version", "id", "op"])) {
      return failure("invalid_request", "ping request has unexpected fields", id, op);
    }
    return { ok: true, request: { version: PROTOCOL_VERSION, id: parsed.id, op: "ping" } };
  }
  if (!hasExactKeys(parsed, ["version", "id", "op", "sessionID", "directory"])) {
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
  return {
    ok: true,
    request: {
      version: PROTOCOL_VERSION,
      id: parsed.id,
      op: parsed.op,
      sessionID: parsed.sessionID,
      directory: parsed.directory,
    },
  };
}

function responseWithinLimit(response: KillResponse): string | null {
  const encoded = `${JSON.stringify(response)}\n`;
  return Buffer.byteLength(encoded, "utf8") <= MAX_RESPONSE_BYTES ? encoded : null;
}

export function serializeResponse(response: KillResponse): string {
  const direct = responseWithinLimit(response);
  if (direct !== null) return direct;

  const withoutStatus: KillResponse = { ...response };
  delete withoutStatus.status;
  const compact = responseWithinLimit(withoutStatus);
  if (compact !== null) return compact;

  const minimal: KillResponse = {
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
