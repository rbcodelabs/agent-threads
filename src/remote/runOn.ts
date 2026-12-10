/**
 * "Run on: This computer / <daemon>" choice made at thread creation (the
 * dispatch send-button menu, next to Run in Container/Host). Pure logic so the
 * picker, the dashboards that forward its result, and the tests agree.
 */
import type { RemoteDaemonConfig } from '../types';
import type { ConnectionStatus } from './DaemonClient';
import type { RemoteConnection } from '../composerSettings';

/** Sentinel target ID in `PluginSettings.runOnPriority` representing "This computer". */
export const RUN_ON_LOCAL_TARGET = ':local';

/** Map a daemon client's connection status to the composer indicator's connection state. */
export function connectionStatusToRemoteConnection(status: ConnectionStatus | undefined): RemoteConnection {
  if (status === 'connected') return 'connected';
  if (status === 'unreachable' || status === 'unauthorized' || status === 'incompatible' || status === 'closed') {
    return 'unreachable';
  }
  return 'pending';
}

/**
 * Normalize a configured `runOnPriority` against the currently valid universe of targets.
 * Desktop universe is `[RUN_ON_LOCAL_TARGET, ...daemons.map(d => d.id)]`; mobile excludes `:local`.
 * When `priority` is `undefined`, all valid targets are active in default order and none are excluded.
 */
export function normalizeRunOnPriority(
  priority: readonly string[] | undefined,
  daemons: readonly RemoteDaemonConfig[],
  isMobile: boolean,
): { active: string[]; excluded: string[] } {
  const universe: string[] = [];
  const seenUniverse = new Set<string>();
  const addUniverse = (id: string) => {
    if (!seenUniverse.has(id)) {
      seenUniverse.add(id);
      universe.push(id);
    }
  };
  if (!isMobile) addUniverse(RUN_ON_LOCAL_TARGET);
  for (const d of daemons) addUniverse(d.id);

  if (priority === undefined) {
    return { active: universe, excluded: [] };
  }

  const active: string[] = [];
  const activeSet = new Set<string>();
  for (const id of priority) {
    if (seenUniverse.has(id) && !activeSet.has(id)) {
      activeSet.add(id);
      active.push(id);
    }
  }
  const excluded = universe.filter((id) => !activeSet.has(id));
  return { active, excluded };
}

/** Move the entry at `index` up (`-1`) or down (`1`) by one slot. Out-of-bounds moves are no-ops. */
export function moveRunOnPriority(active: readonly string[], index: number, delta: -1 | 1): string[] {
  const next = [...active];
  const targetIndex = index + delta;
  if (index < 0 || index >= next.length || targetIndex < 0 || targetIndex >= next.length) {
    return next;
  }
  const tmp = next[index];
  next[index] = next[targetIndex];
  next[targetIndex] = tmp;
  return next;
}

/** Exclude `targetId` from the active priority list (keeps the last remaining target if only one is left). */
export function excludeRunOnPriority(active: readonly string[], targetId: string): string[] {
  if (active.length <= 1) return [...active];
  const next = active.filter((id) => id !== targetId);
  return next.length > 0 ? next : [...active];
}

/** Append `targetId` to the active priority list if not already present. */
export function includeRunOnPriority(active: readonly string[], targetId: string): string[] {
  if (active.includes(targetId)) return [...active];
  return [...active, targetId];
}

/** Remove a deleted daemon from a configured priority list, preserving `undefined`. */
export function pruneRunOnPriority(
  priority: readonly string[] | undefined,
  removedDaemonId: string,
): string[] | undefined {
  if (priority === undefined) return undefined;
  return priority.filter((id) => id !== removedDaemonId);
}

/**
 * Pick the highest-priority reachable (or still-warming) default Run-on target.
 * Never silently falls back to `:local` when `:local` was excluded from `priority`.
 */
export function resolveDefaultRunOn(input: {
  priority: readonly string[] | undefined;
  daemons: readonly RemoteDaemonConfig[];
  getStatus: (daemonId: string) => ConnectionStatus | undefined;
  isAllowed?: (daemonId: string | undefined) => boolean;
  isMobile?: boolean;
}): { daemonId: string | undefined; pendingDaemonIds: string[] } {
  if (input.priority === undefined) {
    return { daemonId: undefined, pendingDaemonIds: [] };
  }
  const daemonIds = new Set(input.daemons.map((d) => d.id));
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const id of input.priority) {
    if (seen.has(id)) continue;
    const isValid = id === RUN_ON_LOCAL_TARGET ? !input.isMobile : daemonIds.has(id);
    if (!isValid) continue;
    const allowed = input.isAllowed?.(id === RUN_ON_LOCAL_TARGET ? undefined : id) ?? true;
    if (!allowed) continue;
    seen.add(id);
    candidates.push(id);
  }
  if (candidates.length === 0) {
    return { daemonId: undefined, pendingDaemonIds: [] };
  }

  const pendingDaemonIds: string[] = [];
  for (const id of candidates) {
    if (id === RUN_ON_LOCAL_TARGET) {
      return { daemonId: undefined, pendingDaemonIds };
    }
    const status = input.getStatus(id);
    if (status === 'connected') {
      return { daemonId: id, pendingDaemonIds };
    }
    if (status === undefined || status === 'idle' || status === 'connecting') {
      pendingDaemonIds.push(id);
      return { daemonId: id, pendingDaemonIds };
    }
    // 'reconnecting' | 'unreachable' | 'unauthorized' | 'incompatible' | 'closed' -> skip to next candidate
  }

  const first = candidates[0];
  return {
    daemonId: first === RUN_ON_LOCAL_TARGET ? undefined : first,
    pendingDaemonIds,
  };
}

/** What a surface forwards to `dispatchNewThread` when the user picked a daemon. */
export interface RunOnRemote {
  daemonId: string;
  /** Absolute folder on the daemon's machine. */
  cwd: string;
}

export interface RunOnSelection {
  /** Undefined = this computer. */
  daemonId?: string;
  /** Folder typed for the daemon; ignored for this computer. */
  cwd?: string;
}

export type RunOnResult =
  | { ok: true; remote?: RunOnRemote }
  | { ok: false; reason: string };

export function normalizeRemoteCwd(input: string): { ok: true; cwd: string } | { ok: false; reason: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: 'Enter the folder on the remote machine to work in.' };
  if (!raw.startsWith('/')) return { ok: false, reason: 'Use an absolute path on the remote machine (it starts with "/").' };
  if (/[\0\n\r]/.test(raw)) return { ok: false, reason: 'That path contains characters a folder cannot have.' };
  const collapsed = raw.replace(/\/{2,}/g, '/');
  let end = collapsed.length;
  while (end > 1 && collapsed[end - 1] === '/') end--;
  const cwd = collapsed.slice(0, end);
  return { ok: true, cwd };
}

/**
 * Resolve the picker state at send time. A daemon that has since been removed
 * from Settings is an error, never a silent fall back to running locally.
 */
export function resolveRunOn(selection: RunOnSelection, daemons: readonly RemoteDaemonConfig[]): RunOnResult {
  if (!selection.daemonId) return { ok: true };
  const daemon = daemons.find((d) => d.id === selection.daemonId);
  if (!daemon) return { ok: false, reason: 'The selected remote daemon is no longer configured. Choose "This computer" or re-add it in Settings.' };
  const cwd = normalizeRemoteCwd(selection.cwd ?? daemon.defaultCwdRoot ?? '');
  if (!cwd.ok) return cwd;
  return { ok: true, remote: { daemonId: daemon.id, cwd: cwd.cwd } };
}

/** Send-button label fragment, e.g. ` on my-server`. */
export function runOnSuffix(selection: RunOnSelection, daemons: readonly RemoteDaemonConfig[]): string {
  if (!selection.daemonId) return '';
  const daemon = daemons.find((d) => d.id === selection.daemonId);
  return daemon ? ` on ${daemon.name}` : '';
}
