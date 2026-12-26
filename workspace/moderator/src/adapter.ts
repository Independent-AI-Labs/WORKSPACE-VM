import { rm } from "node:fs/promises";
import { appendDecision, persistState, restoreState, sessionDirectory } from "./audit.ts";
import { contextRetryToast, failClosed, messageID, record, sleep, toast, traceLine, withTimeout } from "./adapter-support.ts";
import { requireData } from "./client-read.ts";
import { classify } from "./classifier.ts";
import { runAlignment } from "./alignment.ts";
import { deliverAlignment, traceAlignment } from "./alignment-delivery.ts";
import type { GenerateFn, GenerateToolsFn } from "./generate.ts";
import { DEFAULT_GOALS_ROOT, formatGoals } from "./goals.ts";
import { buildContext, contextIdentity, type LoadedContext } from "./context-build.ts";
import { loadSessionTurn, loadSessionView, type SessionGetData } from "./session-data.ts";
import { moderatorPromptBody, moderatorTextPart, type ModerationKind } from "./prompt-identity.ts";
import {
  isAbortedAssistant,
  isAbortedError,
  isContextLimitError,
  isInjectedUser,
  newestModeratedAssistant,
  newestTerminalAssistant,
  messagesThroughAssistant,
} from "./context.ts";
import { createInitialState, isValidState, normalizeRestoredState, transition } from "./fsm.ts";
import { alignmentRuling, continuationLine, continuationNote, formatTodoList, rulingText, withContextBlock } from "./prompt.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { createToastQueue } from "./toast-queue.ts";
import type {
  AgentMode,
  AlignmentTrace,
  ClassifierCapture,
  ContextFact,
  Effect,
  MessageFact,
  ModerationEvent,
  ModerationState,
  TodoFact,
  Verdict,
} from "./types.ts";

export interface ModeratorClient {
  session: {
    messages(input: { path: { id: string }; query?: Record<string, unknown> }): Promise<{ data?: MessageFact[]; error?: unknown }>;
    get(input: { path: { id: string } }): Promise<{ data?: SessionGetData; error?: unknown }>;
    todo(input: { path: { id: string } }): Promise<{ data?: TodoFact[]; error?: unknown }>;
    prompt(input: { path: { id: string }; body: Record<string, unknown> }): Promise<{ data?: { info?: { id?: string } } }>;
    promptAsync(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>;
    revert(input: { path: { id: string }; body: { messageID: string } }): Promise<{ data?: unknown; error?: unknown }>;
    unrevert(input: { path: { id: string } }): Promise<{ data?: unknown; error?: unknown }>;
  };
  postSessionIdPermissionsPermissionId?(input: { path: { id: string; permissionID: string }; body: { response: "once" | "always" | "reject" } }): Promise<unknown>;
  tui: { showToast(input: { body: Record<string, unknown> }): Promise<unknown> };
}

export interface OpenCodeEvent {
  type: string;
  properties?: {
    sessionID?: string;
    status?: { type?: string };
    info?: { sessionID?: string; role?: string; error?: unknown };
    error?: unknown;
  };
}

interface ReplayRevert {
  previousMessageID: string | undefined;
  appliedMessageID: string;
}

interface Session {
  state: ModerationState;
  queue: ModerationEvent[];
  draining: boolean;
  restored: boolean;
  replayInFlight: boolean;
  replayRevert: ReplayRevert | null;
  generation: number;
  cancelled: boolean;
  abort: AbortController | null;
  context: LoadedContext | null;
  moderatorMessageIDs: Set<string>;
  lastSelector: string;
  lastError: string | null;
}

const replayStarted = new Set<string>();

export function createModeratorAdapter(input: { client: ModeratorClient; generate?: GenerateFn; generateTools?: GenerateToolsFn; goalsRoot?: string; fetchImpl?: typeof fetch }, selectors: readonly ModelSelector[], config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG) {
  const goalsRoot = input.goalsRoot ?? DEFAULT_GOALS_ROOT;
  const sessions = new Map<string, Session>();
  const toasts = createToastQueue({
    maxPending: config.toasts.maxPending,
    show: (body) => input.client.tui.showToast({ body }),
    onError: (sessionID, error) => {
      failClosed(sessionID, error).catch((failure: unknown) => {
        console.error(`moderator toast error: ${String(failure)}`);
      });
    },
  });

  const get = (sessionID: string): Session => {
    const existing = sessions.get(sessionID);
    if (existing !== undefined) return existing;
    const created: Session = { state: createInitialState(), queue: [], draining: false, restored: false, replayInFlight: false, replayRevert: null, generation: 0, cancelled: false, abort: null, context: null, moderatorMessageIDs: new Set(), lastSelector: "", lastError: null };
    sessions.set(sessionID, created);
    return created;
  };

  const ensureRestored = async (sessionID: string, session: Session): Promise<void> => {
    if (session.restored) return;
    const snapshot = await restoreState(sessionDirectory(sessionID));
    if (snapshot !== null) {
      if (!isValidState(snapshot)) throw new Error("moderator state snapshot is invalid");
      const normalized = normalizeRestoredState(snapshot);
      session.state = snapshot.pendingContext !== null
        ? { ...normalized, phase: "OBSERVING", inflightAssistantID: snapshot.inflightAssistantID, pendingContext: snapshot.pendingContext }
        : normalized;
    }
    session.restored = true;
  };

  const restoreReplayRevert = async (sessionID: string, session: Session): Promise<void> => {
    const pending = session.replayRevert;
    if (pending === null) return;
    session.replayRevert = null;
    if (pending.previousMessageID === undefined) {
      requireData(await input.client.session.unrevert({ path: { id: sessionID } }), "moderator session.unrevert");
      return;
    }
    if (pending.previousMessageID !== pending.appliedMessageID) {
      requireData(await input.client.session.revert({ path: { id: sessionID }, body: { messageID: pending.previousMessageID } }), "moderator session.revert");
    }
  };

  const enqueue = (sessionID: string, event: ModerationEvent, first = false): void => {
    const session = get(sessionID);
    session.queue[first ? "unshift" : "push"]({ ...event, sessionID });
    drain(sessionID, session).catch((error: unknown) => failClosed(sessionID, error));
  };

  const cancelSession = (sessionID: string, reason: string): void => {
    const session = get(sessionID);
    const alreadyCancelled = session.cancelled;
    session.cancelled = true;
    session.generation += 1;
    session.abort?.abort();
    session.abort = null;
    session.replayInFlight = false;
    session.queue.length = 0;
    if (!alreadyCancelled) enqueue(sessionID, { type: "CANCELLED", reason }, true);
  };

  const drain = async (sessionID: string, session: Session): Promise<void> => {
    if (session.draining) return;
    session.draining = true;
    try {
      await ensureRestored(sessionID, session);
      while (session.queue.length > 0) {
        const event = session.queue.shift();
        if (event === undefined) break;
        const previous = session.state;
        const result = transition(previous, event, config.limits.escalationLimit);
        session.state = result.state;
        const effectResults: Record<string, unknown>[] = [];
        let effectFailed = false;
        for (const effect of result.effects) {
          try {
            const followup = await perform(sessionID, session, effect);
            effectResults.push({ effect: effect.type, status: "ok" });
            if (session.replayRevert !== null && (effect.type === "WRITE_TRACE" || effect.type === "SEND_CONTINUATION")) {
              session.replayRevert = null;
            }
            if (followup !== null && !(session.cancelled && followup.type !== "CANCELLED")) enqueue(sessionID, followup, true);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (session.cancelled) {
              effectResults.push({ effect: effect.type, status: "cancelled" });
              break;
            }
            effectFailed = true;
            effectResults.push({ effect: effect.type, status: "error", error: message });
            if (effect.type !== "WRITE_DECISION" && effect.type !== "WRITE_TRACE") {
              session.lastError = message;
              if (isContextLimitError(message)) await writeTrace(sessionID, session, undefined, message);
            }
            if (effect.type !== "WRITE_DECISION") enqueue(sessionID, { type: "EFFECT_ERROR", error: message }, true);
            break;
          }
        }
        if (session.replayRevert !== null && (effectFailed || result.ignored || event.type === "CANCELLED" || event.type === "EFFECT_ERROR")) {
          try {
            await restoreReplayRevert(sessionID, session);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            effectResults.push({ effect: "RESTORE_REVERT", status: "error", error: message });
            session.lastError = message;
            enqueue(sessionID, { type: "EFFECT_ERROR", error: message }, true);
          }
        }
        await appendDecision(sessionDirectory(sessionID), record(event, previous, result, effectResults));
        await persistState(sessionDirectory(sessionID), session.state);
        if (event.type === "REPLAY") session.replayInFlight = false;
      }
    } finally {
      session.draining = false;
      if (session.queue.length > 0) drain(sessionID, session).catch((error: unknown) => failClosed(sessionID, error));
    }
  };

  const perform = async (sessionID: string, session: Session, effect: Effect): Promise<ModerationEvent | null> => {
    if (effect.type === "WRITE_DECISION") return null;
    if (effect.type === "LOAD_CONTEXT") return loadContext(sessionID, session);
    if (effect.type === "CLASSIFY") return classifyContext(sessionID, session);
    if (effect.type === "ALIGN_TASKS") return alignContext(sessionID, session);
    if (session.cancelled) return null;
    if (effect.type === "WRITE_TRACE") {
      await writeTrace(sessionID, session, effect.verdict, undefined, effect.agentMode, effect.line, effect.withTodos === true, effect.alignment);
      return { type: "TRACE_PERSISTED" };
    }
    if (effect.type === "SEND_CONTINUATION") {
      await sendContinuation(sessionID, session, effect.agentMode);
      return { type: "PROMPT_PERSISTED", agentMode: effect.agentMode, prompt: "continuation" };
    }
    if (effect.type === "SEND_ALIGNMENT") {
      const id = await deliverAlignment(input.client, sessionID, contextIdentity(session.context), "prompt_agent", "stall", effect.feedback, effect.selector, effect.agentMode, formatGoals(session.context?.goals ?? []), formatTodoList(session.context?.todos ?? []));
      if (id !== null) session.moderatorMessageIDs.add(id);
      return { type: "PROMPT_PERSISTED", agentMode: effect.agentMode, prompt: "alignment" };
    }
    if (effect.type === "VERIFY_PROMPT") {
      await verifyPrompt(sessionID, effect.agentMode, effect.expected);
      return null;
    }
    toasts.push(sessionID, toast(effect.kind, effect.kind === "error" ? session.lastError : null));
    return null;
  };

  const loadTurn = async (sessionID: string) => withTimeout(
    loadSessionTurn(input.client, sessionID, goalsRoot, config.limits.goalBytes),
    config.timeouts.classifierMs,
    "moderator session load timed out",
  );

  const loadContext = async (sessionID: string, session: Session): Promise<ModerationEvent> => {
    const { messages, todos, goals, identity, scope } = await loadTurn(sessionID);
    if (session.cancelled) return { type: "CANCELLED", reason: "user" };
    const loaded = buildContext(messages, todos, goals, identity, session, false, config, scope);
    session.context = loaded;
    return { type: "CONTEXT_LOADED", turn: loaded.turn, originUserID: loaded.originUserID, todos };
  };

  const classifyContext = async (sessionID: string, session: Session): Promise<ModerationEvent> => {
    const context = session.context;
    if (context === null) throw new Error("moderator classification ran without context");
    const generation = session.generation;
    const abort = new AbortController();
    session.abort = abort;
    try {
      const { messages, todos, goals, identity, scope } = await loadTurn(sessionID);
      const visible = session.replayInFlight ? messagesThroughAssistant(messages, context.turn.assistantID ?? undefined) : messages;
      const newest = newestModeratedAssistant(visible);
      if (newest?.info.id !== context.turn.assistantID) throw new Error("moderator classification target is no longer newest");
      const loaded = buildContext(visible, todos, goals, identity, session, false, config, scope);
      if (!loaded.turn.terminal) throw new Error("moderator classification target is not terminal");
      if (loaded.turn.assistantError) throw new Error("moderator classification target has an error");
      if (loaded.turn.userNewer) throw new Error("moderator classification target is superseded by a newer user message");
      if (abort.signal.aborted || session.cancelled || session.generation !== generation) return { type: "CANCELLED", reason: session.cancelled ? "user" : "superseded" };
      session.context = loaded;
      const outcome = await classify(selectors, {
        parentSessionID: sessionID,
        todos: loaded.todos,
        goals: loaded.goals,
        previousResponse: loaded.response,
        userMessages: loaded.prompts,
        toolActivity: loaded.toolActivity,
        agentMode: loaded.turn.agentMode,
        extras: loaded.extras,
      }, input.generate, abort.signal, (status) => {
        toasts.push(sessionID, contextRetryToast(status, config.retries.contextLimitAttempts));
      }, config);
      if (abort.signal.aborted || session.cancelled || session.generation !== generation) return { type: "CANCELLED", reason: session.cancelled ? "user" : "superseded" };
      session.lastSelector = outcome.capture.selector;
      if (outcome.verdict === undefined) {
        throw new Error(outcome.error ?? "moderator classifier returned no verdict");
      }
      return { type: "VERDICT", verdict: outcome.verdict, capture: outcome.capture, originUserID: loaded.originUserID, agentMode: loaded.turn.agentMode };
    } finally {
      if (session.abort === abort) session.abort = null;
    }
  };

  const alignContext = async (sessionID: string, session: Session): Promise<ModerationEvent> => {
    const generation = session.generation;
    const abort = new AbortController();
    session.abort = abort;
    try {
      const { messages, todos, goals, directory, identity, scope } = await loadTurn(sessionID);
      const visible = session.replayInFlight ? messagesThroughAssistant(messages, session.context?.turn.assistantID ?? undefined) : messages;
      const loaded = buildContext(visible, todos, goals, identity, session, false, config, scope);
      if (abort.signal.aborted || session.cancelled || session.generation !== generation) return { type: "CANCELLED", reason: session.cancelled ? "user" : "superseded" };
      session.context = loaded;
      const outcome = await runAlignment(selectors, {
        parentSessionID: sessionID,
        directory,
        trigger: "stall",
        todos: loaded.todos,
        goals: loaded.goals,
        previousResponse: loaded.response,
        userMessages: loaded.prompts,
        toolActivity: loaded.toolActivity,
        agentMode: loaded.turn.agentMode,
        extras: loaded.extras,
      }, input.generateTools, abort.signal, input.fetchImpl, config);
      if (abort.signal.aborted || session.cancelled || session.generation !== generation) return { type: "CANCELLED", reason: session.cancelled ? "user" : "superseded" };
      session.lastSelector = outcome.selector;
      if (outcome.action !== "prompt_agent" && outcome.action !== "show_user") {
        throw new Error(outcome.error ?? "moderator alignment returned no stall action");
      }
      return {
        type: "ALIGNMENT_RESULT",
        action: outcome.action,
        feedback: outcome.feedback ?? "Task Alignment feedback unavailable.",
        selector: outcome.selector,
        agentMode: loaded.turn.agentMode,
      };
    } finally {
      if (session.abort === abort) session.abort = null;
    }
  };

  const writeTrace = async (sessionID: string, session: Session, verdict: Verdict | undefined, errorText?: string, agentMode: AgentMode = "build", lineOverride?: string, withTodos = false, alignment?: AlignmentTrace): Promise<void> => {
    if (errorText === undefined && verdict === undefined && lineOverride === undefined && alignment === undefined) {
      throw new Error("moderator trace requires a verdict, an error, a line, or an alignment ruling");
    }
    const goalsText = formatGoals(session.context?.goals ?? []);
    const todosText = formatTodoList(session.context?.todos ?? []);
    const rawLine = traceLine(verdict, errorText, lineOverride, alignment, agentMode, goalsText, todosText);
    const line = withContextBlock(rawLine, goalsText, todosText, withTodos && alignment === undefined);
    const text = rulingText(line, lineOverride !== undefined || verdict !== undefined ? session.lastSelector : alignment?.selector ?? "");
    const kind: ModerationKind = errorText !== undefined
      ? "error"
      : alignment !== undefined
        ? "task-alignment"
        : verdict?.decision === "AGENT_BLOCKED"
          ? (verdict.reasonCode === "AWAITING_OPERATOR" ? "awaiting-operator" : "awaiting-user")
          : "completion";
    const body = moderatorPromptBody(contextIdentity(session.context), {
      noReply: true,
      parts: [moderatorTextPart(text, kind)],
    });
    const response = await input.client.session.prompt({ path: { id: sessionID }, body });
    const id = response.data?.info?.id;
    if (typeof id === "string") session.moderatorMessageIDs.add(id);
  };

  const sendContinuation = async (sessionID: string, session: Session, agentMode: AgentMode): Promise<void> => {
    const existing = (await loadSessionView(input.client, sessionID)).messages;
    if (session.cancelled) throw new Error("moderator continuation cancelled");
    const assistant = newestModeratedAssistant(existing);
    const assistantIndex = assistant === undefined ? -1 : existing.findIndex((message) => message.info.id === assistant.info.id);
    const alreadyContinued = assistantIndex >= 0 && existing.slice(assistantIndex + 1).some((message) => message.parts.some((part) => part.synthetic === true && part.metadata?.moderation === true));
    if (alreadyContinued) {
      throw new Error("moderator continuation was not sent because a moderator continuation already follows the assistant");
    }
    const directive = `${rulingText(continuationLine(agentMode), session.lastSelector)}\n\n${continuationNote(agentMode)}`;
    const goalsText = formatGoals(session.context?.goals ?? []);
    const todosText = formatTodoList(session.context?.todos ?? []);
    const contextText = withContextBlock("", goalsText, todosText, true).trim();
    const parts = [
      moderatorTextPart(directive, "continuation", { synthetic: true }),
      ...(contextText.length === 0 ? [] : [moderatorTextPart(rulingText(contextText, session.lastSelector), "continuation")]),
    ];
    const body = moderatorPromptBody(contextIdentity(session.context), { parts });
    const response = await input.client.session.promptAsync({ path: { id: sessionID }, body });
    const id = messageID(response);
    if (id !== null) session.moderatorMessageIDs.add(id);
  };

  const verifyPrompt = async (sessionID: string, agentMode: AgentMode, expectedOverride?: string): Promise<void> => {
    const expected = expectedOverride ?? continuationLine(agentMode);
    for (let attempt = 0; attempt < config.retries.continuationVerifyAttempts; attempt += 1) {
      if (sessionCancelled(sessionID)) throw new Error("moderator prompt verification cancelled");
      const messages = (await loadSessionView(input.client, sessionID)).messages;
      if (messages.some((message) => message.parts.some((part) => part.synthetic === true && part.metadata?.moderation === true && typeof part.text === "string" && part.text.startsWith(expected)))) return;
      await sleep(config.retries.continuationVerifyIntervalMs);
    }
    throw new Error(expectedOverride === undefined ? "moderator continuation prompt was not persisted" : "moderator alignment prompt was not persisted");
  };

  const sessionCancelled = (sessionID: string): boolean => sessions.get(sessionID)?.cancelled === true;

  const onEvent = (event: OpenCodeEvent): void => {
    const properties = event.properties;
    const sessionID = properties?.sessionID ?? properties?.info?.sessionID;
    if (typeof sessionID !== "string" || sessionID.length === 0) return;
    if (event.type === "session.deleted") {
      sessions.delete(sessionID);
      toasts.removeSession(sessionID);
      rm(sessionDirectory(sessionID), { recursive: true, force: true }).catch((error: unknown) => failClosed(sessionID, error));
      return;
    }
    if (event.type === "session.compacted") {
      enqueue(sessionID, { type: "COMPACTION_COMPLETED" });
      return;
    }
    if (event.type === "message.updated" && properties?.info?.role === "assistant" && isAbortedError(properties.info.error)) {
      cancelSession(sessionID, "user");
      return;
    }
    if (event.type === "session.error" && isAbortedError(properties?.error)) {
      cancelSession(sessionID, "user");
      return;
    }
    if (event.type !== "session.status") return;
    const status = properties?.status?.type;
    if (status === "busy") {
      const session = get(sessionID);
      session.cancelled = false;
      session.generation += 1;
      session.abort?.abort();
      session.abort = null;
      enqueue(sessionID, { type: "STATUS_BUSY" });
      return;
    }
    if (status === "idle") {
      idle(sessionID).catch((error: unknown) => failClosed(sessionID, error));
    }
  };

  const idle = async (sessionID: string): Promise<void> => {
    try {
      const session = get(sessionID);
      if (session.replayInFlight) return;
      await ensureRestored(sessionID, session);
      const { messages, todos, goals, identity } = await loadTurn(sessionID);
      if (isAbortedAssistant(newestModeratedAssistant(messages))) {
        cancelSession(sessionID, "user");
        return;
      }
      const loaded = buildContext(messages, todos, goals, identity, session, false, config);
      if (loaded.turn.newCycle) {
        session.cancelled = false;
        session.generation += 1;
        session.abort?.abort();
        session.abort = null;
        enqueue(sessionID, { type: "NEW_USER_CYCLE", originUserID: loaded.originUserID, sameBranch: loaded.turn.blockerDiscussion });
      }
      enqueue(sessionID, { type: "TURN_ENDED", turn: loaded.turn });
    } catch (error) {
      enqueue(sessionID, { type: "EFFECT_ERROR", error: error instanceof Error ? error.message : String(error) });
    }
  };

  const replay = async (sessionID: string, force: boolean): Promise<void> => {
    if (replayStarted.has(sessionID)) return;
    replayStarted.add(sessionID);
    try {
      const session = get(sessionID);
      await ensureRestored(sessionID, session);
      session.cancelled = false;
      session.replayInFlight = true;
      session.generation += 1;
      session.abort?.abort();
      session.abort = null;
      const initial = await loadSessionView(input.client, sessionID);
      const assistant = newestTerminalAssistant(initial.messages);
      if (assistant?.info.id === undefined) throw new Error("moderator replay found no completed assistant response");
      if (!force) {
        const assistantIndex = initial.messages.findIndex((message) => message.info.id === assistant.info.id);
        const trace = initial.messages.slice(assistantIndex + 1).find((message) => isInjectedUser(message));
        if (trace?.info.id !== undefined) {
          requireData(await input.client.session.revert({ path: { id: sessionID }, body: { messageID: trace.info.id } }), "moderator session.revert");
          session.replayRevert = { previousMessageID: initial.revertMessageID, appliedMessageID: trace.info.id };
        }
      }
      const { messages, todos, goals, identity } = await loadSessionTurn(input.client, sessionID, goalsRoot, config.limits.goalBytes);
      const visible = messagesThroughAssistant(messages, assistant.info.id);
      const loaded = buildContext(visible, todos, goals, identity, session, true, config);
      session.context = loaded;
      enqueue(sessionID, { type: "REPLAY", turn: loaded.turn });
    } catch (error) {
      replayStarted.delete(sessionID);
      get(sessionID).replayInFlight = false;
      let message = error instanceof Error ? error.message : String(error);
      try {
        await restoreReplayRevert(sessionID, get(sessionID));
      } catch (restoreError) {
        const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
        message = `${message}; replay revert cleanup failed: ${detail}`;
      }
      if (isContextLimitError(message)) await writeTrace(sessionID, get(sessionID), undefined, message);
      toasts.push(sessionID, toast("error", message));
      await failClosed(sessionID, new Error(message));
    }
  };

  return {
    event: onEvent,
    replay,
    "experimental.session.compacting": async (hookInput: { sessionID?: string }) => {
      if (typeof hookInput.sessionID === "string") enqueue(hookInput.sessionID, { type: "COMPACTION_STARTED" });
    },
    "experimental.compaction.autocontinue": async (hookInput: { sessionID?: string }) => {
      if (typeof hookInput.sessionID === "string") enqueue(hookInput.sessionID, { type: "COMPACTION_COMPLETED" });
    },
  };
}

export type { ClassifierCapture, ContextFact };
