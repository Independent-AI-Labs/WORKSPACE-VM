import { DEFAULT_MODERATOR_CONFIG } from "./moderator-config.ts";

export type Phase = "IDLE" | "OBSERVING" | "CLASSIFYING" | "ALIGNING" | "CONTINUING" | "ERROR";

export type StallAction = "prompt_agent" | "show_user";

export type TodoAction = "allow" | "block";

export type AlignmentAction = StallAction | TodoAction;

export type AgentMode = "build" | "answer";

export type HandoffReason = "AWAITING_USER" | "AWAITING_OPERATOR";

export type VerdictDecision = "AGENT_COMPLETE" | "AGENT_CONTINUING" | "AGENT_STALLED" | "AGENT_BLOCKED" | "AGENT_STOPPED";

export type ReasonCode = "WORK_COMPLETE" | "WORK_REMAINS" | "NO_PROGRESS" | HandoffReason | "USER_STOP";

export const ESCALATION_LIMIT = DEFAULT_MODERATOR_CONFIG.limits.escalationLimit;

export interface Blocker {
  reason: HandoffReason;
  originUserID: string | null;
}

export interface ContextFact {
  assistantID: string;
  userMessageID: string | null;
  agentMode: AgentMode;
  todosOpen: number;
}

export interface ModerationState {
  phase: Phase;
  inflightAssistantID: string | null;
  lastTerminalAssistantID: string | null;
  realUserCycleID: string | null;
  consecutiveNoProgressCount: number;
  blocker: Blocker | null;
  compactionActive: boolean;
  pendingContext: ContextFact | null;
}

export interface MessageInfo {
  id?: string;
  role: "user" | "assistant";
  parentID?: string;
  sessionID?: string;
  agent?: string;
  mode?: string;
  finish?: string;
  error?: unknown;
  summary?: boolean;
  time?: { created?: number };
  path?: { cwd?: string };
}

export interface MessagePart {
  type?: string;
  text?: string;
  synthetic?: boolean;
  tool?: string;
  metadata?: Record<string, unknown>;
  filename?: string;
  mime?: string;
  prompt?: string;
  description?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface SessionScope {
  directory: string;
  parentRequests: string[];
  parentDecisions: string[];
}

export interface CaseExtras {
  earlierSteps: readonly string[];
  decisions: readonly string[];
  moderatorFeedback: readonly string[];
  planMode: boolean;
  scope?: SessionScope;
}

export interface MessageFact {
  info: MessageInfo;
  parts: MessagePart[];
}

export interface TodoFact {
  content?: string;
  status?: string;
  priority?: string;
}

export interface Verdict {
  decision: VerdictDecision;
  reasonCode: ReasonCode;
}

export interface ClassifierCapture {
  selector: string;
  attempts: number;
  durationMs: number;
  input: Record<string, unknown> | null;
  prompt: string | null;
  systemSha256: string | null;
  failures?: string[];
}

export interface ClassifierOutcome {
  verdict?: Verdict;
  error?: string;
  capture: ClassifierCapture;
}

export type DecisionType =
  | "status-busy"
  | "checking"
  | "moderation-complete"
  | "moderation-awaiting-user"
  | "moderation-awaiting-operator"
  | "moderation-user-stop"
  | "moderation-aligning"
  | "moderation-aligned-agent"
  | "moderation-aligned-user"
  | "moderation-continue"
  | "moderation-error"
  | "root-handoff"
  | "blocker-discussion"
  | "ignored-outside-phase"
  | "ignored-nonterminal"
  | "ignored-assistant-error"
  | "ignored-plan-mode"
  | "ignored-compaction"
  | "ignored-newer-user"
  | "ignored-moderator-trace"
  | "ignored-duplicate"
  | "cancelled"
  | "new-user-cycle"
  | "trace-recorded"
  | "continuation-persisted"
  | "alignment-persisted"
  | "compaction-started"
  | "compaction-completed";

export type ToastKind = "checking" | "complete" | "awaiting-user" | "user-stop" | "operator-handoff" | "continuing" | "aligning" | "aligned" | "error";

export interface AlignmentTrace {
  feedback: string;
  selector: string;
}

export type PersistedPrompt = "continuation" | "alignment";

export type Effect =
  | { type: "LOAD_CONTEXT" }
  | { type: "CLASSIFY" }
  | { type: "ALIGN_TASKS" }
  | { type: "WRITE_TRACE"; verdict?: Verdict; agentMode?: AgentMode; line?: string; withTodos?: boolean; alignment?: AlignmentTrace }
  | { type: "SEND_CONTINUATION"; agentMode: AgentMode }
  | { type: "SEND_ALIGNMENT"; action: "prompt_agent"; feedback: string; selector: string; agentMode: AgentMode }
  | { type: "VERIFY_PROMPT"; agentMode: AgentMode; expected?: string }
  | { type: "SHOW_TOAST"; kind: ToastKind }
  | { type: "WRITE_DECISION"; decisionType: DecisionType; reason?: string };

export interface TurnFact {
  assistantID: string | null;
  userMessageID: string | null;
  agentMode: AgentMode;
  todosOpen: number;
  terminal: boolean;
  duplicate: boolean;
  compaction: boolean;
  assistantError: boolean;
  userNewer: boolean;
  moderatorTrace: boolean;
  planMode: boolean;
  rootBlocked: boolean;
  blockerDiscussion: boolean;
  newCycle: boolean;
}

export type ModerationEvent = { sessionID?: string } & (
  | { type: "STATUS_BUSY" }
  | { type: "TURN_ENDED"; turn: TurnFact }
  | { type: "CONTEXT_LOADED"; turn: TurnFact; originUserID: string | null; todos: TodoFact[] }
  | { type: "VERDICT"; verdict: Verdict; capture: ClassifierCapture; originUserID: string | null; agentMode: AgentMode }
  | { type: "ALIGNMENT_RESULT"; action: StallAction; feedback: string; selector: string; agentMode: AgentMode }
  | { type: "CANCELLED"; reason: string }
  | { type: "PROMPT_PERSISTED"; agentMode: AgentMode; prompt: PersistedPrompt }
  | { type: "NEW_USER_CYCLE"; originUserID: string | null; sameBranch: boolean }
  | { type: "COMPACTION_STARTED" }
  | { type: "COMPACTION_COMPLETED" }
  | { type: "TRACE_PERSISTED" }
  | { type: "EFFECT_ERROR"; error: string }
  | { type: "REPLAY"; turn: TurnFact }
);

export interface TransitionMeta {
  previousPhase: Phase;
  event: string;
  nextPhase: Phase;
}

export interface TransitionResult {
  state: ModerationState;
  effects: Effect[];
  ignored: boolean;
  transition: TransitionMeta;
}
