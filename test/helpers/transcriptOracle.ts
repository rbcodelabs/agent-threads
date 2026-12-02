/**
 * The oracle for the Phase 0 transcript-parity spike: what Geode ACTUALLY builds from a journal.
 *
 * It is not a re-implementation. It drives the real code path a remote thread uses today:
 *
 *   journal frame -> real RemoteHarnessSession (fake DaemonClient) -> real SessionCallbacks built by the
 *   real ThreadManager.buildSessionCallbacks -> thread.messages / updatedAt / status
 *
 * and user turns go through the real `ThreadManager.sendMessage` (ThreadSession mocked out, as in
 * test/unit/thread-manager-clock.test.ts). `Date` is faked so both the pinned clock (`runAtTime`) and the
 * places that read `Date.now()` directly are observable and deterministic.
 *
 * The importing test file must `vi.mock('../../src/ThreadSession', ...)` via `installThreadSessionMock()`
 * BEFORE importing this module's `makeOracle` (it is a dynamic import there).
 */
import os from 'os';
import { vi } from 'vitest';
import type { ChatMessage, Thread } from '../../src/types';
import { DEFAULT_SETTINGS } from '../../src/types';
import type { TranscriptEntry } from '../../src/protocol/transcript';
import type { Checkpoint } from '../../src/protocol/journal';
import type { WireEvent } from '../../src/protocol';

export interface ThreadSnapshot {
  seq: number;
  messages: ChatMessage[];
  updatedAt: number;
  status: Thread['status'];
  lastError?: string;
  pendingPlan?: string;
  pendingQuestions: boolean;
  reviewed: boolean;
  sessionId?: string;
}

export type OracleMode = 'live' | 'replay';

interface FakeSub { handlers: import('../../src/remote/DaemonClient').ChannelHandlers }

export interface Oracle {
  thread: Thread;
  /** Feed one journal entry; returns the thread state afterwards. */
  feed(entry: TranscriptEntry, full?: boolean): Promise<ThreadSnapshot>;
  /** Feed a resync frame (the cursor fell behind the journal). */
  resync(checkpoint: Checkpoint<WireEvent>): Promise<ThreadSnapshot>;
  snapshot(seq: number, full?: boolean): ThreadSnapshot;
  dispose(): void;
}

const flush = async (n = 6): Promise<void> => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };

function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)) as T; }

/**
 * @param createdAt `thread.createdAt` / initial `updatedAt`
 * @param mode      'live': each event is delivered when it happens (clock == journal ts).
 *                  'replay': events are delivered hours later via `runAtTime(frame.ts)` (a turn that finished while Geode was closed);
 *                  user turns are still stamped live, because the host itself sent them.
 */
export async function makeOracle(createdAt: number, mode: OracleMode, replayAt = createdAt + 24 * 3_600_000): Promise<Oracle> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(createdAt);
  const { ThreadManager } = await import('../../src/ThreadManager');
  const { RemoteHarnessSession } = await import('../../src/remote/RemoteHarnessSession');

  const manager = new ThreadManager({ ...DEFAULT_SETTINGS });
  manager.clock = () => Date.now();
  // A live human sits at the card: it stays open until the daemon resolves it or the turn ends.
  // The real view's handler registers the resolver that `onAskUserQuestionCanceled` (a daemon `request_resolved`) calls.
  manager.questionHandler = (id) => new Promise((resolve) => {
    (manager as unknown as { pendingQuestionResolvers: Map<string, (a: Record<string, string>) => void> }).pendingQuestionResolvers.set(id, resolve);
  });
  manager.permissionHandler = () => new Promise(() => {});
  const thread = manager.createThread('parity', os.tmpdir());
  // Host-side behavior that is NOT in ThreadManager: src/main.ts turns a task_notification on an idle thread into a notice row.
  // (Copied from main.ts ~line 1446; `isRunning` is the daemon's mirrored turnInFlight.)
  let running = false;
  (manager as unknown as { isRunning: () => boolean }).isRunning = () => running;
  manager.subscribe((id, event) => {
    if (event.type === 'task_notification' && !manager.isRunning(id)) manager.addNoticeMessage(id, event.status, event.summary);
  });
  thread.createdAt = createdAt;
  thread.updatedAt = createdAt;

  // The session object only needs the remote marker; it must not be the ThreadManager's own thread (sendMessage keys off thread.remote).
  const remoteThread = { id: thread.id, agentHarness: 'claude', remote: { daemonId: 'd', remoteCwd: '/x', clientId: 'c', lastSeq: 0 } } as unknown as Thread;
  let sub: FakeSub | null = null;
  const client = {
    daemonInfo: { capabilities: [] as string[] },
    subscribe: (_id: string, handlers: FakeSub['handlers']) => { sub = { handlers }; return { channel: `thread:${thread.id}`, cursor: { lastSeq: 0 }, ack() {}, close() {} }; },
    command: async () => ({}),
  };
  const callbacks = (manager as unknown as { buildSessionCallbacks(id: string, t: Thread): import('../../src/ClaudeSession').SessionCallbacks }).buildSessionCallbacks(thread.id, thread);
  const session = new RemoteHarnessSession(client as never, remoteThread, {
    runAtTime: (ts, fn) => manager.runAtTime(ts, fn),
    onNotice: (status, text) => manager.addNoticeMessage(thread.id, status, text),
  });
  await session.start({ cwd: '/x', permissionMode: 'default', extraEnvRaw: '', callbacks } as never, { attachOnly: true });
  if (!sub) throw new Error('oracle: RemoteHarnessSession did not subscribe');
  const handlers = (sub as FakeSub).handlers;

  const snapshot = (seq: number, full = true): ThreadSnapshot => ({
    seq,
    messages: full ? clone(thread.messages) : [],
    updatedAt: thread.updatedAt ?? 0,
    status: thread.status,
    lastError: thread.lastError,
    pendingPlan: thread.pendingPlan,
    pendingQuestions: (thread.pendingQuestions?.length ?? 0) > 0,
    reviewed: thread.reviewed === true,
    sessionId: thread.sessionId,
  });

  return {
    thread,
    snapshot,
    async feed(entry, full = true) {
      if (entry.event.name === 'user_message') {
        vi.setSystemTime(entry.ts);
        const u = entry.event.args;
        await manager.sendMessage(thread.id, u.text, u.images);
        await flush();
        return snapshot(entry.seq, full);
      }
      // Coordination plane. These are not session callbacks: Geode applies them through its own ThreadManager setters, which is
      // exactly what the oracle drives (the real methods, so their `updatedAt` rules are observed rather than assumed).
      if (entry.event.name === 'thread.meta') {
        vi.setSystemTime(mode === 'live' ? entry.ts : Math.max(replayAt, entry.ts));
        const m = entry.event.args;
        if (m.field === 'goal') {
          // The host persists the goal, commits it, and refreshes the live session's context before the next send is dispatched
          // (ThreadManager.sendMessage otherwise parks the message until the refresh); the oracle has no session to refresh.
          const revision = manager.setThreadGoal(thread.id, String(m.value));
          manager.commitThreadGoal(thread.id, revision);
          const gs = (manager as unknown as { getGoalContextState(id: string): { appliedRevision: number; desiredRevision: number; refreshRequested: boolean } }).getGoalContextState(thread.id);
          gs.appliedRevision = gs.desiredRevision;
          gs.refreshRequested = false;
        }
        else if (m.field === 'title') manager.renameThread(thread.id, String(m.value));
        else if (m.field === 'model') manager.setThreadModel(thread.id, typeof m.value === 'string' ? m.value : undefined);
        else if (m.field === 'permissionMode') manager.setThreadPermissionMode(thread.id, m.value as never);
        // autoTitle / autoSummary: the ADR's rule is that they never move the review cursor, so there is nothing to drive.
        await flush();
        return snapshot(entry.seq, full);
      }
      if (entry.event.name === 'thread.adopted') {
        // Adoption hands the daemon what Geode already holds: Geode's own `updatedAt` IS the seed, so it is already max(seed, ...).
        thread.updatedAt = Math.max(thread.updatedAt ?? 0, entry.event.args.seed.updatedAt);
        return snapshot(entry.seq, full);
      }
      if (entry.event.name === 'session.state') running = (entry.event.args as { turnInFlight: boolean }).turnInFlight === true;
      // 'live': the clock reads the event time. 'replay': the clock is far later; only runAtTime pins it.
      vi.setSystemTime(mode === 'live' ? entry.ts : Math.max(replayAt, entry.ts));
      handlers.onEvent(
        { v: 1, ch: `thread:${thread.id}`, seq: entry.seq, ts: entry.ts, type: 'event', ...(entry.event as object) } as never,
        { reopen: false, replay: mode === 'replay' },
      );
      await flush();
      return snapshot(entry.seq, full);
    },
    async resync(checkpoint) {
      vi.setSystemTime(mode === 'live' ? checkpoint.ts : Math.max(replayAt, checkpoint.ts));
      handlers.onResync?.({ v: 1, ch: `thread:${thread.id}`, seq: checkpoint.seq, ts: checkpoint.ts, type: 'resync', checkpoint } as never);
      await flush();
      return snapshot(checkpoint.seq);
    },
    dispose() { session.close(); vi.useRealTimers(); },
  };
}

/** The ThreadSession stand-in (see thread-manager-clock.test.ts): enough to let `sendMessage` push the user message. */
export function installThreadSessionMock(): void {
  vi.doMock('../../src/ThreadSession', () => ({
    ThreadSession: class {
      private _turnInFlight = false;
      get turnInFlight(): boolean { return this._turnInFlight; }
      async start(): Promise<void> {}
      send(): void { this._turnInFlight = true; }
      async interrupt(): Promise<void> {}
      async setModel(): Promise<void> {}
      async setPermissionMode(): Promise<void> {}
      async restart(): Promise<void> {}
      close(): void {}
      async getContextUsage(): Promise<null> { return null; }
    },
  }));
}
