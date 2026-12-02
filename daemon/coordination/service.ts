/**
 * CoordinationService: the daemon's thread registry and the authority rules around it (ADR "daemon-native coordination
 * plane", Phase 1).
 *
 * Who may do what is decided HERE, from facts the daemon holds, never from what a client or a model says about itself:
 *
 *   - ROLE is derived. A root thread is an orchestrator only if the operator listed it in `coordination.grant`;
 *     a child is an orchestrator while its depth is below `grant.maxDepth`, else a worker. No grant, no authority.
 *   - A SPAWN passes through one checkpoint (`spawn`): plane enabled, grant present, caller is an orchestrator, same
 *     project, depth, live children, rate. Every refusal fails closed into the needs-you inbox for a human, and the
 *     caller gets the reason as a tool error.
 *   - READ/WRITE access to other threads is limited to the caller's own descendants.
 *
 * State is the `CoordinationStore` (WAL + snapshot). The service never touches a journal; the host reports turn events
 * through `observe` and gives the service a narrow port to start and message threads.
 */
import { randomUUID } from 'node:crypto';
import type {
  CoordinationConfig, CoordinationGrant, CoordinationStateReply, CoordinationThread, InboxItem, RemoteSessionSpec, ThreadAdoptSeed,
  ThreadRole, WireEvent,
} from '../../src/protocol';
import type { Journal } from '../../src/protocol/journal';
import type { CoordinationStore } from './store';

/** What the service needs from the thread host. */
export interface CoordHostPort {
  /** The validated spec the thread was opened with (the recipe), if the host knows it. */
  specOf(threadId: string): RemoteSessionSpec | undefined;
  /** Open a new session. Throws when the host's policy refuses it. */
  open(threadId: string, spec: RemoteSessionSpec): void;
  /** Start a turn. Throws when it cannot start. */
  send(threadId: string, text: string, messageId: string): void;
  isRunning(threadId: string): boolean;
  journalFor(threadId: string): Journal<WireEvent> | null;
}

export interface CoordinationServiceOptions {
  store: CoordinationStore;
  config: CoordinationConfig;
  host: CoordHostPort;
  now?: () => number;
}

export interface SpawnRequest {
  prompt: string;
  title?: string;
  cwd?: string;
  /** Omitted = the parent's project. Anything else must equal it: cross-project spawns are denied. */
  projectId?: string | null;
}

export class SpawnDenied extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
    this.name = 'SpawnDenied';
  }
}

const RESULT_TEXT_MAX = 8_000;
const RATE_WINDOW_MS = 60_000;

export class CoordinationService {
  private readonly store: CoordinationStore;
  private readonly host: CoordHostPort;
  private readonly now: () => number;
  private readonly lastText = new Map<string, string>();
  /** Specs seen at open, for a parent the host has no recipe for yet. */
  private readonly specs = new Map<string, RemoteSessionSpec>();

  constructor(private readonly opts: CoordinationServiceOptions) {
    this.store = opts.store;
    this.host = opts.host;
    this.now = opts.now ?? (() => Date.now());
  }

  get enabled(): boolean { return this.opts.config.enabled; }
  get grant(): CoordinationGrant | null { return this.opts.config.grant ?? null; }

  // ── registry ─────────────────────────────────────────────────────────────

  /** A thread the host opened. Idempotent; a thread the daemon already knows keeps its record. */
  registerRoot(threadId: string, spec?: RemoteSessionSpec, projectId?: string | null): void {
    if (!this.enabled) return;
    if (spec) this.specs.set(threadId, spec);
    if (this.store.state.threads[threadId]) return;
    const listed = this.grant?.orchestrators.includes(threadId) === true;
    this.store.apply({
      t: 'thread.put',
      thread: {
        threadId, role: listed ? 'orchestrator' : 'thread', parentId: null, depth: 0, projectId: projectId ?? null,
        homed: listed, homeEpoch: 0, createdAt: this.now(), state: 'idle', children: [],
      },
    });
  }

  record(threadId: string): CoordinationThread | undefined {
    return this.store.state.threads[threadId];
  }

  /** Derived live from the grant on every call, so removing a grant removes the authority at once. */
  roleOf(threadId: string): ThreadRole {
    const rec = this.record(threadId);
    const grant = this.grant;
    if (!this.enabled || !grant || !rec) return 'thread';
    if (rec.parentId === null) return grant.orchestrators.includes(threadId) ? 'orchestrator' : 'thread';
    return rec.depth < grant.maxDepth ? 'orchestrator' : 'worker';
  }

  toolsAllowed(threadId: string): boolean {
    return this.roleOf(threadId) === 'orchestrator';
  }

  /** The daemon is this thread's home (adopted, listed in the grant, or spawned by the plane): keep its journal for good. */
  isHomed(threadId: string): boolean {
    return this.enabled && this.record(threadId)?.homed === true;
  }

  isDescendant(ancestorId: string, threadId: string): boolean {
    let cur = this.record(threadId);
    for (let guard = 0; cur && cur.parentId && guard < 64; guard++) {
      if (cur.parentId === ancestorId) return true;
      cur = this.record(cur.parentId);
    }
    return false;
  }

  /** What `caller` may touch: its own descendants, and itself for reading. */
  canAccess(callerId: string, targetId: string, operation: 'read' | 'write' | 'notes'): boolean {
    if (targetId === callerId) return operation === 'read';
    return this.isDescendant(callerId, targetId);
  }

  snapshot(): CoordinationStateReply {
    const threads = Object.values(this.store.state.threads).map((t) => ({ ...t, role: this.roleOf(t.threadId), children: [...t.children] }));
    return { enabled: this.enabled, grant: this.grant, threads, inbox: this.store.state.inbox.map((i) => ({ ...i })) };
  }

  // ── spawn ────────────────────────────────────────────────────────────────

  async spawn(parentId: string, req: SpawnRequest): Promise<{ threadId: string; title: string }> {
    const deny = (reason: string, message: string, detail: Record<string, unknown> = {}): never => {
      if (this.enabled) {
        this.store.apply({
          t: 'inbox.add',
          item: { id: randomUUID(), at: this.now(), threadId: parentId, kind: 'spawn_denied', reason, detail: { ...detail, prompt: req.prompt.slice(0, 200) } },
        });
      }
      throw new SpawnDenied(reason, message);
    };
    if (!this.enabled) throw new SpawnDenied('disabled', 'Spawn denied: the coordination plane is disabled on this daemon.');
    const grant = this.grant;
    if (!grant) return deny('no_grant', 'Spawn denied: no grant. An operator must set coordination.grant on the daemon before agents may create threads.');
    const parent = this.record(parentId);
    if (!parent || this.roleOf(parentId) !== 'orchestrator') {
      return deny('not_orchestrator', `Spawn denied: thread ${parentId} is not an orchestrator under the daemon's grant.`);
    }
    if (req.projectId !== undefined && (req.projectId ?? null) !== parent.projectId) {
      return deny('cross_project', 'Spawn denied: cross-project spawn. A thread may only create threads in its own project.', { requested: req.projectId, own: parent.projectId });
    }
    if (parent.depth + 1 > grant.maxDepth) {
      return deny('depth', `Spawn denied: depth ${parent.depth + 1} exceeds the grant's maxDepth ${grant.maxDepth}.`);
    }
    const live = parent.children.filter((c) => this.record(c)?.state === 'running').length;
    if (live >= grant.maxLiveChildren) {
      return deny('live_children', `Spawn denied: ${live} live children (maxLiveChildren ${grant.maxLiveChildren}). Wait for one to finish.`);
    }
    const at = this.now();
    const recent = this.store.state.spawns.filter((s) => s.parentId === parentId && s.at > at - RATE_WINDOW_MS).length;
    if (recent >= grant.maxSpawnsPerMinute) {
      return deny('rate', `Spawn denied: rate limit (${grant.maxSpawnsPerMinute} spawns per minute). Retry shortly.`);
    }

    const parentSpec = this.host.specOf(parentId) ?? this.specs.get(parentId);
    if (!parentSpec) return deny('no_spec', `Spawn denied: the daemon has no session recipe for ${parentId}.`);
    // A child is the parent's own configuration, so it can never be granted more than its parent has (permission mode,
    // harness, workspace policy re-checked by the host's `open`). It does not inherit the parent's host tools, its
    // native session, or its goal.
    const { hostTools: _tools, resume: _resume, resumeFallbackHistory: _fb, goal: _goal, ...inherited } = parentSpec;
    const spec: RemoteSessionSpec = { ...inherited, ...(req.cwd ? { cwd: req.cwd } : {}) };
    const threadId = `w-${randomUUID().slice(0, 12)}`;
    const title = req.title?.trim() || req.prompt.trim().slice(0, 60);
    this.store.apply({
      t: 'thread.put',
      thread: {
        threadId, role: 'worker', parentId, depth: parent.depth + 1, projectId: parent.projectId, homed: true, homeEpoch: 0,
        createdAt: at, state: 'running', children: [], title,
      },
    });
    this.store.apply({ t: 'spawn', parentId, at });
    try {
      this.host.open(threadId, spec);
      this.host.send(threadId, req.prompt, randomUUID());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.apply({ t: 'thread.patch', threadId, patch: { state: 'failed', result: { status: 'failed', text: message.slice(0, RESULT_TEXT_MAX), at: this.now() } } });
      throw err instanceof Error ? err : new Error(message);
    }
    return { threadId, title };
  }

  // ── turns ────────────────────────────────────────────────────────────────

  /** Every event journaled for a registered thread. Cheap for anything that does not change the registry. */
  observe(threadId: string, event: WireEvent): void {
    const rec = this.record(threadId);
    if (!rec) return;
    const args = event.args as unknown;
    const list = Array.isArray(args) ? args as unknown[] : [];
    const finish = (state: 'done' | 'failed' | 'interrupted', text: string): void => {
      this.lastText.delete(threadId);
      this.store.apply({ t: 'thread.patch', threadId, patch: { state, result: { status: state, text: text.slice(0, RESULT_TEXT_MAX), at: this.now() } } });
    };
    switch (event.name) {
      case 'user_message':
        if (rec.state !== 'running') this.store.apply({ t: 'thread.patch', threadId, patch: { state: 'running' } });
        return;
      case 'onMessage':
        this.lastText.set(threadId, String(list[0] ?? ''));
        return;
      case 'onDone': {
        const meta = list[3] as { queuedTurnCount?: number } | undefined;
        if ((meta?.queuedTurnCount ?? 0) > 0) return;
        finish('done', this.lastText.get(threadId) ?? '');
        return;
      }
      case 'onInterrupted':
        finish('interrupted', this.lastText.get(threadId) ?? 'interrupted');
        return;
      case 'onError': {
        const e = list[0] as { message?: string } | undefined;
        finish('failed', e?.message ?? 'error');
        return;
      }
      default:
        return;
    }
  }

  /** After a restart no turn can still be running: close out what the registry believes is. */
  reconcileAfterRestart(): string[] {
    const closed: string[] = [];
    for (const t of Object.values(this.store.state.threads)) {
      if (t.state !== 'running') continue;
      this.store.apply({
        t: 'thread.patch', threadId: t.threadId,
        patch: { state: 'interrupted', result: { status: 'interrupted', text: 'The daemon restarted while this turn was running', at: this.now() } },
      });
      closed.push(t.threadId);
    }
    return closed;
  }

  // ── adoption and metadata ────────────────────────────────────────────────

  /** `thread.adopt`. The fence: a higher epoch wins, the same epoch is a retry, a lower one is a stale home. */
  adopt(threadId: string, homeEpoch: number, seed: ThreadAdoptSeed): { adopted: boolean; homeEpoch: number } {
    const existing = this.record(threadId);
    if (existing && existing.homeEpoch > homeEpoch) {
      throw new Error(`thread ${threadId} is already homed here at homeEpoch ${existing.homeEpoch}; refusing stale homeEpoch ${homeEpoch}`);
    }
    if (existing && existing.homeEpoch === homeEpoch) return { adopted: false, homeEpoch };
    const projectId = seed.projectId !== undefined ? seed.projectId : (existing?.projectId ?? null);
    if (existing) {
      this.store.apply({ t: 'thread.patch', threadId, patch: { homed: true, homeEpoch, projectId, ...(seed.title ? { title: seed.title } : {}) } });
    } else {
      this.store.apply({
        t: 'thread.put',
        thread: {
          threadId, role: 'thread', parentId: null, depth: 0, projectId, homed: true, homeEpoch,
          createdAt: seed.createdAt ?? this.now(), state: 'idle', children: [], ...(seed.title ? { title: seed.title } : {}),
        },
      });
    }
    return { adopted: true, homeEpoch };
  }

  /** A `thread.meta` write that the registry mirrors (project and title). */
  noteMeta(threadId: string, field: string, value: unknown): void {
    const rec = this.record(threadId);
    if (!rec) return;
    if (field === 'project') this.store.apply({ t: 'thread.patch', threadId, patch: { projectId: typeof value === 'string' && value ? value : null } });
    else if (field === 'title' && typeof value === 'string') this.store.apply({ t: 'thread.patch', threadId, patch: { title: value } });
  }

  // ── reads for the tools ──────────────────────────────────────────────────

  isRunning(threadId: string): boolean {
    return this.host.isRunning(threadId);
  }

  journalFor(threadId: string): Journal<WireEvent> | null {
    return this.host.journalFor(threadId);
  }

  send(threadId: string, text: string): void {
    this.host.send(threadId, text, randomUUID());
  }

  close(): void { this.store.close(); }

  inbox(): InboxItem[] {
    return this.store.state.inbox;
  }
}
