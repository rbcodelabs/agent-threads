/**
 * coordination.ts
 *
 * Wire and config shapes of the daemon-native coordination plane (ADR "daemon-native coordination plane",
 * Phase 1). Pure types and small pure helpers; the daemon owns the behavior (`daemon/coordination/`).
 *
 * Everything here is additive within protocol v1 and inert unless the daemon runs with `coordination.enabled`.
 */

/** What the daemon lets a thread do. Derived by the daemon from the registry and the grant, never claimed by a client or a model. */
export type ThreadRole = 'orchestrator' | 'worker' | 'thread';

/**
 * The human-set authority an agent may exercise. Lives in the daemon's `config.json` (an operator edits it; no tool
 * writes it). No grant means no agent authority: nothing is an orchestrator and every spawn is denied.
 */
export interface CoordinationGrant {
  /** Root thread ids allowed to act as orchestrators. */
  orchestrators: string[];
  /**
   * Deepest thread a spawn may create (a root is depth 0). 1 = orchestrators spawn workers that cannot spawn;
   * 2 = those workers are orchestrators too, and so on.
   */
  maxDepth: number;
  /** At most this many children of one parent that have not finished. */
  maxLiveChildren: number;
  /** At most this many spawns by one parent in any 60 s window. */
  maxSpawnsPerMinute: number;
}

export interface CoordinationConfig {
  /** Default false. With it off the daemon behaves byte-for-byte as before. */
  enabled: boolean;
  grant?: CoordinationGrant;
}

/** Validate the `coordination` key of config.json. Throws a message naming the problem; absent = disabled. */
export function parseCoordinationConfig(raw: unknown): CoordinationConfig {
  if (raw === undefined || raw === null) return { enabled: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid coordination: expected an object');
  const o = raw as Record<string, unknown>;
  if (o.enabled !== undefined && typeof o.enabled !== 'boolean') throw new Error('invalid coordination.enabled: expected true or false');
  const enabled = o.enabled === true;
  if (o.grant === undefined || o.grant === null) return { enabled };
  if (typeof o.grant !== 'object' || Array.isArray(o.grant)) throw new Error('invalid coordination.grant: expected an object');
  const g = o.grant as Record<string, unknown>;
  const int = (name: string, v: unknown, min: number, dflt: number): number => {
    if (v === undefined) return dflt;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new Error(`invalid coordination.grant.${name}: ${String(v)}`);
    return v;
  };
  const orchestrators = g.orchestrators ?? [];
  if (!Array.isArray(orchestrators) || !orchestrators.every((x) => typeof x === 'string' && x.length > 0)) {
    throw new Error('invalid coordination.grant.orchestrators: expected a list of thread ids');
  }
  return {
    enabled,
    grant: {
      orchestrators: [...new Set(orchestrators as string[])],
      maxDepth: int('maxDepth', g.maxDepth, 0, 1),
      maxLiveChildren: int('maxLiveChildren', g.maxLiveChildren, 0, 4),
      maxSpawnsPerMinute: int('maxSpawnsPerMinute', g.maxSpawnsPerMinute, 0, 10),
    },
  };
}

export type CoordinationRunState = 'running' | 'done' | 'failed' | 'interrupted' | 'idle';

/** One thread in the daemon's registry. */
export interface CoordinationThread {
  threadId: string;
  role: ThreadRole;
  parentId: string | null;
  depth: number;
  projectId: string | null;
  /** The daemon is this thread's home: its journal is the record and is never pruned. */
  homed: boolean;
  /** Fence for `thread.adopt`: a lower epoch than the stored one is refused. 0 = never adopted. */
  homeEpoch: number;
  createdAt: number;
  state: CoordinationRunState;
  children: string[];
  title?: string;
  /** Last turn's outcome (what a parent reads after `threads_wait`). */
  result?: { status: 'done' | 'failed' | 'interrupted'; text: string; at: number };
}

/** A decision only a human can make: the agent's request was refused and is parked here. */
export interface InboxItem {
  id: string;
  at: number;
  threadId: string;
  kind: 'spawn_denied';
  reason: string;
  detail: Record<string, unknown>;
  resolved?: boolean;
}

/** Reply to `coordination.state`. */
export interface CoordinationStateReply {
  enabled: boolean;
  grant: CoordinationGrant | null;
  threads: CoordinationThread[];
  inbox: InboxItem[];
}

/** Reply to `thread.adopt`. */
export interface ThreadAdoptReply {
  adopted: boolean;
  homeEpoch: number;
  lastSeq: number;
  epoch: string;
}

/** Advertised by a daemon with `coordination.enabled`. */
export const COORDINATION_CAPABILITY = 'coordination.v1';
