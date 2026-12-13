/**
 * permissionCard.ts
 *
 * The Deny / Allow (once) / Always buttons for a pending permission, shared by
 * the Kanban card and the OrchestratorDock so there is one implementation and
 * one resolution path: manager.resolvePermission(threadId, allow). Resolving in
 * either place resolves both because both read the same manager state.
 */
import type { ThreadManager } from './ThreadManager';
import { canAlwaysAllow, isHostExecPermission, summarizePermissionDetail } from './permissionDetail';
import { recordAlwaysAllow, type AlwaysAllowSettings } from './remoteAlwaysAllow';
import { canAllowForSession } from './sessionAllow';
import { addHostExecPrefixForDaemon, hostExecAlwaysAllowOffer, hostExecPrefixScopeFor, type HostExecPrefixSettings } from './hostExecPrefix';

export { summarizePermissionDetail };

export interface PermissionButtonDeps {
  manager: Pick<ThreadManager, 'resolvePermission' | 'getRemoteScope' | 'allowToolForSession'>;
  /** Read at click time, not build time: the settings object may be replaced after the buttons are built. */
  getSettings(): AlwaysAllowSettings & HostExecPrefixSettings & { remoteDaemons?: ReadonlyArray<{ id: string; managed?: string }> };
  saveSettings(): Promise<void>;
  /** hostExecState(managedPolicy.peek()).allowAlways, read when the buttons are built. */
  hostExecAllowAlways: boolean;
  guard?: PermissionGuard;
}

export type PendingPermissionInfo = ReturnType<ThreadManager['getPendingPermission']>;

/**
 * OPTIONAL stale-click guard (off by default: the board does not pass one; the OrchestratorDock tray does).
 * manager.resolvePermission resolves WHATEVER prompt is pending for the thread, and prompts queue per thread, so a
 * click on a card whose request has since been settled could approve the next one. With a guard, every action
 * compares the live pending request with the one the buttons were built for, immediately before resolving (and, for
 * the Always variants, again after the settings await), and does nothing on a mismatch.
 */
export interface PermissionGuard {
  /** manager.getPendingPermission(threadId), read at click time. */
  getPending(): PendingPermissionInfo;
  /** The request on screen is no longer the pending one: refresh the card. Nothing was resolved or recorded. */
  onStale(): void;
  /** Disable / re-enable the card's buttons (the first click disables them all). */
  setBusy(busy: boolean): void;
}

/**
 * Same prompt: same tool + detail and the same prompt id. With `requireId` (every guarded click) BOTH sides must carry
 * one: a guard fails closed rather than guessing from text that a queued prompt can repeat exactly.
 */
export function samePermissionPrompt(a: PendingPermissionInfo, b: PendingPermissionInfo, requireId = false): boolean {
  if (!a || !b) return false;
  if (a.toolName !== b.toolName || a.detail !== b.detail) return false;
  if (requireId && (a.promptId === undefined || b.promptId === undefined)) return false;
  return a.promptId === undefined || b.promptId === undefined || a.promptId === b.promptId;
}

/** Appends Deny / Allow / [Always `prefix`] / [Always] to `btns`. Every click stops propagation. */
export function appendPermissionButtons(
  btns: HTMLElement,
  threadId: string,
  pendingInfo: PendingPermissionInfo,
  deps: PermissionButtonDeps,
): void {
  const { manager, guard } = deps;
  const snapshot = pendingInfo;
  const stillPending = (): boolean => !guard || samePermissionPrompt(snapshot, guard.getPending(), true);
  /** Guarded: a stale card does nothing and refreshes; otherwise the card goes busy. Unguarded: always proceeds. */
  const begin = (): boolean => {
    if (!guard) return true;
    if (!stillPending()) { guard.onStale(); return false; }
    guard.setBusy(true);
    return true;
  };
  const resolve = (allow: boolean): void => {
    if (!stillPending()) { guard?.onStale(); return; }
    manager.resolvePermission(threadId, allow);
    if (!guard) return;
    // Settled -> the card leaves on permission_resolved. If the prompt is still the pending one afterwards the action
    // did not take: let the user try again.
    setTimeout(() => { if (samePermissionPrompt(snapshot, guard.getPending(), true)) guard.setBusy(false); }, 0);
  };
  const deny = btns.createEl('button', { text: 'Deny', cls: 'ct-permission-btn ct-permission-deny' });
  deny.addEventListener('click', (e) => { e.stopPropagation(); if (begin()) resolve(false); });
  const allow = btns.createEl('button', { text: !!pendingInfo && isHostExecPermission(pendingInfo.toolName) ? 'Allow once' : 'Allow', cls: 'ct-permission-btn ct-permission-allow' });
  allow.addEventListener('click', (e) => { e.stopPropagation(); if (begin()) resolve(true); });
  appendAlwaysControl(btns, buildAlwaysChoices(pendingInfo, threadId, deps), begin, () => resolve(true));
}

/** One way to approve "from now on". `run` records the standing approval; the caller then allows the pending call. */
export interface AlwaysChoice {
  label: string;
  /** Second, muted line in the menu: what exactly is remembered and for how long. */
  hint: string;
  /** Button text when this is the only choice (no menu). */
  soloLabel: string;
  run(): void | Promise<void>;
}

export interface AlwaysChoiceDeps {
  manager: Pick<ThreadManager, 'getRemoteScope' | 'allowToolForSession'>;
  getSettings(): AlwaysAllowSettings & HostExecPrefixSettings & { remoteDaemons?: ReadonlyArray<{ id: string; managed?: string }> };
  saveSettings(): Promise<void>;
  /** hostExecState(managedPolicy.peek()).allowAlways */
  hostExecAllowAlways: boolean;
}

/**
 * Everything "Always" can mean for this request, safest first: this thread only (in memory), a saved command prefix
 * (host_exec), every session (saved tool approval). Shared by every approval surface so they cannot drift.
 */
export function buildAlwaysChoices(
  pending: PendingPermissionInfo,
  threadId: string,
  deps: AlwaysChoiceDeps,
): AlwaysChoice[] {
  const choices: AlwaysChoice[] = [];
  if (pending && canAllowForSession(pending.toolName) && (!isHostExecPermission(pending.toolName) || deps.hostExecAllowAlways)) {
    const tool = pending.toolName;
    choices.push({
      label: 'This session',
      hint: isHostExecPermission(tool) ? 'Any command, this thread only' : 'This thread only, until reload',
      soloLabel: 'This session',
      run: () => { deps.manager.allowToolForSession(threadId, tool); },
    });
  }
  const prefix = hostExecAlwaysAllowOffer(pending, deps.hostExecAllowAlways);
  if (prefix) {
    choices.push({
      label: `\`${prefix}\``,
      hint: 'Saved, this command only',
      soloLabel: `Always \`${prefix}\``,
      run: async () => {
        // Scoped to this thread's daemon when remote, so a standing approval never bleeds across daemons.
        const settings = deps.getSettings();
        const scope = hostExecPrefixScopeFor(deps.manager.getRemoteScope(threadId), settings.remoteDaemons);
        if (addHostExecPrefixForDaemon(settings, scope, prefix)) await deps.saveSettings();
      },
    });
  }
  if (!pending || canAlwaysAllow(pending.toolName)) {
    choices.push({
      label: 'Every session',
      hint: 'Saved in settings',
      soloLabel: 'Always',
      run: async () => {
        if (pending && recordAlwaysAllow(deps.getSettings(), pending.toolName, deps.manager.getRemoteScope(threadId))) await deps.saveSettings();
      },
    });
  }
  return choices;
}

/**
 * One compact control instead of a button per choice: a lone choice is a plain button; several collapse into
 * `Always ▾`, whose list opens inline (a full-width row inside the same wrapping action row, so it can never be
 * clipped by a narrow card or tray). `begin` is the surface's busy/stale guard; `allow` approves the pending call.
 */
export function appendAlwaysControl(
  btns: HTMLElement,
  choices: AlwaysChoice[],
  begin: () => boolean,
  allow: () => void,
): void {
  if (choices.length === 0) return;
  const pick = async (c: AlwaysChoice): Promise<void> => {
    if (!begin()) return;
    await c.run();
    allow();
  };
  if (choices.length === 1) {
    const only = btns.createEl('button', { text: choices[0].soloLabel, cls: 'ct-permission-btn ct-permission-always' });
    only.addEventListener('click', (e) => { e.stopPropagation(); void pick(choices[0]); });
    return;
  }
  // display:contents: toggle and list are flex children of the action row, yet one element a surface can remove or hide.
  const group = btns.createDiv({ cls: 'ct-permission-always-group' });
  const toggle = group.createEl('button', {
    text: 'Always \u25BE', cls: 'ct-permission-btn ct-permission-always',
    attr: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
  });
  const menu = group.createDiv({ cls: 'ct-permission-always-menu', attr: { role: 'menu' } });
  menu.hidden = true;
  const setOpen = (open: boolean): void => { menu.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); };
  toggle.addEventListener('click', (e) => { e.stopPropagation(); setOpen(menu.hidden); });
  group.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Escape') { setOpen(false); toggle.focus(); } });
  for (const c of choices) {
    const item = menu.createEl('button', { cls: 'ct-permission-choice', attr: { type: 'button', role: 'menuitem' } });
    item.createSpan({ cls: 'ct-permission-choice-label', text: c.label });
    item.createSpan({ cls: 'ct-permission-choice-hint', text: c.hint });
    item.addEventListener('click', (e) => { e.stopPropagation(); setOpen(false); void pick(c); });
  }
}
