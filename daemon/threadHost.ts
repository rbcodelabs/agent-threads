/**
 * Owns every thread's journal and (when live) its session driver.
 *
 * Journals outlive sessions: after an idle reap or a daemon restart the history
 * is still attachable from disk. The recipe for bringing the process back (the
 * validated spec and the native session id) is persisted in `sessions/`, so the
 * next `session.send` or `session.open` cold-resumes the native session.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  classifyWireEvent,
  manifestFromSpecs,
  metaBumpsCursor,
  toWireError,
  type ThreadAdoptSeed,
  type ThreadAdoptReply,
  type ThreadMetaField,
  specsFromManifest,
  validateManifestServers,
  wireJournalPolicy,
  type RemoteHostToolSpec,
  type ErrorCode,
  type RemoteSessionSpec,
  type WireEvent,
  type WireImage,
} from '../src/protocol';
import { projectTranscript, type ProjectedThread, type TranscriptEntry } from '../src/protocol/transcript';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { CoordHostPort, CoordinationService } from './coordination/service';
import { redactWireEvent } from './redactEvent';
import { DiskJournal, type DiskJournalOptions } from './diskJournal';
import { HostToolBroker } from './hostTools';
import { ensureDir, isSafeThreadId } from './fsutil';
import type { DriverFactory, RequestKind, SessionDriver } from './sessionDriver';
import { SessionMetaStore, type SessionMeta } from './sessionMeta';
import { PolicyError, assertCwdAllowed, assertPermissionModeAllowed, specIsReadOnly, validateSpec, type SessionPolicy } from './sessionPolicy';

export type ThreadJournal = DiskJournal<WireEvent>;

export class HostError extends Error {
  constructor(
    readonly code: Extract<ErrorCode, 'not_found' | 'conflict' | 'bad_frame' | 'forbidden' | 'unknown_command' | 'internal'>,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export interface ThreadHostOptions {
  dataDir: string;
  epoch: string;
  driverFactory: DriverFactory;
  flushMs?: number;
  journalOptions?: Omit<DiskJournalOptions<WireEvent>, 'epoch' | 'flushMs' | 'isBoundary' | 'isTurnInFlight'>;
  now?: () => number;
  /** Enforced on every open and cold resume when set (the fake harness runs without it). */
  policy?: SessionPolicy;
  /** Workspace rules for working-directory changes made by local tools; set even when `policy` is not (the fake harness). */
  cwdPolicy?: SessionPolicy;
  /** At most this many turns at once; further sends are refused with a retryable `conflict`. */
  maxConcurrentTurns?: number;
  /**
   * At most this many sessions with a live process at once (each is a `claude` child). Opening or cold-resuming
   * beyond it is refused; idle reaping or `session.close` frees a slot. Unset = unbounded.
   */
  maxLiveSessions?: number;
  /** Idle sessions are stopped after this long (ms). 0 or unset disables the reaper. */
  idleReapMs?: number;
  /** Wait this long (ms) for a client to attach before a proxied host-tool call fails (default 60 s). */
  hostToolGraceMs?: number;
  /** Wait this long (ms) for an attached client to answer one host-tool call (default 300 s). */
  hostToolTimeoutMs?: number;
  /** Where `enter_worktree` puts worktrees (a daemon path inside a workspace). */
  worktreeRoot?: string;
  /** The daemon's repository root (see `LocalToolsPort.repoRoot`). */
  repoRoot?: string;
  audit?: (record: Record<string, unknown>) => void;
  /** Raw SDK events for the daemon's own JSONL log. */
  rawLog?: (threadId: string, event: Record<string, unknown>) => void;
}

interface Runtime {
  journal: ThreadJournal;
  driver: SessionDriver | null;
  /** Persisted recipe for restarting the process (see sessionMeta.ts). */
  meta: SessionMeta | null;
  /** Bumped whenever the live driver is replaced or stopped; late events from an old one are dropped. */
  gen: number;
  /** `userMessageUuid`s already accepted, newest last, so a client retry of a send cannot run the turn twice. */
  seenSends: string[];
}

const SEEN_SENDS_KEPT = 64;

export interface ThreadListEntry {
  threadId: string;
  lastSeq: number;
  /** A live driver exists (false after an idle reap or a restart). */
  open: boolean;
  turnInFlight: boolean;
  hasPendingPermission: boolean;
  cwd?: string;
  nativeSessionId?: string;
  lastActivityAt?: number;
}

/**
 * Design 3.4 lists done/error/permission_request/idle-state. We also fsync the
 * turn START (state with turnInFlight=true) so that once `session.send` has
 * been acked the turn is known to the journal after a crash, which is what lets
 * recovery close it out as daemon_restarted.
 */
const isBoundary = (e: WireEvent): boolean => {
  const role = classifyWireEvent(e).role;
  return role === 'turn_end' || role === 'request_open' || role === 'request_close'
    || e.name === 'session.state'
    // Coordination plane: an accepted send, an adoption and a record write must survive a crash once acknowledged
    // (these names only ever appear when `coordination.enabled`).
    || e.name === 'user_message' || e.name === 'thread.adopted' || e.name === 'thread.meta' || e.name === 'notice';
};

/** The notice text a client used to build from `tool.unavailable` (`RemoteHarnessSession.onToolUnavailable`), minted by the daemon instead. */
function unavailableNotice(a: { server?: string; tool?: string; reason?: string }): string {
  const what = a.server && a.tool ? `${a.server}/${a.tool}` : 'a host tool';
  return a.reason === 'timeout'
    ? `Host tools unavailable: ${what} did not answer in time, so the remote agent carried on without it.`
    : `Host tools unavailable: ${what} needs Geode, which was not connected, so the remote agent carried on without it. Open Geode on this computer and ask again.`;
}

export class ThreadHost {
  private readonly threads = new Map<string, Runtime>();
  private readonly journalDir: string;
  private readonly metaStore: SessionMetaStore;
  private readonly now: () => number;
  private compactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Last time a client command that changes a session (open, send, answer, interrupt, close) arrived. */
  private lastCommandAt: number;
  /** Proxies Geode-only tools (design 3.3); one per daemon, state keyed by thread. */
  readonly hostTools: HostToolBroker;
  private get cwdPolicy(): SessionPolicy | undefined { return this.opts.cwdPolicy ?? this.opts.policy; }
  /** The coordination plane, when the daemon runs with `coordination.enabled`. Absent = every code path below is the pre-plane one. */
  private coord: CoordinationService | null = null;
  private coordTools: ((threadId: string) => Array<SdkMcpToolDefinition<any>>) | null = null;
  /** Threads that already got a journaled "host tools unavailable" notice this turn (one per turn, like the client's). */
  private noticedThisTurn = new Set<string>();

  constructor(private readonly opts: ThreadHostOptions) {
    this.hostTools = new HostToolBroker({
      graceMs: opts.hostToolGraceMs ?? 60_000,
      timeoutMs: opts.hostToolTimeoutMs ?? 300_000,
      emit: (threadId, event) => { const rt = this.threads.get(threadId); if (rt) this.emit(threadId, rt, event); },
      audit: opts.audit,
    });
    this.journalDir = join(opts.dataDir, 'journal');
    this.now = opts.now ?? (() => Date.now());
    this.lastCommandAt = this.now();
    ensureDir(this.journalDir);
    this.metaStore = new SessionMetaStore(opts.dataDir);
  }

  /** Wire in the coordination plane (call before `recover()`). Never called when the plane is disabled. */
  attachCoordination(service: CoordinationService, tools: (threadId: string) => Array<SdkMcpToolDefinition<any>>): void {
    this.coord = service.enabled ? service : null;
    this.coordTools = this.coord ? tools : null;
  }

  // ── startup ──────────────────────────────────────────────────────────────

  /**
   * Load every journal and session recipe, and close out turns the previous
   * process left running: a synthetic `error{daemon_restarted}` +
   * `interrupted` + idle state, and `expired` for blocking requests nobody can
   * answer any more. The native session id survives, so the next send resumes.
   * @returns thread ids that needed closing out.
   */
  recover(): string[] {
    const interrupted: string[] = [];
    const ids = new Set([...DiskJournal.listIds(this.journalDir, readdirSync), ...this.metaStore.listIds()]);
    for (const id of ids) {
      if (!isSafeThreadId(id)) continue;
      const rt = this.runtime(id);
      rt.meta = this.metaStore.load(id);
      const cp = rt.journal.checkpoint();
      const state = cp.state?.event.name === 'session.state' ? cp.state.event.args : null;
      const inFlight = state?.turnInFlight === true || cp.inFlightText !== '';
      if (!inFlight && cp.openRequests.length === 0) continue;
      for (const req of cp.openRequests) {
        const requestId = (req.event.args as { requestId?: string; callId?: string }).requestId
          ?? (req.event.args as { callId?: string }).callId;
        if (requestId) rt.journal.append({ name: 'request_resolved', args: { requestId, outcome: 'expired' } }, this.now());
      }
      if (inFlight) {
        rt.journal.append({ name: 'onError', args: [{ name: 'daemon_restarted', message: 'The daemon restarted while this turn was running' }] }, this.now());
        rt.journal.append({ name: 'onInterrupted', args: [rt.meta?.nativeSessionId ?? `restart-${id}`] }, this.now());
        rt.journal.append({
          name: 'session.state',
          args: { turnInFlight: false, hasPendingPermission: false, hostAttached: false, canIdleReap: true, ...(state?.cwd ? { cwd: state.cwd } : {}) },
        }, this.now());
        interrupted.push(id);
      }
      rt.journal.flush(true);
    }
    // Nothing can still be running after a restart: the registry must not keep claiming it (results and links stay).
    this.coord?.reconcileAfterRestart();
    this.compactAll(); // TTL/size/acked-token bounds hold from the first moment, not only after the next ack
    return interrupted;
  }

  // ── lookup ───────────────────────────────────────────────────────────────

  has(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  journalFor(threadId: string): ThreadJournal | null {
    return this.threads.get(threadId)?.journal ?? null;
  }

  list(): ThreadListEntry[] {
    return [...this.threads.entries()].map(([threadId, rt]) => ({
      threadId,
      lastSeq: rt.journal.lastSeq,
      open: rt.driver !== null,
      turnInFlight: rt.driver?.turnInFlight ?? false,
      hasPendingPermission: rt.driver?.hasPendingPermission ?? false,
      ...(rt.driver?.cwd ?? rt.meta?.spec.cwd ? { cwd: rt.driver?.cwd ?? rt.meta?.spec.cwd } : {}),
      ...(rt.meta?.nativeSessionId ? { nativeSessionId: rt.meta.nativeSessionId } : {}),
      ...(rt.driver ? { lastActivityAt: rt.driver.lastActivityAt } : {}),
    }));
  }

  /** Plugin paths of sessions with a running driver; the skill store never prunes trees these name. */
  pluginPathsInUse(): string[] {
    return [...this.threads.values()].flatMap((rt) => (rt.driver ? rt.meta?.spec.pluginPaths ?? [] : []));
  }

  /**
   * What the auto-updater needs to decide whether a restart would interrupt anyone: threads with a turn in flight,
   * a request waiting on a human, or a host-tool call in flight (`busy`), and the last time anything happened
   * (a driver callback or a client command). Read-only.
   */
  activity(): { busy: string[]; lastActivityAt: number } {
    const busy: string[] = [];
    let last = this.lastCommandAt;
    for (const [id, rt] of this.threads) {
      const d = rt.driver;
      if (d) last = Math.max(last, d.lastActivityAt);
      if (d && (d.turnInFlight || d.hasPendingPermission || !d.canIdleReap())) busy.push(id);
      else if (this.hostTools.openCalls(id) > 0) busy.push(id);
    }
    return { busy, lastActivityAt: last };
  }

  /** The cap on turns running at once; undefined = unbounded. */
  get maxConcurrentTurns(): number | undefined {
    return this.opts.maxConcurrentTurns;
  }

  /**
   * Change the cap while running. `send` reads it on every call, so this takes effect for the next send. Turns already
   * running are never touched: lowering below the number in flight only refuses new sends until enough have finished.
   */
  setMaxConcurrentTurns(n: number): void {
    this.opts.maxConcurrentTurns = n;
  }

  /** Turns running right now across all sessions (what `maxConcurrentTurns` bounds). */
  turnsInFlight(): number {
    let n = 0;
    for (const rt of this.threads.values()) if (rt.driver?.turnInFlight) n++;
    return n;
  }

  // ── commands ─────────────────────────────────────────────────────────────

  /**
   * Open-or-adopt: idempotent by threadId. With no live session a new driver is
   * started, resuming the native session: the one the daemon remembers, else
   * the client's `resume`, else `spec.resume`. (The daemon's copy is the
   * freshest: it is updated on every event.)
   */
  open(threadId: string, spec: RemoteSessionSpec, resume?: string, owner?: number): { created: boolean; lastSeq: number; nativeSessionId?: string } {
    if (!isSafeThreadId(threadId)) throw new HostError('bad_frame', `invalid threadId "${threadId}"`);
    this.lastCommandAt = this.now();
    const rt = this.runtime(threadId);
    if (rt.driver) return { created: false, lastSeq: rt.journal.lastSeq, nativeSessionId: rt.meta?.nativeSessionId };
    const valid = this.validate(spec);
    if (valid.hostTools) this.hostTools.setManifest(threadId, manifestFromSpecs(valid.hostTools), owner);
    const previous = rt.meta;
    this.coord?.registerRoot(threadId, valid);
    if (this.coord?.isHomed(threadId)) rt.journal.pinRetention();
    // The stored native id belongs to the harness that made it: a client that handed the thread to another harness
    // (close, then open with a new `spec.harness`) must not have a Claude session id resumed by Codex, or the reverse.
    const sameHarness = !previous || previous.spec.harness === valid.harness;
    const nativeSessionId = (sameHarness ? previous?.nativeSessionId : undefined) ?? resume ?? valid.resume;
    rt.meta = { threadId, spec: valid, ...(nativeSessionId ? { nativeSessionId } : {}), updatedAt: this.now() };
    this.metaStore.save(rt.meta);
    try {
      this.startDriver(threadId, rt, valid, nativeSessionId);
    } catch (err) {
      // A recipe for a session that never started would make every later send fail the same way.
      rt.meta = previous;
      if (previous) this.metaStore.save(previous); else this.metaStore.delete(threadId);
      throw err;
    }
    if (this.coord && previous && previous.spec.harness !== valid.harness) this.journalMeta(threadId, rt, 'harness', valid.harness);
    return { created: true, lastSeq: rt.journal.lastSeq, nativeSessionId };
  }

  send(threadId: string, text: string, userMessageUuid: string, images?: WireImage[]): void {
    const rt = this.requireThread(threadId);
    this.lastCommandAt = this.now();
    // A client that never saw our ack (timeout, dropped socket) sends the same message again under a new
    // cmdId. The message id is the idempotency key: accept it once, acknowledge repeats without running them.
    if (rt.seenSends.includes(userMessageUuid)) return;
    // A driver whose session ended by itself can never run this send; drop it so the cold resume below starts a fresh one.
    if (rt.driver?.ended) this.stop(threadId, rt, 'idle');
    if (rt.driver?.turnInFlight) throw new HostError('conflict', 'a turn is already in flight');
    const cap = this.opts.maxConcurrentTurns;
    if (cap !== undefined && this.turnsInFlight() >= cap) {
      throw new HostError('conflict', `the daemon is already running ${cap} turns (maxConcurrentTurns); retry shortly`, true);
    }
    if (!rt.driver) this.coldResume(threadId, rt);
    if (!this.coord) {
      rt.driver!.send(text, userMessageUuid, images);
      this.rememberSend(rt, userMessageUuid);
      return;
    }
    // Coordination plane: the accepted send is itself a journal event BEFORE the turn starts (so every event the turn
    // emits follows it), and the idempotency key is rebuilt from these events after a restart.
    this.noticedThisTurn.delete(threadId);
    this.emit(threadId, rt, { name: 'user_message', args: { messageId: userMessageUuid, text, ...(images && images.length > 0 ? { images } : {}) } });
    this.rememberSend(rt, userMessageUuid);
    try {
      rt.driver!.send(text, userMessageUuid, images);
    } catch (err) {
      // Accepted and journaled, then the session refused it: say so in the journal, and keep the key so a retry of this
      // exact send is not double-journaled (the caller learns of the failure from the thrown error and retries with a new id).
      this.emit(threadId, rt, { name: 'onError', args: [toWireError(err)] });
      throw err;
    }
  }

  private rememberSend(rt: Runtime, id: string): void {
    rt.seenSends.push(id);
    if (rt.seenSends.length > SEEN_SENDS_KEPT) rt.seenSends.shift();
  }

  async prepareForSend(threadId: string, text: string, images?: WireImage[]): Promise<void> {
    const driver = this.liveDriver(threadId);
    await driver.prepareForSend?.(text, images);
  }

  async interrupt(threadId: string): Promise<void> {
    const rt = this.requireThread(threadId);
    this.lastCommandAt = this.now();
    // In-flight host-tool calls end with the turn.
    this.hostTools.cancelThread(threadId);
    // No live session means no turn to stop (reaped, or lost in a restart).
    await rt.driver?.interrupt();
  }

  async sendAgentMessage(threadId: string, nativeAgentId: string, text: string): Promise<void> {
    const d = this.liveDriver(threadId);
    if (!d.sendAgentMessage) throw new HostError('unknown_command', 'this session cannot message child agents');
    await d.sendAgentMessage(nativeAgentId, text);
  }

  async interruptAgent(threadId: string, nativeAgentId: string): Promise<void> {
    const d = this.liveDriver(threadId);
    if (!d.interruptAgent) throw new HostError('unknown_command', 'this session cannot interrupt child agents');
    await d.interruptAgent(nativeAgentId);
  }

  /** With no live session the change is recorded and applies at the next cold resume. */
  async setModel(threadId: string, model: string | undefined): Promise<void> {
    const rt = this.requireThread(threadId);
    if (rt.driver) {
      if (!rt.driver.setModel) throw new HostError('unknown_command', 'this session cannot change model');
      await rt.driver.setModel(model);
    }
    this.updateSpec(rt, { model });
    if (this.coord) this.journalMeta(threadId, rt, 'model', model ?? null);
  }

  async setPermissionMode(threadId: string, mode: string): Promise<void> {
    const rt = this.requireThread(threadId);
    this.guard(() => {
      const policy = this.opts.policy;
      if (policy) assertPermissionModeAllowed(mode, policy, { readOnly: !!rt.meta && specIsReadOnly(rt.meta.spec, policy) });
    });
    if (rt.driver) {
      if (!rt.driver.setPermissionMode) throw new HostError('unknown_command', 'this session cannot change permission mode');
      await rt.driver.setPermissionMode(mode);
    }
    this.updateSpec(rt, { permissionMode: mode as RemoteSessionSpec['permissionMode'] });
    if (this.coord) this.journalMeta(threadId, rt, 'permissionMode', mode);
  }

  async getContextUsage(threadId: string): Promise<unknown> {
    const rt = this.requireThread(threadId);
    return rt.driver?.getContextUsage ? rt.driver.getContextUsage() : null;
  }

  async mcpServerStatus(threadId: string): Promise<Array<{ name: string; status: string }>> {
    const rt = this.requireThread(threadId);
    return rt.driver?.mcpServerStatus ? rt.driver.mcpServerStatus() : [];
  }

  async getUsageSnapshot(threadId: string, includeAccountUsage?: boolean): Promise<unknown> {
    const rt = this.requireThread(threadId);
    return rt.driver?.getUsageSnapshot ? rt.driver.getUsageSnapshot(includeAccountUsage) : null;
  }

  /** The thread's controlling client gained or lost its seat (drives the host-tool grace logic). */
  setSeatHolder(threadId: string, connectionId: number | undefined): void {
    this.hostTools.setSeatHolder(threadId, connectionId);
  }

  /** `tool.manifest`: replace the host tools this thread's client offers (`owner` = the sending connection). */
  setManifest(threadId: string, servers: Record<string, RemoteHostToolSpec[]>, owner?: number): { changed: boolean; tools: number } {
    const rt = this.requireThread(threadId);
    const problem = validateManifestServers(servers);
    if (problem) throw new HostError('bad_frame', `tool.manifest: ${problem}`);
    const changed = this.hostTools.setManifest(threadId, servers, owner);
    if (changed) this.updateSpec(rt, { hostTools: specsFromManifest(servers) });
    return { changed, tools: Object.values(servers).reduce((n, l) => n + l.length, 0) };
  }

  /** `tool.result`: the client's answer to a `tool.call`. Only a call made for THIS thread can be answered. */
  toolResult(threadId: string, callId: string, result: { success: boolean; text: string; content?: unknown[]; structuredContent?: unknown }, by: string): void {
    this.requireThread(threadId);
    if (!this.hostTools.resolve(threadId, callId, result, by)) {
      throw new HostError('not_found', `no pending host tool call ${callId} for this thread`);
    }
  }

  resolve(
    threadId: string,
    kind: RequestKind,
    requestId: string,
    payload: Record<string, unknown>,
    by: string,
  ): void {
    this.lastCommandAt = this.now();
    const rt = this.threads.get(threadId);
    if (!rt?.driver) throw new HostError('not_found', `session ${threadId} is not open`);
    if (!rt.driver.resolve(kind, requestId, payload)) {
      throw new HostError('not_found', `no pending ${kind} request ${requestId}`);
    }
    rt.journal.append({
      name: 'request_resolved',
      // No `alwaysAllow` here: the driver answers a permission once and creates no standing rule, so the
      // journal must not claim one exists.
      args: { requestId, by, outcome: 'resolved' },
    }, this.now());
  }

  /** `session.close`: stop the live session. History stays attachable; the next send cold-resumes. */
  closeSession(threadId: string): void {
    const rt = this.threads.get(threadId);
    if (!rt) throw new HostError('not_found', `unknown thread ${threadId}`);
    if (rt.driver) this.stop(threadId, rt, 'client');
  }

  /**
   * Stop sessions that have been idle (no turn, nothing awaiting a human) for
   * `idleReapMs`. Their journal and native session survive; the next send
   * cold-resumes. @returns the reaped thread ids.
   */
  reapIdle(at: number = this.now()): string[] {
    const idleMs = this.opts.idleReapMs;
    if (!idleMs || idleMs <= 0) return [];
    const reaped: string[] = [];
    for (const [id, rt] of this.threads) {
      if (rt.driver?.ended) { this.stop(id, rt, 'idle'); reaped.push(id); }
    }
    for (const [id, rt] of this.threads) {
      const d = rt.driver;
      if (d && d.canIdleReap() && at - d.lastActivityAt >= idleMs) {
        this.stop(id, rt, 'idle');
        reaped.push(id);
      }
    }
    return reaped;
  }

  /** Apply TTL, size caps and acked-token compaction to every journal (also runs on a timer and at startup). */
  compactAll(): void {
    for (const [id, rt] of this.threads) {
      try { rt.journal.compact(); } catch (err) { console.error(`compact ${id}:`, err); }
    }
  }

  /** Retention: the owner acknowledged everything up to `seq`. */
  ack(threadId: string, seq: number): void {
    const rt = this.threads.get(threadId);
    if (!rt) throw new HostError('not_found', `unknown thread ${threadId}`);
    rt.journal.ack(seq);
    if (this.compactTimers.has(threadId)) return;
    // Coalesce: clients ack per event, compaction is O(n) and may rewrite the file.
    const t = setTimeout(() => {
      this.compactTimers.delete(threadId);
      try { rt.journal.compact(); } catch (err) { console.error(`compact ${threadId}:`, err); }
    }, 250);
    t.unref?.();
    this.compactTimers.set(threadId, t);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Graceful stop: close drivers, flush + fsync every journal. */
  shutdown(): void {
    this.hostTools.shutdown();
    for (const t of this.compactTimers.values()) clearTimeout(t);
    this.compactTimers.clear();
    for (const rt of this.threads.values()) {
      rt.driver?.close();
      rt.driver = null;
      rt.gen++;
      rt.journal.close();
    }
  }

  /** Test hook: behave like SIGKILL (unflushed data is lost, nothing is finalized). */
  crash(): void {
    this.hostTools.shutdown();
    for (const t of this.compactTimers.values()) clearTimeout(t);
    this.compactTimers.clear();
    for (const rt of this.threads.values()) {
      rt.gen++;
      rt.driver?.close();
      rt.journal.abandon();
    }
    this.threads.clear();
  }

  // ── internals ────────────────────────────────────────────────────────────

  private requireThread(threadId: string): Runtime {
    const rt = this.threads.get(threadId);
    if (!rt) throw new HostError('not_found', `session ${threadId} is not open; send session.open first`);
    return rt;
  }

  private liveDriver(threadId: string): SessionDriver {
    const d = this.requireThread(threadId).driver;
    if (!d) throw new HostError('not_found', `session ${threadId} is not running (idle or restarted); send a message or session.open to resume it`);
    return d;
  }

  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PolicyError) throw new HostError(err.code, err.message);
      throw err;
    }
  }

  private validate(spec: RemoteSessionSpec): RemoteSessionSpec {
    return this.opts.policy ? this.guard(() => validateSpec(spec, this.opts.policy!)) : spec;
  }

  private coldResume(threadId: string, rt: Runtime): void {
    if (!rt.meta) throw new HostError('not_found', `session ${threadId} is not open; send session.open first`);
    const spec = this.validate(rt.meta.spec);
    // After a daemon restart the client has not re-sent its manifest yet: the one it opened with stands in.
    if (spec.hostTools && Object.keys(this.hostTools.manifest(threadId)).length === 0) this.hostTools.setManifest(threadId, manifestFromSpecs(spec.hostTools));
    this.startDriver(threadId, rt, spec, rt.meta.nativeSessionId);
  }

  private liveSessions(): number {
    let n = 0;
    for (const rt of this.threads.values()) if (rt.driver && !rt.driver.ended) n++;
    return n;
  }

  /** Free the slots of drivers whose session already ended by itself (a stale driver cannot take a send anyway). */
  private releaseEnded(): void {
    for (const [id, rt] of this.threads) if (rt.driver?.ended) this.stop(id, rt, 'idle');
  }

  /**
   * Stop the idle session that was used longest ago (same `canIdleReap` rule as the idle reaper, so a running turn or a
   * pending permission/question is never touched). Its journal and native session survive; the next send cold-resumes.
   * @returns false when nothing is evictable.
   */
  private evictLeastRecentlyUsedIdle(except: string): boolean {
    let victim: { id: string; rt: Runtime; at: number } | undefined;
    for (const [id, rt] of this.threads) {
      const d = rt.driver;
      if (id === except || !d || d.ended || !d.canIdleReap()) continue;
      if (!victim || d.lastActivityAt < victim.at) victim = { id, rt, at: d.lastActivityAt };
    }
    if (!victim) return false;
    this.stop(victim.id, victim.rt, 'idle');
    return true;
  }

  private startDriver(threadId: string, rt: Runtime, spec: RemoteSessionSpec, resume: string | undefined): void {
    const cap = this.opts.maxLiveSessions;
    if (cap !== undefined) this.releaseEnded();
    // At the cap, make room by evicting idle sessions (least recently used first) rather than refusing the new one.
    while (cap !== undefined && this.liveSessions() >= cap) {
      if (!this.evictLeastRecentlyUsedIdle(threadId)) {
        throw new HostError('conflict', `the daemon already has ${cap} live sessions (maxLiveSessions) and every one is running a turn or waiting on a person; retry shortly`, true);
      }
    }
    const gen = ++rt.gen;
    let driver: SessionDriver;
    try {
      driver = this.opts.driverFactory({
        threadId,
        spec,
        resume,
        // A closed or replaced driver may still fire late callbacks; they must not reach the journal.
        emit: (e) => { if (rt.gen === gen) this.emit(threadId, rt, e); },
        onNativeSessionId: (id) => { if (rt.gen === gen) this.rememberNative(rt, id); },
        hostTools: {
          attached: () => this.hostTools.isAttached(threadId),
          manifest: () => this.hostTools.manifest(threadId),
          call: (server, tool, input, signal) => (rt.gen === gen
            ? this.hostTools.call(threadId, server, tool, input, signal)
            : Promise.resolve({ success: false, text: 'This session has ended.' })),
          onChange: (cb) => this.hostTools.onChange(threadId, cb),
        },
        localTools: {
          enabled: !(this.cwdPolicy && specIsReadOnly(spec, this.cwdPolicy)),
          ...(this.opts.worktreeRoot ? { worktreeRoot: this.opts.worktreeRoot } : {}),
          ...(this.opts.repoRoot ? { repoRoot: this.opts.repoRoot } : {}),
          checkCwd: (p) => { if (this.cwdPolicy) assertCwdAllowed(p, this.cwdPolicy); },
        },
        onCwdChanged: (cwd, origin) => { if (rt.gen === gen) this.cwdChanged(rt, cwd, origin); },
        // Event-driven slot release: the session died on its own, so stop the driver now rather than waiting for the idle reaper.
        onEnded: () => { if (rt.gen === gen && rt.driver) this.stop(threadId, rt, 'idle'); },
        onRawEvent: (e) => { if (rt.gen === gen) this.opts.rawLog?.(threadId, e); },
        ...(this.coordTools ? { coordinationTools: () => this.coordTools!(threadId) } : {}),
      });
    } catch (err) {
      rt.gen++;
      throw new HostError('internal', err instanceof Error ? err.message : String(err));
    }
    rt.driver = driver;
  }

  private rememberNative(rt: Runtime, id: string): void {
    if (!rt.meta || rt.meta.nativeSessionId === id) return;
    rt.meta = { ...rt.meta, nativeSessionId: id, updatedAt: this.now() };
    this.metaStore.save(rt.meta);
  }

  /** A worktree tool moved the session: remember it for cold resume, tell clients. */
  private cwdChanged(rt: Runtime, cwd: string, originRepoPath?: string | null): void {
    if (!rt.meta) return;
    // A native session belongs to the directory it started in; resuming it from the new one fails.
    const { nativeSessionId: _gone, ...rest } = rt.meta;
    rt.meta = { ...rest, spec: { ...rt.meta.spec, cwd }, updatedAt: this.now() };
    this.metaStore.save(rt.meta);
    rt.journal.append({ name: 'session.cwd', args: { cwd, ...(originRepoPath !== undefined ? { originRepoPath } : {}) } }, this.now());
    if (this.coord) this.journalMeta(rt.meta.threadId, rt, 'cwd', cwd);
  }

  private updateSpec(rt: Runtime, patch: Partial<RemoteSessionSpec>): void {
    if (!rt.meta) return;
    rt.meta = { ...rt.meta, spec: { ...rt.meta.spec, ...patch }, updatedAt: this.now() };
    this.metaStore.save(rt.meta);
  }

  /** Stop the live process, leaving the journal consistent: no dangling turn, no dangling request. */
  private stop(threadId: string, rt: Runtime, reason: 'idle' | 'client'): void {
    const driver = rt.driver;
    if (!driver) return;
    const hadTurn = driver.turnInFlight;
    const cwd = driver.cwd;
    this.hostTools.cancelThread(threadId);
    try { driver.close(); } catch (err) { console.error(`close ${threadId}:`, err); }
    rt.gen++;
    rt.driver = null;
    for (const req of rt.journal.checkpoint().openRequests) {
      const requestId = (req.event.args as { requestId?: string; callId?: string }).requestId
        ?? (req.event.args as { callId?: string }).callId;
      if (requestId) rt.journal.append({ name: 'request_resolved', args: { requestId, outcome: 'canceled' } }, this.now());
    }
    if (hadTurn) this.emit(threadId, rt, { name: 'onInterrupted', args: [rt.meta?.nativeSessionId ?? ''] });
    rt.journal.append({
      name: 'session.state',
      args: { turnInFlight: false, hasPendingPermission: false, hostAttached: false, canIdleReap: true, closed: reason, ...(cwd ? { cwd } : {}) },
    }, this.now());
  }

  private runtime(threadId: string): Runtime {
    let rt = this.threads.get(threadId);
    if (!rt) {
      const journal = DiskJournal.open<WireEvent>(this.journalDir, threadId, wireJournalPolicy, {
        ...this.opts.journalOptions,
        // Every append point above (driver emit, host-tool emit, daemon-authored events) funnels
        // through this journal, so masking here covers the ndjson file AND the frames served from it.
        redact: redactWireEvent,
        epoch: this.opts.epoch,
        flushMs: this.opts.flushMs,
        isBoundary,
        isTurnInFlight: (cp) => cp.state?.event.name === 'session.state' && cp.state.event.args.turnInFlight === true,
      });
      rt = { journal, driver: null, meta: null, gen: 0, seenSends: [] };
      this.threads.set(threadId, rt);
      if (this.coord) {
        if (this.coord.isHomed(threadId)) journal.pinRetention();
        rt.seenSends = this.sendsFromJournal(journal);
      }
    }
    return rt;
  }

  /** The send keys the journal already holds (`user_message`), so a replayed or retried send cannot run twice after a restart. */
  private sendsFromJournal(journal: ThreadJournal): string[] {
    const replay = journal.replay(0);
    if (replay.kind !== 'entries') return [];
    const ids: string[] = [];
    for (const e of replay.entries) if (e.event.name === 'user_message') ids.push(e.event.args.messageId);
    return ids.slice(-SEEN_SENDS_KEPT);
  }

  // ── coordination plane ───────────────────────────────────────────────────

  /**
   * The single append point for events that become transcript rows or end turns. With the plane off this is exactly
   * `journal.append`. With it on, the daemon (not a client) mints the row ids, journals the notice a client used to
   * invent, and tells the registry about turn ends.
   */
  private emit(threadId: string, rt: Runtime, event: WireEvent): void {
    const coord = this.coord;
    if (!coord) { rt.journal.append(event, this.now()); return; }
    let out: WireEvent = event;
    if (event.name === 'onMessage' || event.name === 'onCompact') out = { ...event, messageId: randomUUID() } as unknown as WireEvent;
    let notice: WireEvent | null = null;
    if (event.name === 'tool.unavailable' && !this.noticedThisTurn.has(threadId)) {
      this.noticedThisTurn.add(threadId);
      out = { ...event, args: { ...event.args, noticed: true } };
      notice = { name: 'notice', args: { messageId: randomUUID(), status: 'failed', text: unavailableNotice(event.args) } };
    }
    rt.journal.append(out, this.now());
    if (notice) rt.journal.append(notice, this.now());
    const role = classifyWireEvent(event).role;
    if (role === 'turn_end') this.noticedThisTurn.delete(threadId);
    coord.observe(threadId, event);
  }

  private journalMeta(threadId: string, rt: Runtime, field: ThreadMetaField, value: unknown): void {
    this.emit(threadId, rt, { name: 'thread.meta', args: { field, value, bumpsCursor: metaBumpsCursor(field) } });
    this.coord?.noteMeta(threadId, field, value);
  }

  /** `thread.meta`: a client records a thread-record write. The daemon decides whether it bumps the review cursor. */
  setMeta(threadId: string, field: ThreadMetaField, value: unknown): void {
    if (!this.coord) throw new HostError('unknown_command', 'thread.meta needs coordination.enabled');
    const rt = this.requireThread(threadId);
    this.lastCommandAt = this.now();
    if (field === 'goal' && typeof value === 'string') this.updateSpec(rt, { goal: value });
    this.journalMeta(threadId, rt, field, value);
  }

  /** `thread.adopt`: this daemon becomes the thread's home. */
  adopt(threadId: string, homeEpoch: number, seed: ThreadAdoptSeed): ThreadAdoptReply {
    const coord = this.coord;
    if (!coord) throw new HostError('unknown_command', 'thread.adopt needs coordination.enabled');
    if (!isSafeThreadId(threadId)) throw new HostError('bad_frame', `invalid threadId "${threadId}"`);
    this.lastCommandAt = this.now();
    let res: { adopted: boolean; homeEpoch: number };
    try {
      res = coord.adopt(threadId, homeEpoch, seed);
    } catch (err) {
      throw new HostError('conflict', err instanceof Error ? err.message : String(err));
    }
    const rt = this.runtime(threadId);
    rt.journal.pinRetention();
    if (res.adopted) {
      this.emit(threadId, rt, { name: 'thread.adopted', args: { homeEpoch, seed } });
      rt.journal.flush(true);
    }
    return { adopted: res.adopted, homeEpoch: res.homeEpoch, lastSeq: rt.journal.lastSeq, epoch: this.opts.epoch };
  }

  /** The whole thread as projected from its journal, for a client that must rebuild (homed threads only). */
  projectedSnapshot(threadId: string): ProjectedThread | undefined {
    const coord = this.coord;
    const rec = coord?.record(threadId);
    const journal = this.threads.get(threadId)?.journal;
    if (!coord || !rec?.homed || !journal) return undefined;
    const replay = journal.replay(0);
    if (replay.kind !== 'entries') return undefined;
    return projectTranscript(replay.entries as TranscriptEntry[], { createdAt: rec.createdAt });
  }

  /** The narrow port the coordination service drives threads through. */
  coordinationPort(): CoordHostPort {
    return {
      specOf: (id) => this.threads.get(id)?.meta?.spec,
      open: (id, spec) => { this.open(id, spec); },
      send: (id, text, messageId) => { this.send(id, text, messageId); },
      isRunning: (id) => this.threads.get(id)?.driver?.turnInFlight === true,
      journalFor: (id) => this.journalFor(id),
    };
  }
}
