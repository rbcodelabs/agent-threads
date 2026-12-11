/**
 * sessionAllow.ts — "Always for this session".
 *
 * A third approval class between "Allow once" and the persisted "Always Allow": the user approves a tool for the rest
 * of THIS thread, in memory only. Nothing is written to settings, so a reload, a restart or deleting the thread ends
 * it, and it never reaches another thread (or another daemon's threads).
 *
 * Unlike the persisted list it also covers `host_exec`, which `canAlwaysAllow` excludes: the user opts in knowingly for
 * a bounded time. The key is the TOOL (every command), not a command prefix, so the card labels it accordingly.
 * `sync_resolve_conflict` stays per-call: what it approves is the specific resolution, which a blanket grant can't
 * describe. Pure: no Obsidian/Node deps.
 */
import { isHostExecPermission, isToolInAllowedList } from './toolNameUtils';

/** Tools whose approval is about the specific input, so it is never remembered, even for a session. */
export function canAllowForSession(toolName: string): boolean {
  return !toolName.includes('sync_resolve_conflict');
}

export class SessionAllowStore {
  private readonly byThread = new Map<string, Set<string>>();

  /** Records the grant. False when nothing changed (already present, or never allowable). */
  add(threadId: string, toolName: string): boolean {
    if (!toolName || !canAllowForSession(toolName)) return false;
    const set = this.byThread.get(threadId) ?? new Set<string>();
    if (isToolInAllowedList(toolName, set)) return false;
    set.add(toolName);
    this.byThread.set(threadId, set);
    return true;
  }

  has(threadId: string, toolName: string): boolean {
    const set = this.byThread.get(threadId);
    return !!set && canAllowForSession(toolName) && isToolInAllowedList(toolName, set);
  }

  /** Tool names granted for this thread, for display. */
  list(threadId: string): string[] {
    return [...(this.byThread.get(threadId) ?? [])];
  }

  clear(threadId: string): void { this.byThread.delete(threadId); }
}

/** Label for the card button: host_exec says what it really grants. */
export function sessionAllowLabel(toolName: string): string {
  return isHostExecPermission(toolName) ? 'Always this session (any command)' : 'Always this session';
}
