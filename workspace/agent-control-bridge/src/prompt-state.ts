export type JsonRecord = Record<string, unknown>;

export interface PromptList {
  permissions: JsonRecord[];
  questions: JsonRecord[];
  rejectedQuestionIds: string[];
}

interface DirectoryPrompts {
  permissions: Map<string, JsonRecord>;
  questions: Map<string, JsonRecord>;
  rejectedQuestions: Map<string, string>;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: JsonRecord, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function payloadRecord(properties: JsonRecord): JsonRecord {
  for (const field of ["request", "permission", "question"]) {
    const nested = properties[field];
    if (isRecord(nested)) return nested;
  }
  return properties;
}

function promptID(record: JsonRecord): string | undefined {
  return stringField(record, "id") ?? stringField(record, "requestID");
}

function sessionID(record: JsonRecord): string | undefined {
  return stringField(record, "sessionID") ?? stringField(record, "sessionId");
}

function normalizePrompt(
  payload: JsonRecord,
  properties: JsonRecord,
  id: string,
  session: string,
): JsonRecord {
  return {
    ...properties,
    ...payload,
    id,
    sessionID: session,
  };
}

function normalizeList(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is JsonRecord => isRecord(item) && promptID(item) !== undefined);
}

function key(id: string): string {
  return id;
}

export class PromptStore {
  private directories = new Map<string, DirectoryPrompts>();

  private directory(directory: string): DirectoryPrompts {
    let current = this.directories.get(directory);
    if (current === undefined) {
      current = { permissions: new Map(), questions: new Map(), rejectedQuestions: new Map() };
      this.directories.set(directory, current);
    }
    return current;
  }

  recordEvent(directory: string, event: { type: string; properties?: unknown }): void {
    const properties = isRecord(event.properties) ? event.properties : {};
    const payload = payloadRecord(properties);
    const id = promptID(payload) ?? promptID(properties);
    const session = sessionID(payload) ?? sessionID(properties);
    const type = event.type.replace(".v2.", ".");
    const current = this.directory(directory);
    if (type === "permission.asked" && id !== undefined && session !== undefined) {
      const normalized = event.type === "permission.v2.asked"
        ? {
            ...payload,
            permission: stringField(payload, "permission") ?? stringField(payload, "action") ?? "",
            patterns: Array.isArray(payload.patterns)
              ? payload.patterns
              : Array.isArray(payload.resources)
                ? payload.resources
                : [],
            always: Array.isArray(payload.always)
              ? payload.always
              : Array.isArray(payload.save)
                ? payload.save
                : [],
          }
        : payload;
      current.permissions.set(key(id), normalizePrompt(normalized, properties, id, session));
      return;
    }
    if (type === "question.asked" && id !== undefined && session !== undefined) {
      current.questions.set(key(id), normalizePrompt(payload, properties, id, session));
      current.rejectedQuestions.delete(key(id));
      return;
    }
    if (type === "permission.replied" && id !== undefined) {
      current.permissions.delete(key(id));
      return;
    }
    if ((type === "question.replied" || type === "question.rejected") && id !== undefined) {
      const existing = current.questions.get(key(id));
      current.questions.delete(key(id));
      if (type === "question.rejected") {
        const rejectedSession = session ?? (existing === undefined ? undefined : sessionID(existing));
        if (rejectedSession !== undefined) {
          current.rejectedQuestions.set(key(id), rejectedSession);
        }
      } else {
        current.rejectedQuestions.delete(key(id));
      }
      return;
    }
    if ((type === "session.aborted" || type === "session.error") && session !== undefined) {
      this.clearSession(directory, session);
    }
  }

  replaceList(directory: string, session: string, permissions: unknown, questions: unknown): PromptList {
    const current = this.directory(directory);
    if (permissions !== undefined) {
      const permissionList = normalizeList(permissions);
      for (const [id, item] of current.permissions) {
        if (sessionID(item) === session && !permissionList.some((next) => promptID(next) === id)) {
          current.permissions.delete(id);
        }
      }
      for (const item of permissionList) {
        const id = promptID(item);
        if (id !== undefined && sessionID(item) === session) {
          current.permissions.set(key(id), normalizePrompt(item, item, id, session));
        }
      }
    }
    if (questions !== undefined) {
      const questionList = normalizeList(questions);
      for (const [id, item] of current.questions) {
        if (sessionID(item) === session && !questionList.some((next) => promptID(next) === id)) {
          current.questions.delete(id);
        }
      }
      for (const item of questionList) {
        const id = promptID(item);
        if (id !== undefined && sessionID(item) === session) {
          current.questions.set(key(id), normalizePrompt(item, item, id, session));
          current.rejectedQuestions.delete(key(id));
        }
      }
    }
    return this.list(directory, session);
  }

  replaceAllList(directory: string, permissions: unknown, questions: unknown): PromptList {
    const current = this.directory(directory);
    if (permissions !== undefined) {
      current.permissions = new Map();
      for (const item of normalizeList(permissions)) {
        const id = promptID(item);
        const session = sessionID(item);
        if (id !== undefined && session !== undefined) {
          current.permissions.set(key(id), normalizePrompt(item, item, id, session));
        }
      }
    }
    if (questions !== undefined) {
      current.questions = new Map();
      for (const item of normalizeList(questions)) {
        const id = promptID(item);
        const session = sessionID(item);
        if (id !== undefined && session !== undefined) {
          current.questions.set(key(id), normalizePrompt(item, item, id, session));
          current.rejectedQuestions.delete(key(id));
        }
      }
    }
    return this.listAll(directory);
  }

  listAll(directory: string): PromptList {
    const current = this.directories.get(directory);
    if (current === undefined) {
      return { permissions: [], questions: [], rejectedQuestionIds: [] };
    }
    return {
      permissions: [...current.permissions.values()],
      questions: [...current.questions.values()],
      rejectedQuestionIds: [...current.rejectedQuestions.keys()],
    };
  }

  list(directory: string, session: string): PromptList {
    const current = this.directories.get(directory);
    if (current === undefined) {
      return { permissions: [], questions: [], rejectedQuestionIds: [] };
    }
    return {
      permissions: [...current.permissions.values()].filter((item) => sessionID(item) === session),
      questions: [...current.questions.values()].filter((item) => sessionID(item) === session),
      rejectedQuestionIds: [...current.rejectedQuestions]
        .filter(([, rejectedSession]) => rejectedSession === session)
        .map(([id]) => id),
    };
  }

  removePermission(directory: string, requestID: string): void {
    this.directories.get(directory)?.permissions.delete(key(requestID));
  }

  removeQuestion(directory: string, requestID: string, rejected = false, session?: string): void {
    const current = this.directories.get(directory);
    if (current === undefined) return;
    const existing = current.questions.get(key(requestID));
    current.questions.delete(key(requestID));
    if (!rejected) {
      current.rejectedQuestions.delete(key(requestID));
      return;
    }
    const rejectedSession = session ?? (existing === undefined ? undefined : sessionID(existing));
    if (rejectedSession !== undefined) {
      current.rejectedQuestions.set(key(requestID), rejectedSession);
    }
  }

  clearSession(directory: string, session: string): void {
    const current = this.directories.get(directory);
    if (current === undefined) return;
    for (const [id, item] of current.permissions) {
      if (sessionID(item) === session) current.permissions.delete(id);
    }
    for (const [id, item] of current.questions) {
      if (sessionID(item) === session) current.questions.delete(id);
    }
    for (const [id, rejectedSession] of current.rejectedQuestions) {
      if (rejectedSession === session) current.rejectedQuestions.delete(id);
    }
  }

  clearDirectory(directory: string): void {
    this.directories.delete(directory);
  }
}
