/**
 * transcript.ts  (PHASE 0 SPIKE: not wired into anything)
 *
 * A pure projector from a thread's journal (`JournalEntry<WireEvent | UserMessageEvent>`) to the
 * thread record Geode builds today: the message list plus the handful of fields orchestrators read
 * (`updatedAt`, `status`, `lastError`, pending cards). It exists to answer one question from the
 * ADR "daemon-native coordination plane": can the daemon (or any client) rebuild what
 * `ThreadManager.buildSessionCallbacks` builds, from the journal alone?
 *
 * Every rule below is a transcription of a specific `ThreadManager` callback; the comment on each
 * `case` names it. Where the real code consults state that the journal does not carry (a random
 * `crypto.randomUUID()` message id, `Date.now()` instead of the pinned clock, a human clicking
 * "approve"), the projector picks the closest deterministic choice and the differential harness
 * (test/unit/transcript-parity.test.ts) reports the gap as a classified discrepancy.
 *
 * Purity: no I/O, no clock reads, no randomness. Same entries in, same thread out.
 */
import type { ChatMessage, ImageAttachment, ThreadStatus, ToolCallRecord } from '../types';
import type { JournalEntry } from './journal';
import type { WireEvent } from './sessionEvents';

/**
 * The user side of the journal. Phase 0 synthesized it from `session.send`; Phase 1 journals it for real
 * (`ThreadHost.send` appends it on accept when `coordination.enabled`), keyed by the send's `userMessageUuid`.
 */
export type UserMessageEvent = Extract<WireEvent, { name: 'user_message' }>;

/**
 * Every event the projector reads. A daemon with the coordination plane stamps a `messageId` (a random UUID it mints
 * at append time) on events that become transcript rows: `onMessage`, `onCompact` and `notice`.
 */
export type TranscriptEvent = WireEvent;
export type TranscriptEntry = JournalEntry<TranscriptEvent>;

/** The slice of `Thread` the projector owns. */
export interface ProjectedThread {
  messages: ChatMessage[];
  updatedAt: number;
  status: ThreadStatus;
  lastError?: string;
  sessionId?: string;
  /** Human review flag. `onDone` clears it; only a human sets it, which the journal cannot say. */
  reviewed: boolean;
  pendingPlan?: string;
  pendingQuestions?: unknown;
  authRequired?: { message: string; at: number };
  /** Tool-result images waiting to attach to the next assistant message. */
  pendingToolResultImages: Array<{ mediaType: string; data: string }>;
  /** User message ids not yet settled by done/interrupted/error (the interrupt rollback set). */
  pendingUserMessageIds: string[];
  /** Latest value of every `thread.meta` field the journal carries (goal, title, autoTitle, ...). */
  meta: Record<string, unknown>;
  /** Fence of the latest `thread.adopted`; absent for a thread the daemon never adopted. */
  homeEpoch?: number;
}

export interface ProjectorOptions {
  /** `thread.createdAt`; the initial `updatedAt`. */
  createdAt: number;
  /** Harness stamped on assistant messages (`agentHarnessAtStart`). Default 'claude'. */
  agentHarness?: ChatMessage['agentHarness'];
  /**
   * How an unfinished-turn message id is derived. Default `m<seq>`: deterministic, so two clients
   * (or a daemon and a client) agree. `ThreadManager` uses random UUIDs, which no projector can match.
   */
  idFor?: (kind: 'assistant' | 'compact' | 'notice', seq: number) => string;
}

export interface ProjectorState {
  thread: ProjectedThread;
  /** Agent-task ids seen in `onTaskStarted` (those bump `updatedAt` through `persistAgentRuns`). */
  agentTaskIds: Set<string>;
  /** `RemoteHarnessSession.unavailableNoticeShown`: one "host tools unavailable" notice per turn. */
  unavailableNoticeShown: boolean;
  /** Request ids of question cards currently open (a `request_resolved` closes only these). */
  openQuestionIds: Set<string>;
  /** Latest `session.state.turnInFlight` (what `ThreadManager.isRunning` reads for a remote thread). */
  turnInFlight: boolean;
  lastSeq: number;
  /** `thread.adopted` seed: `updatedAt` never projects below it. */
  seedUpdatedAt: number;
  opts: Required<Pick<ProjectorOptions, 'createdAt'>> & ProjectorOptions;
}

const TOOL_SETTLE_WINDOW = 50;

export function initialProjection(opts: ProjectorOptions): ProjectorState {
  return {
    thread: {
      messages: [],
      updatedAt: opts.createdAt,
      status: 'waiting',
      reviewed: false,
      pendingToolResultImages: [],
      pendingUserMessageIds: [],
      meta: {},
    },
    agentTaskIds: new Set(),
    unavailableNoticeShown: false,
    openQuestionIds: new Set(),
    turnInFlight: false,
    lastSeq: 0,
    seedUpdatedAt: 0,
    opts,
  };
}

/** Fold a whole journal. Entries must be in seq order (a journal's replay already is). */
export function projectTranscript(entries: readonly TranscriptEntry[], opts: ProjectorOptions): ProjectedThread {
  const state = initialProjection(opts);
  for (const e of entries) applyEntry(state, e);
  return state.thread;
}

/** Incremental form: apply one entry to `state` in place. Idempotent per seq (a replayed seq is ignored). */
export function applyEntry(state: ProjectorState, entry: TranscriptEntry): void {
  if (entry.seq <= state.lastSeq) return;
  state.lastSeq = entry.seq;
  applyEvent(state, entry);
  // Adoption seeds the review cursor: the projection is max(seed, projected), so an assignment (a user message)
  // that predates what the previous home knew cannot move `updatedAt` backwards.
  if (state.seedUpdatedAt > state.thread.updatedAt) state.thread.updatedAt = state.seedUpdatedAt;
}

function applyEvent(state: ProjectorState, entry: TranscriptEntry): void {
  const t = state.thread;
  const ts = entry.ts;
  const ev = entry.event;
  const stamped = (entry.event as { messageId?: unknown }).messageId;
  const id = (kind: 'assistant' | 'compact' | 'notice') => (typeof stamped === 'string' && stamped ? stamped : state.opts.idFor?.(kind, entry.seq) ?? `m${entry.seq}`);
  /** `ThreadManager.touch`: monotonic max against the (pinned) clock. */
  const touch = () => { t.updatedAt = Math.max(t.updatedAt, ts); };
  /** `clearReconnectingStatus`. */
  const clearReconnecting = () => {
    if (t.status === 'reconnecting') { t.status = 'active'; touch(); }
  };
  const a = ev.args as unknown;
  const args = (Array.isArray(a) ? a : []) as unknown[];

  switch (ev.name) {
    // ThreadManager.sendMessage: pushes the user message, `thread.updatedAt = Date.now()` (assignment, not max),
    // status 'active', lastError cleared, authRequired cleared, and tracks the id for the interrupt rollback.
    case 'user_message': {
      const u = ev.args;
      t.lastError = undefined;
      delete t.authRequired;
      t.status = 'active';
      const msg: ChatMessage = {
        id: u.messageId,
        role: 'user',
        content: u.text,
        timestamp: ts,
        images: u.images && u.images.length > 0 ? (u.images as ImageAttachment[]) : undefined,
      };
      t.messages.push(msg);
      t.updatedAt = ts;
      t.pendingUserMessageIds.push(u.messageId);
      state.unavailableNoticeShown = false;
      return;
    }
    // Coordination plane: the daemon mints notice rows (and their ids) instead of whichever client was attached.
    case 'notice': {
      const n = ev.args;
      t.messages.push({ id: n.messageId, role: 'notice', content: n.text, noticeStatus: n.status, timestamp: ts });
      t.updatedAt = ts;
      return;
    }
    // A thread-record write. The daemon decided `bumpsCursor` (auto-title and auto-summary never move the review cursor).
    case 'thread.meta': {
      const m = ev.args;
      t.meta[m.field] = m.value;
      if (m.bumpsCursor) touch();
      return;
    }
    case 'thread.adopted': {
      const a2 = ev.args;
      t.homeEpoch = Math.max(t.homeEpoch ?? 0, a2.homeEpoch);
      state.seedUpdatedAt = Math.max(state.seedUpdatedAt, a2.seed.updatedAt);
      return;
    }
    case 'onToken':
      clearReconnecting();
      return;
    case 'onStatus':
      clearReconnecting();
      return;
    case 'onMessage': {
      clearReconnecting();
      const content = String(args[0] ?? '');
      const toolCalls = (args[1] as ToolCallRecord[] | undefined) ?? [];
      const images = t.pendingToolResultImages;
      const msg: ChatMessage = {
        id: id('assistant'),
        role: 'assistant',
        content,
        timestamp: ts,
        agentHarness: state.opts.agentHarness ?? 'claude',
        toolCalls: toolCalls.length > 0 ? toolCalls.map((r) => ({ ...r })) : undefined,
        toolResultImages: images.length > 0 ? images.map((i) => ({ ...i })) : undefined,
      };
      t.pendingToolResultImages = [];
      t.messages.push(msg);
      touch();
      return;
    }
    case 'onToolResultImages': {
      const imgs = (args[0] as Array<{ mediaType: string; data: string }> | undefined) ?? [];
      t.pendingToolResultImages.push(...imgs);
      return;
    }
    case 'onToolResult': {
      const [toolUseId, status, durationMs] = args as [string, 'success' | 'error', number | undefined];
      const from = t.messages.length - 1;
      const to = Math.max(0, t.messages.length - TOOL_SETTLE_WINDOW);
      for (let i = from; i >= to; i--) {
        for (const r of t.messages[i].toolCalls ?? []) {
          if (r.toolUseId !== toolUseId) continue;
          r.status = status;
          if (durationMs !== undefined) r.durationMs = durationMs;
        }
      }
      return;
    }
    case 'onCompact': {
      const [trigger, preTokens] = args as ['auto' | 'manual', number];
      t.messages.push({ id: id('compact'), role: 'compact', content: '', timestamp: ts, compactTrigger: trigger, preTokens });
      touch();
      return;
    }
    case 'onDone': {
      const [sessionId, cost, , metadata] = args as [string, number, number, { queuedTurnCount?: number; userMessageUuid?: string } | undefined];
      // (cwd guard in the real code: sessionId is not persisted if the cwd changed mid-turn. Not in the journal; ignored.)
      t.sessionId = sessionId;
      if ((metadata?.queuedTurnCount ?? 0) > 0) {
        if (metadata?.userMessageUuid) {
          t.pendingUserMessageIds = t.pendingUserMessageIds.filter((x) => x !== metadata.userMessageUuid);
        }
        touch();
        t.status = 'active';
        return;
      }
      touch();
      t.status = 'waiting';
      const last = t.messages[t.messages.length - 1];
      if (last?.role === 'assistant' && cost > 0) last.cost = cost;
      t.pendingUserMessageIds = [];
      delete t.pendingPlan;
      delete t.pendingQuestions;
      t.reviewed = false;
      state.unavailableNoticeShown = false;
      return;
    }
    case 'onInterrupted': {
      if (t.pendingUserMessageIds.length > 0) {
        const drop = new Set(t.pendingUserMessageIds);
        t.messages = t.messages.filter((m) => !drop.has(m.id));
      }
      t.pendingUserMessageIds = [];
      touch();
      t.status = 'waiting';
      state.unavailableNoticeShown = false;
      return;
    }
    case 'onError': {
      const e = args[0] as { message?: string } | undefined;
      delete t.pendingPlan;
      touch();
      t.lastError = e?.message;
      t.status = 'error';
      t.pendingUserMessageIds = [];
      state.unavailableNoticeShown = false;
      return;
    }
    case 'onAuthRequired': {
      t.authRequired = { message: String(args[0] ?? ''), at: ts };
      // callbacks.onError(new Error(message))
      delete t.pendingPlan;
      touch();
      t.lastError = String(args[0] ?? '');
      t.status = 'error';
      t.pendingUserMessageIds = [];
      return;
    }
    case 'onReconnecting':
    case 'onRateLimitRetry':
    case 'onAuthRetry':
      t.status = 'reconnecting';
      touch();
      return;
    case 'onUsage':
    case 'onPlanModeRequested':
    case 'onPlanTransitionError':
      touch();
      return;
    case 'onPlanApprovalCommitted':
      touch();
      delete t.pendingPlan;
      return;
    case 'plan_ready':
      t.pendingPlan = (ev.args as { planText: string }).planText;
      touch();
      return;
    case 'question_request':
      t.pendingQuestions = (ev.args as { questions: unknown }).questions;
      state.openQuestionIds.add((ev.args as { requestId: string }).requestId);
      touch();
      return;
    case 'request_resolved': {
      // Geode closes a question card on `request_resolved` (onAskUserQuestionCanceled -> resolver({})), which makes the
      // prompt's `finally` run: pendingQuestions deleted, touch(). A plan card is NOT closed by it (only by a human click).
      // The projector cannot tell which kind the requestId named without remembering it, so remember.
      const rid = (ev.args as { requestId: string }).requestId;
      if (state.openQuestionIds.has(rid)) {
        state.openQuestionIds.delete(rid);
        delete t.pendingQuestions;
        touch();
      }
      return;
    }
    // Agent-run bookkeeping bumps `updatedAt` through `persistAgentRuns` with `Date.now()` (NOT the pinned clock).
    case 'onTaskStarted': {
      const [taskId, , skipTranscript, taskType, , subagentType] = args as [string, string, boolean, string | undefined, string | undefined, string | undefined];
      if (taskType === 'subagent' || taskType === 'agent' || !!subagentType) {
        state.agentTaskIds.add(taskId);
        t.updatedAt = Math.max(t.updatedAt, ts);
      }
      void skipTranscript;
      return;
    }
    case 'session.state':
      state.turnInFlight = (ev.args as { turnInFlight: boolean }).turnInFlight === true;
      return;
    case 'onTaskNotification': {
      const [taskId, status, summary] = args as [string, 'completed' | 'failed' | 'stopped', string];
      if (state.agentTaskIds.has(taskId)) t.updatedAt = Math.max(t.updatedAt, ts);
      // NOT in ThreadManager: src/main.ts subscribes to 'task_notification' and, when the thread is not running, calls
      // addNoticeMessage (Date.now(), assignment). It is derivable from the journal (this event + session.state).
      if (!state.turnInFlight) {
        t.messages.push({ id: id('notice'), role: 'notice', content: summary, noticeStatus: status, timestamp: ts });
        t.updatedAt = ts;
      }
      return;
    }
    case 'onTaskUpdated':
    case 'onTaskProgress':
    case 'onTaskProgressSummary': {
      const taskId = args[0] as string;
      if (state.agentTaskIds.has(taskId)) t.updatedAt = Math.max(t.updatedAt, ts);
      return;
    }
    case 'onTaskEvent':
      touch();
      return;
    case 'tool.unavailable': {
      // RemoteHarnessSession.onToolUnavailable -> deps.onNotice -> ThreadManager.addNoticeMessage (Date.now(), assignment).
      if (state.unavailableNoticeShown) return;
      state.unavailableNoticeShown = true;
      const a2 = ev.args as { server?: string; tool?: string; reason?: string; noticed?: boolean };
      // The daemon journaled a `notice` row for this one; that row is the notice.
      if (a2.noticed === true) return;
      const what = a2.server && a2.tool ? `${a2.server}/${a2.tool}` : 'a host tool';
      const text = a2.reason === 'timeout'
        ? `Host tools unavailable: ${what} did not answer in time, so the remote agent carried on without it.`
        : `Host tools unavailable: ${what} needs Geode, which was not connected, so the remote agent carried on without it. Open Geode on this computer and ask again.`;
      t.messages.push({ id: id('notice'), role: 'notice', content: text, noticeStatus: 'failed', timestamp: ts });
      t.updatedAt = ts;
      return;
    }
    default:
      // Everything else (onToolUse, onRecap, onNotification, onApiRetry, rate limits, models, mcp status,
      // session.state, tool.call, ...) changes no message and does not touch updatedAt.
      return;
  }
}
