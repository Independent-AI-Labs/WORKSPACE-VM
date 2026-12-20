import test from "node:test";
import assert from "node:assert/strict";
import { OPERATOR_LINE } from "../src/prompt.ts";
import { createInitialState, isValidState, normalizeRestoredState, transition } from "../src/fsm.ts";
import { ESCALATION_LIMIT, type ModerationState, type TurnFact, type Verdict } from "../src/types.ts";

const turn: TurnFact = {
  assistantID: "a1",
  userMessageID: "u1",
  agentMode: "build",
  todosOpen: 0,
  terminal: true,
  duplicate: false,
  compaction: false,
  assistantError: false,
  userNewer: false,
  moderatorTrace: false,
  planMode: false,
  rootBlocked: false,
  blockerDiscussion: false,
  newCycle: true,
};

function verdict(decision: Verdict["decision"], reasonCode: Verdict["reasonCode"]): Verdict {
  return { decision, reasonCode };
}

function verdictEvent(decision: Verdict["decision"], reasonCode: Verdict["reasonCode"], agentMode: "build" | "answer" = "build") {
  return { type: "VERDICT" as const, verdict: verdict(decision, reasonCode), capture: { selector: "p/m", attempts: 1, durationMs: 1, input: null, prompt: null, systemSha256: null }, originUserID: "u1", agentMode };
}

function observing(): ModerationState {
  const busy = transition(createInitialState(), { type: "STATUS_BUSY" });
  return transition(busy.state, { type: "TURN_ENDED", turn }).state;
}

test("busy moves idle to observing", () => {
  const result = transition(createInitialState(), { type: "STATUS_BUSY" });
  assert.equal(result.state.phase, "OBSERVING");
  assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: "status-busy" }]);
});

test("turn end loads context and writes no decision", () => {
  const result = transition(observing(), { type: "TURN_ENDED", turn });
  assert.equal(result.state.inflightAssistantID, "a1");
  assert.deepEqual(result.effects.map((effect) => effect.type), ["LOAD_CONTEXT"]);
});

test("valid context starts classification", () => {
  const result = transition(observing(), { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] });
  assert.equal(result.state.phase, "CLASSIFYING");
  assert.ok(result.effects.some((effect) => effect.type === "CLASSIFY"));
});

test("answer mode does not override a blocker", () => {
  const answerTurn = { ...turn, agentMode: "answer" as const };
  const classifying = transition(observing(), { type: "CONTEXT_LOADED", turn: answerTurn, originUserID: "u1", todos: [] }).state;
  const result = transition(classifying, verdictEvent("AGENT_BLOCKED", "AWAITING_USER", "answer"));
  assert.equal(result.state.blocker?.reason, "AWAITING_USER");
  assert.ok(result.effects.some((effect) => effect.type === "WRITE_TRACE"));
});

test("operator handoff carries its reason into the blocker, decision and toast", () => {
  const classifying = transition(observing(), { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] }).state;
  const result = transition(classifying, verdictEvent("AGENT_BLOCKED", "AWAITING_OPERATOR"));
  assert.equal(result.state.blocker?.reason, "AWAITING_OPERATOR");
  const write = result.effects.find((effect) => effect.type === "WRITE_DECISION");
  assert.deepEqual(write?.type === "WRITE_DECISION" ? [write.decisionType, write.reason] : [], ["moderation-awaiting-operator", "AWAITING_OPERATOR"]);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "operator-handoff"), true);
  const user = transition(classifying, verdictEvent("AGENT_BLOCKED", "AWAITING_USER"));
  const userWrite = user.effects.find((effect) => effect.type === "WRITE_DECISION");
  assert.deepEqual(userWrite?.type === "WRITE_DECISION" ? [userWrite.decisionType, userWrite.reason] : [], ["moderation-awaiting-user", "AWAITING_USER"]);
  assert.equal(user.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "awaiting-user"), true);
});

test("prior blocker sources restore as handoff reasons", () => {
  const base = createInitialState();
  const prior = { ...base, blocker: { source: "operator-handoff", originUserID: "u1" } };
  assert.equal(isValidState(prior), true);
  assert.equal(normalizeRestoredState(prior as unknown as ModerationState).blocker?.reason, "AWAITING_OPERATOR");
  const priorUser = { ...base, blocker: { source: "agent-blocked", originUserID: "u1" } };
  assert.equal(normalizeRestoredState(priorUser as unknown as ModerationState).blocker?.reason, "AWAITING_USER");
  assert.equal(isValidState({ ...base, blocker: { reason: "AWAITING_NOBODY", originUserID: null } }), false);
});

test("escalation limit is 32 stalled verdicts", () => {
  assert.equal(ESCALATION_LIMIT, 32);
});

function aligning(): ModerationState {
  let state = observing();
  state = transition(state, { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] }).state;
  for (let i = 0; i < ESCALATION_LIMIT - 1; i += 1) {
    state = transition(state, verdictEvent("AGENT_STALLED", "NO_PROGRESS")).state;
    state = { ...state, phase: "CLASSIFYING", inflightAssistantID: `a${i + 2}` };
  }
  return transition(state, verdictEvent("AGENT_STALLED", "NO_PROGRESS")).state;
}

test("escalation limit stalled verdict starts Task Alignment", () => {
  let state = observing();
  state = transition(state, { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] }).state;
  for (let i = 0; i < ESCALATION_LIMIT - 1; i += 1) {
    state = transition(state, verdictEvent("AGENT_STALLED", "NO_PROGRESS")).state;
    state = { ...state, phase: "CLASSIFYING", inflightAssistantID: `a${i + 2}` };
  }
  const result = transition(state, verdictEvent("AGENT_STALLED", "NO_PROGRESS"));
  assert.equal(result.state.phase, "ALIGNING");
  assert.equal(result.state.consecutiveNoProgressCount, ESCALATION_LIMIT);
  assert.ok(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "aligning"));
  assert.ok(result.effects.some((effect) => effect.type === "ALIGN_TASKS"));
  assert.equal(result.effects.some((effect) => effect.type === "WRITE_TRACE"), false);
  assert.equal(result.effects.some((effect) => effect.type === "SEND_CONTINUATION"), false);
  assert.ok(result.effects.some((effect) => effect.type === "WRITE_DECISION" && effect.decisionType === "moderation-aligning"));
});

test("Task Alignment prompt_agent sends guidance and resets the count", () => {
  const result = transition(aligning(), {
    type: "ALIGNMENT_RESULT",
    action: "prompt_agent",
    feedback: "Fix the parser and rerun the failing test.",
    selector: "p/m",
    agentMode: "build",
  });
  assert.equal(result.state.phase, "CONTINUING");
  assert.equal(result.state.consecutiveNoProgressCount, 0);
  const send = result.effects.find((effect) => effect.type === "SEND_ALIGNMENT");
  assert.equal(send?.type === "SEND_ALIGNMENT" ? send.feedback : "", "Fix the parser and rerun the failing test.");
  assert.equal(send?.type === "SEND_ALIGNMENT" ? send.action : "", "prompt_agent");
  const persisted = transition(result.state, { type: "PROMPT_PERSISTED", agentMode: "build", prompt: "alignment" });
  const verify = persisted.effects.find((effect) => effect.type === "VERIFY_PROMPT");
  assert.equal(verify?.type === "VERIFY_PROMPT" ? verify.expected : "", "Task Alignment:");
});

test("Task Alignment show_user writes a passive trace and becomes idle", () => {
  const result = transition(aligning(), {
    type: "ALIGNMENT_RESULT",
    action: "show_user",
    feedback: "The operator must provide the missing API key.",
    selector: "p/m",
    agentMode: "build",
  });
  assert.equal(result.state.phase, "IDLE");
  assert.equal(result.state.consecutiveNoProgressCount, 0);
  assert.equal(result.effects.some((effect) => effect.type === "SEND_ALIGNMENT"), false);
  const trace = result.effects.find((effect) => effect.type === "WRITE_TRACE");
  assert.equal(trace?.type === "WRITE_TRACE" ? trace.alignment?.feedback : "", "The operator must provide the missing API key.");
});

test("work-remains rulings send one continuation and complete writes one trace", () => {
  const classifying = transition(observing(), { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] }).state;
  const continuing = transition(classifying, verdictEvent("AGENT_CONTINUING", "WORK_REMAINS"));
  assert.equal(continuing.effects.some((effect) => effect.type === "WRITE_TRACE"), false);
  assert.equal(continuing.effects.some((effect) => effect.type === "SEND_CONTINUATION"), true);
  const complete = transition(classifying, verdictEvent("AGENT_COMPLETE", "WORK_COMPLETE"));
  const completeTrace = complete.effects.find((effect) => effect.type === "WRITE_TRACE");
  if (completeTrace?.type !== "WRITE_TRACE") throw new Error("missing complete trace");
  assert.equal(completeTrace.withTodos, undefined);
});

test("compaction toggles durable flag", () => {
  const started = transition(createInitialState(), { type: "COMPACTION_STARTED" });
  assert.equal(started.state.compactionActive, true);
  const completed = transition(started.state, { type: "COMPACTION_COMPLETED" });
  assert.equal(completed.state.compactionActive, false);
});

test("null ancestor still classifies", () => {
  const result = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, userMessageID: null }, originUserID: null, todos: [] });
  assert.equal(result.state.phase, "CLASSIFYING");
  assert.equal(result.ignored, false);
});

test("turn end while idle is outside phase", () => {
  const result = transition(createInitialState(), { type: "TURN_ENDED", turn });
  assert.equal(result.ignored, true);
  assert.equal(result.state.phase, "IDLE");
  assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: "ignored-outside-phase", reason: "outside-phase" }]);
});

test("eligibility writes one named decision", () => {
  const cases: { patch: Partial<TurnFact>; decisionType: string; reason: string }[] = [
    { patch: { terminal: false }, decisionType: "ignored-nonterminal", reason: "nonterminal" },
    { patch: { assistantError: true }, decisionType: "ignored-assistant-error", reason: "assistant-error" },
    { patch: { planMode: true }, decisionType: "ignored-plan-mode", reason: "plan-mode" },
    { patch: { compaction: true }, decisionType: "ignored-compaction", reason: "compaction" },
    { patch: { userNewer: true }, decisionType: "ignored-newer-user", reason: "newer-user" },
    { patch: { moderatorTrace: true }, decisionType: "ignored-moderator-trace", reason: "moderator-trace" },
    { patch: { duplicate: true }, decisionType: "ignored-duplicate", reason: "duplicate" },
  ];
  for (const item of cases) {
    const result = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, ...item.patch }, originUserID: "u1", todos: [] });
    assert.equal(result.ignored, true);
    assert.equal(result.state.phase, "IDLE");
    assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: item.decisionType, reason: item.reason }]);
  }
});

test("cancelled resets every phase without follow-up effects", () => {
  const classifying = transition(observing(), { type: "CONTEXT_LOADED", turn, originUserID: "u1", todos: [] }).state;
  const states = [
    createInitialState(),
    observing(),
    classifying,
    { ...classifying, phase: "ALIGNING" as const },
    { ...classifying, phase: "CONTINUING" as const },
    { ...classifying, phase: "ERROR" as const },
  ];
  for (const state of states) {
    const result = transition(state, { type: "CANCELLED", reason: "user" });
    assert.equal(result.ignored, false);
    assert.equal(result.state.phase, "IDLE");
    assert.equal(result.state.inflightAssistantID, null);
    assert.equal(result.state.pendingContext, null);
    assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: "cancelled", reason: "cancelled" }]);
  }
});

function loaded(extra: Partial<TurnFact> = {}): ModerationState {
  return transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, ...extra }, originUserID: "u1", todos: [] }).state;
}

function capture() {
  return { selector: "p/m", attempts: 1, durationMs: 1, input: null, prompt: null, systemSha256: null };
}

test("nonterminal wins over later flags", () => {
  const result = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, terminal: false, duplicate: true, planMode: true }, originUserID: "u1", todos: [] });
  assert.equal(result.effects[0]?.type === "WRITE_DECISION" ? result.effects[0].decisionType : "", "ignored-nonterminal");
});

test("root block writes a handoff and does not classify", () => {
  const result = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, rootBlocked: true }, originUserID: "u1", todos: [] });
  assert.equal(result.state.blocker?.reason, "AWAITING_OPERATOR");
  assert.deepEqual(result.effects.map((effect) => effect.type), ["WRITE_DECISION", "WRITE_TRACE", "SHOW_TOAST"]);
  assert.equal(result.effects.some((effect) => effect.type === "WRITE_DECISION" && effect.reason === "AWAITING_OPERATOR"), true);
  const trace = result.effects.find((effect) => effect.type === "WRITE_TRACE");
  assert.equal(trace?.type === "WRITE_TRACE" ? trace.line : "", OPERATOR_LINE);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "operator-handoff"), true);
  assert.equal(result.effects.some((effect) => effect.type === "CLASSIFY"), false);
});

test("blocker discussion does not classify", () => {
  const result = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, blockerDiscussion: true }, originUserID: "u1", todos: [] });
  assert.equal(result.state.phase, "IDLE");
  assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: "blocker-discussion" }]);
});

test("user stop writes one visible trace and no continuation", () => {
  const result = transition(loaded(), verdictEvent("AGENT_STOPPED", "USER_STOP"));
  assert.deepEqual(result.effects.map((effect) => effect.type), ["WRITE_DECISION", "WRITE_TRACE", "SHOW_TOAST"]);
  assert.equal(result.effects.some((effect) => effect.type === "SEND_CONTINUATION"), false);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "user-stop"), true);
});

test("blocker keeps a later continue as a continuing verdict", () => {
  const blocked = transition(loaded(), verdictEvent("AGENT_BLOCKED", "AWAITING_USER")).state;
  const again = { ...blocked, phase: "CLASSIFYING" as const, inflightAssistantID: "a2" };
  const result = transition(again, verdictEvent("AGENT_CONTINUING", "WORK_REMAINS"));
  assert.equal(result.effects.some((effect) => effect.type === "WRITE_DECISION" && effect.decisionType === "moderation-continue"), true);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "continuing"), true);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "complete"), false);
});

test("answer mode continuing carries the answer mode into the corrective effects", () => {
  const classifying = transition(observing(), { type: "CONTEXT_LOADED", turn: { ...turn, agentMode: "answer" }, originUserID: "u1", todos: [] }).state;
  const result = transition(classifying, verdictEvent("AGENT_CONTINUING", "WORK_REMAINS", "answer"));
  const send = result.effects.find((effect) => effect.type === "SEND_CONTINUATION");
  assert.equal(send?.type === "SEND_CONTINUATION" ? send.agentMode : "", "answer");
  assert.equal(result.effects.some((effect) => effect.type === "WRITE_TRACE"), false);
  const persisted = transition({ ...result.state, phase: "CONTINUING" }, { type: "PROMPT_PERSISTED", agentMode: "answer", prompt: "continuation" });
  const verify = persisted.effects.find((effect) => effect.type === "VERIFY_PROMPT");
  assert.equal(verify?.type === "VERIFY_PROMPT" ? verify.agentMode : "", "answer");
});

test("build mode continuing carries the build mode into the corrective effects", () => {
  const result = transition(loaded(), verdictEvent("AGENT_CONTINUING", "WORK_REMAINS"));
  const send = result.effects.find((effect) => effect.type === "SEND_CONTINUATION");
  assert.equal(send?.type === "SEND_CONTINUATION" ? send.agentMode : "", "build");
  assert.equal(result.effects.some((effect) => effect.type === "WRITE_TRACE"), false);
});

test("new user cycle clears a blocker unless the branch matches", () => {
  const blocked = transition(loaded(), verdictEvent("AGENT_BLOCKED", "AWAITING_OPERATOR")).state;
  const cleared = transition(blocked, { type: "NEW_USER_CYCLE", originUserID: "u2", sameBranch: false });
  assert.equal(cleared.state.blocker, null);
  assert.equal(cleared.state.realUserCycleID, "u2");
  const kept = transition(blocked, { type: "NEW_USER_CYCLE", originUserID: "u1", sameBranch: true });
  assert.equal(kept.state.blocker?.reason, "AWAITING_OPERATOR");
});

test("replay skip uses the eligibility name", () => {
  const result = transition(createInitialState(), { type: "REPLAY", turn: { ...turn, duplicate: true } });
  assert.equal(result.ignored, true);
  assert.equal(result.state.phase, "IDLE");
  assert.deepEqual(result.effects, [{ type: "WRITE_DECISION", decisionType: "ignored-duplicate", reason: "duplicate" }]);
});

test("effect error drops an unfinished assistant identity", () => {
  const classifying = loaded();
  const result = transition(classifying, { type: "EFFECT_ERROR", error: "classifier down" });
  assert.equal(result.state.phase, "ERROR");
  assert.equal(result.state.inflightAssistantID, null);
  assert.equal(result.state.lastTerminalAssistantID, null);
  assert.equal(result.effects.some((effect) => effect.type === "SHOW_TOAST" && effect.kind === "error"), true);
});

test("invalid state is rejected", () => {
  assert.equal(isValidState({ phase: "BROKEN" }), false);
});

test("restore clears transient fields", () => {
  const restored = normalizeRestoredState({ ...createInitialState(), phase: "CLASSIFYING", inflightAssistantID: "a1", compactionActive: true });
  assert.equal(restored.phase, "IDLE");
  assert.equal(restored.inflightAssistantID, null);
  assert.equal(restored.compactionActive, false);
});
