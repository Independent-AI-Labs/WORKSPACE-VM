import type {
  AgentMode,
  AlignmentTrace,
  DecisionType,
  Effect,
  HandoffReason,
  ModerationEvent,
  ModerationState,
  Phase,
  ToastKind,
  TransitionResult,
  TurnFact,
  Verdict,
} from "./types.ts";
import { ESCALATION_LIMIT } from "./types.ts";
import { ALIGNMENT_DIRECTIVE_PREFIX, OPERATOR_LINE, toastKind } from "./prompt.ts";

const PHASES: readonly Phase[] = ["IDLE", "OBSERVING", "CLASSIFYING", "ALIGNING", "CONTINUING", "ERROR"];
const HANDOFF_REASONS: readonly HandoffReason[] = ["AWAITING_USER", "AWAITING_OPERATOR"];
const PRIOR_BLOCKER_SOURCES: Record<string, HandoffReason> = { "operator-handoff": "AWAITING_OPERATOR", "agent-blocked": "AWAITING_USER" };
type EventType = ModerationEvent["type"];

const EVENT_PHASES: Record<EventType, readonly Phase[]> = {
  STATUS_BUSY: PHASES,
  TURN_ENDED: ["OBSERVING"],
  CONTEXT_LOADED: ["OBSERVING"],
  VERDICT: ["CLASSIFYING"],
  ALIGNMENT_RESULT: ["ALIGNING"],
  CANCELLED: PHASES,
  PROMPT_PERSISTED: ["CONTINUING"],
  NEW_USER_CYCLE: PHASES,
  COMPACTION_STARTED: PHASES,
  COMPACTION_COMPLETED: PHASES,
  TRACE_PERSISTED: PHASES,
  EFFECT_ERROR: PHASES,
  REPLAY: ["IDLE", "ERROR"],
};

const ELIGIBILITY: readonly { flag: string; decisionType: DecisionType; match: (turn: TurnFact) => boolean }[] = [
  { flag: "nonterminal", decisionType: "ignored-nonterminal", match: (turn) => !turn.terminal },
  { flag: "assistant-error", decisionType: "ignored-assistant-error", match: (turn) => turn.assistantError },
  { flag: "plan-mode", decisionType: "ignored-plan-mode", match: (turn) => turn.planMode },
  { flag: "compaction", decisionType: "ignored-compaction", match: (turn) => turn.compaction },
  { flag: "newer-user", decisionType: "ignored-newer-user", match: (turn) => turn.userNewer },
  { flag: "moderator-trace", decisionType: "ignored-moderator-trace", match: (turn) => turn.moderatorTrace },
  { flag: "duplicate", decisionType: "ignored-duplicate", match: (turn) => turn.duplicate },
];

export class ModerationStateError extends Error {
  constructor(reason: string) {
    super(`moderator received an invalid state: ${reason}`);
    this.name = "ModerationStateError";
  }
}

export function createInitialState(): ModerationState {
  return {
    phase: "IDLE",
    inflightAssistantID: null,
    lastTerminalAssistantID: null,
    realUserCycleID: null,
    consecutiveNoProgressCount: 0,
    blocker: null,
    compactionActive: false,
    pendingContext: null,
  };
}

export function normalizeRestoredState(state: ModerationState): ModerationState {
  return {
    ...createInitialState(),
    lastTerminalAssistantID: state.phase === "CLASSIFYING" ? null : state.lastTerminalAssistantID,
    realUserCycleID: state.realUserCycleID,
    consecutiveNoProgressCount: state.consecutiveNoProgressCount,
    blocker: migrateBlocker(state.blocker),
  };
}

function migrateBlocker(blocker: ModerationState["blocker"]): ModerationState["blocker"] {
  if (blocker === null || blocker.reason !== undefined) return blocker;
  return { reason: PRIOR_BLOCKER_SOURCES[String((blocker as { source?: unknown }).source)] ?? "AWAITING_OPERATOR", originUserID: blocker.originUserID };
}

export function isValidState(input: unknown): input is ModerationState {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const state = input as Record<string, unknown>;
  if (!PHASES.includes(state.phase as Phase)) return false;
  if (!isNullableString(state.inflightAssistantID)) return false;
  if (!isNullableString(state.lastTerminalAssistantID)) return false;
  if (!isNullableString(state.realUserCycleID)) return false;
  if (typeof state.consecutiveNoProgressCount !== "number" || !Number.isInteger(state.consecutiveNoProgressCount) || state.consecutiveNoProgressCount < 0) return false;
  if (typeof state.compactionActive !== "boolean") return false;
  if (!isBlocker(state.blocker)) return false;
  return isContextFact(state.pendingContext);
}

export function transition(state: ModerationState, event: ModerationEvent, escalationLimit: number = ESCALATION_LIMIT): TransitionResult {
  if (!isValidState(state)) throw new ModerationStateError("field shapes are invalid");
  const accepted = EVENT_PHASES[event.type];
  if (accepted === undefined) throw new ModerationStateError(`unknown event '${String((event as { type?: unknown }).type)}'`);
  if (!accepted.includes(state.phase)) return ignored(state, event);
  const outcome = dispatch(state, event, escalationLimit);
  return { ...outcome, transition: { previousPhase: state.phase, event: event.type, nextPhase: outcome.state.phase } };
}

function dispatch(state: ModerationState, event: ModerationEvent, escalationLimit: number): TransitionResult {
  switch (event.type) {
    case "STATUS_BUSY": return result({ ...state, phase: "OBSERVING" }, [decision("status-busy")]);
    case "TURN_ENDED": return onTurnEnded(state, event.turn);
    case "CONTEXT_LOADED": return onContextLoaded(state, event.turn, event.originUserID);
    case "VERDICT": return onVerdict(state, event.verdict, event.agentMode, event.originUserID, escalationLimit);
    case "ALIGNMENT_RESULT": return onAlignmentResult(state, event.action, event.feedback, event.selector, event.agentMode);
    case "CANCELLED": return result({
      ...state,
      phase: "IDLE",
      inflightAssistantID: null,
      pendingContext: null,
    }, [decision("cancelled", "cancelled")]);
    case "PROMPT_PERSISTED": return result({ ...state, phase: "OBSERVING" }, event.prompt === "alignment"
      ? [verifyPrompt(event.agentMode, ALIGNMENT_DIRECTIVE_PREFIX), decision("alignment-persisted")]
      : [verifyPrompt(event.agentMode), decision("continuation-persisted")]);
    case "NEW_USER_CYCLE": return onNewUserCycle(state, event.originUserID, event.sameBranch);
    case "COMPACTION_STARTED": return result(state.compactionActive ? state : { ...state, compactionActive: true }, [decision("compaction-started")]);
    case "COMPACTION_COMPLETED": return result({ ...state, compactionActive: false }, [decision("compaction-completed")]);
    case "TRACE_PERSISTED": return result(state, [decision("trace-recorded")]);
    case "EFFECT_ERROR": return result({
      ...state,
      phase: "ERROR",
      inflightAssistantID: null,
      lastTerminalAssistantID: state.lastTerminalAssistantID === state.inflightAssistantID ? null : state.lastTerminalAssistantID,
    }, [decision("moderation-error"), toast("error")]);
    case "REPLAY": return onReplay(state, event.turn);
  }
}

function onReplay(state: ModerationState, turn: TurnFact): TransitionResult {
  const skip = eligibilitySkip(turn);
  if (turn.assistantID === null || skip !== null) {
    return eligibilityResult({ ...state, phase: "IDLE", pendingContext: null }, "REPLAY", skip ?? { flag: "nonterminal", decisionType: "ignored-nonterminal" });
  }
  return result({
    ...state,
    phase: "CLASSIFYING",
    inflightAssistantID: turn.assistantID,
    pendingContext: {
      assistantID: turn.assistantID,
      userMessageID: turn.userMessageID,
      agentMode: turn.agentMode,
      todosOpen: turn.todosOpen,
    },
  }, [decision("checking"), toast("checking"), classify()]);
}

function onTurnEnded(state: ModerationState, turn: TurnFact): TransitionResult {
  return result({
    ...state,
    phase: "OBSERVING",
    inflightAssistantID: turn.assistantID,
    pendingContext: turn.assistantID === null ? null : {
      assistantID: turn.assistantID,
      userMessageID: turn.userMessageID,
      agentMode: turn.agentMode,
      todosOpen: turn.todosOpen,
    },
  }, [loadContext()]);
}

function onContextLoaded(state: ModerationState, turn: TurnFact, originUserID: string | null): TransitionResult {
  const next = withContext(state, turn, originUserID);
  const skip = eligibilitySkip(turn);
  if (skip !== null) {
    return eligibilityResult({ ...next, phase: "IDLE", pendingContext: null }, "CONTEXT_LOADED", skip);
  }
  if (turn.rootBlocked) {
    const blocker = { reason: "AWAITING_OPERATOR" as const, originUserID: originUserID ?? next.realUserCycleID };
    return result({ ...next, phase: "IDLE", blocker, pendingContext: null }, [decision("root-handoff", blocker.reason), trace(undefined, undefined, { line: OPERATOR_LINE }), toast(toastKind(blocker.reason))]);
  }
  if (turn.blockerDiscussion) {
    return result({ ...next, phase: "IDLE", pendingContext: null }, [decision("blocker-discussion")]);
  }
  return result({ ...next, phase: "CLASSIFYING", pendingContext: null }, [decision("checking"), toast("checking"), classify()]);
}

function onVerdict(state: ModerationState, verdict: Verdict, agentMode: AgentMode, originUserID: string | null, escalationLimit: number): TransitionResult {
  const terminal = terminalState(state);
  if (verdict.decision === "AGENT_COMPLETE") {
    return result(terminal, [decision("moderation-complete"), trace(verdict, agentMode), toast("complete")]);
  }
  if (verdict.decision === "AGENT_BLOCKED") {
    if (verdict.reasonCode !== "AWAITING_USER" && verdict.reasonCode !== "AWAITING_OPERATOR") {
      throw new ModerationStateError(`blocked verdict carries reason '${verdict.reasonCode}'`);
    }
    const blocker = { reason: verdict.reasonCode, originUserID: originUserID ?? state.realUserCycleID };
    return result({ ...terminal, blocker }, [
      decision(verdict.reasonCode === "AWAITING_OPERATOR" ? "moderation-awaiting-operator" : "moderation-awaiting-user", blocker.reason),
      trace(verdict, agentMode),
      toast(toastKind(blocker.reason)),
    ]);
  }
  if (verdict.decision === "AGENT_STOPPED") {
    return result(terminal, [decision("moderation-user-stop"), trace(verdict, agentMode), toast("user-stop")]);
  }
  const count = verdict.decision === "AGENT_STALLED" ? state.consecutiveNoProgressCount + 1 : state.consecutiveNoProgressCount;
  if (count >= escalationLimit) {
    return result({ ...state, phase: "ALIGNING", consecutiveNoProgressCount: count }, [decision("moderation-aligning", "stall-limit"), toast("aligning"), alignTasks()]);
  }
  return result({ ...state, phase: "CONTINUING", consecutiveNoProgressCount: count }, [decision("moderation-continue"), toast("continuing"), sendContinuation(agentMode)]);
}

function onAlignmentResult(
  state: ModerationState,
  action: "prompt_agent" | "show_user",
  feedback: string,
  selector: string,
  agentMode: AgentMode,
): TransitionResult {
  if (action === "prompt_agent") {
    return result({
      ...state,
      phase: "CONTINUING",
      consecutiveNoProgressCount: 0,
    }, [decision("moderation-aligned-agent", "prompt-agent"), toast("aligned"), sendAlignment(feedback, selector, agentMode)]);
  }
  return result(terminalState(state), [
    decision("moderation-aligned-user", "show-user"),
    toast("aligned"),
    trace(undefined, undefined, { alignment: { feedback, selector } }),
  ]);
}

function onNewUserCycle(state: ModerationState, originUserID: string | null, sameBranch: boolean): TransitionResult {
  return result({
    ...state,
    phase: state.phase === "CLASSIFYING" || state.phase === "CONTINUING" ? "IDLE" : state.phase,
    inflightAssistantID: null,
    realUserCycleID: originUserID ?? state.realUserCycleID,
    consecutiveNoProgressCount: 0,
    blocker: sameBranch ? state.blocker : null,
    pendingContext: null,
  }, [decision("new-user-cycle", "new-user-cycle")]);
}

function withContext(state: ModerationState, turn: TurnFact, originUserID: string | null): ModerationState {
  return {
    ...state,
    inflightAssistantID: turn.assistantID ?? state.inflightAssistantID,
    realUserCycleID: originUserID ?? state.realUserCycleID,
    consecutiveNoProgressCount: turn.newCycle ? 0 : state.consecutiveNoProgressCount,
    blocker: turn.newCycle && !turn.blockerDiscussion ? null : state.blocker,
  };
}

function terminalState(state: ModerationState): ModerationState {
  return {
    ...state,
    phase: "IDLE",
    inflightAssistantID: null,
    lastTerminalAssistantID: state.inflightAssistantID ?? state.lastTerminalAssistantID,
    blocker: null,
    consecutiveNoProgressCount: 0,
    compactionActive: false,
    pendingContext: null,
  };
}

function result(state: ModerationState, effects: Effect[]): TransitionResult {
  return {
    state,
    effects,
    ignored: false,
    transition: { previousPhase: state.phase, event: "", nextPhase: state.phase },
  };
}

function ignored(state: ModerationState, event: ModerationEvent): TransitionResult {
  return { state, effects: [decision("ignored-outside-phase", "outside-phase")], ignored: true, transition: { previousPhase: state.phase, event: event.type, nextPhase: state.phase } };
}

function eligibilitySkip(turn: TurnFact): { flag: string; decisionType: DecisionType } | null {
  return ELIGIBILITY.find((row) => row.match(turn)) ?? null;
}

function eligibilityResult(state: ModerationState, event: string, skip: { flag: string; decisionType: DecisionType }): TransitionResult {
  return { state, effects: [decision(skip.decisionType, skip.flag)], ignored: true, transition: { previousPhase: state.phase, event, nextPhase: state.phase } };
}

function decision(decisionType: DecisionType, reason?: string): Effect {
  return reason === undefined ? { type: "WRITE_DECISION", decisionType } : { type: "WRITE_DECISION", decisionType, reason };
}

function trace(verdict?: Verdict, agentMode?: AgentMode, extra: { line?: string; withTodos?: boolean; alignment?: AlignmentTrace } = {}): Effect {
  if (verdict === undefined && extra.line === undefined && extra.alignment === undefined) {
    throw new ModerationStateError("trace requires a verdict, a line, or an alignment ruling");
  }
  return {
    type: "WRITE_TRACE",
    verdict,
    ...(agentMode === undefined ? {} : { agentMode }),
    ...(extra.line === undefined ? {} : { line: extra.line }),
    ...(extra.withTodos === true ? { withTodos: true } : {}),
    ...(extra.alignment === undefined ? {} : { alignment: extra.alignment }),
  };
}

function alignTasks(): Effect {
  return { type: "ALIGN_TASKS" };
}

function sendAlignment(feedback: string, selector: string, agentMode: AgentMode): Effect {
  return { type: "SEND_ALIGNMENT", action: "prompt_agent", feedback, selector, agentMode };
}

function toast(kind: ToastKind): Effect {
  return { type: "SHOW_TOAST", kind };
}

function classify(): Effect {
  return { type: "CLASSIFY" };
}

function sendContinuation(agentMode: AgentMode): Effect {
  return { type: "SEND_CONTINUATION", agentMode };
}

function verifyPrompt(agentMode: AgentMode, expected?: string): Effect {
  return expected === undefined ? { type: "VERIFY_PROMPT", agentMode } : { type: "VERIFY_PROMPT", agentMode, expected };
}

function loadContext(): Effect {
  return { type: "LOAD_CONTEXT" };
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isHandoffReason(value: unknown): value is HandoffReason {
  return typeof value === "string" && (HANDOFF_REASONS as readonly string[]).includes(value);
}

function isBlocker(value: unknown): value is ModerationState["blocker"] {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const blocker = value as Record<string, unknown>;
  if (!isNullableString(blocker.originUserID)) return false;
  return isHandoffReason(blocker.reason) || Object.hasOwn(PRIOR_BLOCKER_SOURCES, String(blocker.source));
}

function isContextFact(value: unknown): value is ModerationState["pendingContext"] {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const fact = value as Record<string, unknown>;
  return typeof fact.assistantID === "string"
    && isNullableString(fact.userMessageID)
    && (fact.agentMode === "build" || fact.agentMode === "answer")
    && typeof fact.todosOpen === "number";
}
