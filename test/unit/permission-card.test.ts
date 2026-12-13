/**
 * permission-card.test.ts
 * @vitest-environment jsdom
 *
 * Contract of the shared permission-button helper used by the Kanban card
 * (and later the OrchestratorDock).
 */
import '../setup/obsidian-dom';
import { vi, describe, it, expect } from 'vitest';
import { appendPermissionButtons, summarizePermissionDetail } from '../../src/permissionCard';

function setup(
  pending: { toolName: string; detail: string } | undefined,
  over: { remote?: { daemonId: string }; allowAlways?: boolean; remoteDaemons?: Array<{ id: string; managed?: string }> } = {},
) {
  const order: string[] = [];
  const manager = {
    resolvePermission: vi.fn((_id: string, allow: boolean) => { order.push(`resolve:${allow}`); }),
    getRemoteScope: vi.fn(() => over.remote ?? null),
    allowToolForSession: vi.fn((_id: string, _tool: string) => { order.push('session'); return true; }),
  };
  const settings = {
    alwaysAllowedTools: [] as string[],
    hostExecAlwaysAllowedPrefixes: [] as string[],
    ...(over.remoteDaemons ? { remoteDaemons: over.remoteDaemons } : {}),
  } as {
    alwaysAllowedTools: string[];
    hostExecAlwaysAllowedPrefixes: string[];
    remoteAlwaysAllowedTools?: Record<string, string[]>;
    remoteHostExecAlwaysAllowedPrefixes?: Record<string, string[]>;
    remoteDaemons?: Array<{ id: string; managed?: string }>;
  };
  const saveSettings = vi.fn(async () => { order.push('save'); });
  const el = document.createElement('div');
  let current = settings;
  appendPermissionButtons(el, 'thread-1', pending, { manager, getSettings: () => current, saveSettings, hostExecAllowAlways: over.allowAlways ?? true });
  return { el, manager, settings, saveSettings, order, replaceSettings: (next: typeof settings) => { current = next; }, btns: Array.from(el.querySelectorAll('button')) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
/** The menu item whose label is exactly `label` (menu items stay in the DOM while hidden, so a click works directly). */
const choice = (btns: HTMLButtonElement[], label: string): HTMLButtonElement => {
  const hit = btns.find((b) => b.querySelector('.ct-permission-choice-label')?.textContent === label);
  if (!hit) throw new Error(`no choice "${label}"`);
  return hit;
};
/** What the card shows without opening the menu: top-level buttons only. */
const primary = (el: HTMLElement): string[] =>
  Array.from(el.querySelectorAll('button')).filter((b) => !b.classList.contains('ct-permission-choice')).map((b) => b.textContent ?? '');
const choiceLabels = (el: HTMLElement): string[] =>
  Array.from(el.querySelectorAll('.ct-permission-choice-label')).map((n) => n.textContent ?? '');

describe('appendPermissionButtons', () => {
  it('appends into the given container and returns nothing', () => {
    const { el, btns } = setup({ toolName: 'Edit', detail: '{}' });
    expect(btns.length).toBeGreaterThan(0);
    expect(primary(el)).toEqual(['Deny', 'Allow', 'Always \u25BE']);
    expect(choiceLabels(el)).toEqual(['This session', 'Every session']);
    // Closed until the toggle is clicked.
    const toggle = el.querySelector('.ct-permission-always') as HTMLElement;
    const menu = el.querySelector('.ct-permission-always-menu') as HTMLElement;
    expect(menu.hidden).toBe(true);
    toggle.click();
    expect(menu.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    expect(menu.hidden).toBe(true);
  });

  it('calls manager.resolvePermission(threadId, allow) exactly', async () => {
    const { btns, manager } = setup({ toolName: 'Edit', detail: '{}' });
    btns[0].click(); btns[1].click();
    await flush();
    expect(manager.resolvePermission.mock.calls).toEqual([['thread-1', false], ['thread-1', true]]);
  });

  it('stops propagation of every click', () => {
    const { el, btns } = setup({ toolName: 'Edit', detail: '{}' });
    const outer = vi.fn();
    const wrap = document.createElement('div');
    wrap.appendChild(el);
    wrap.addEventListener('click', outer);
    btns.forEach((b) => b.click());
    expect(outer).not.toHaveBeenCalled();
  });

  it('Always uses the thread remote scope, persists, then resolves', async () => {
    const { btns, manager, settings, order } = setup({ toolName: 'Edit', detail: '{}' }, { remote: { daemonId: 'd9' } });
    choice(btns, 'Every session').click();
    await flush();
    expect(manager.getRemoteScope).toHaveBeenCalledWith('thread-1');
    expect(settings.remoteAlwaysAllowedTools).toEqual({ d9: ['Edit'] });
    expect(order).toEqual(['save', 'resolve:true']);
  });

  it('host_exec: Allow once and Always `prefix` (no bare Always); prefix persisted via settings', async () => {
    const detail = `Run host_exec for a remote thread: ${JSON.stringify({ command: 'git status' })}`;
    const { el, btns, settings, order } = setup({ toolName: 'mcp__claude_threads__host_exec', detail });
    expect(primary(el)).toEqual(['Deny', 'Allow once', 'Always \u25BE']);
    expect(choiceLabels(el)).toEqual(['This session', '`git status`']); // no bare "Every session" for host_exec
    choice(btns, '`git status`').click();
    await flush();
    expect(settings.hostExecAlwaysAllowedPrefixes).toEqual(['git status']);
    expect(order).toEqual(['save', 'resolve:true']);
  });

  it('host_exec: remote daemon writes prefix to its own bucket; managed local daemon writes to local list', async () => {
    const detail = `Run host_exec for a remote thread: ${JSON.stringify({ command: 'npm test' })}`;
    const remoteDaemons = [{ id: 'this-mac-container', managed: 'local-container' }, { id: 'homelab' }];

    const r = setup(
      { toolName: 'mcp__claude_threads__host_exec', detail },
      { remote: { daemonId: 'homelab' }, remoteDaemons },
    );
    choice(r.btns, '`npm test`').click();
    await flush();
    expect(r.settings.remoteHostExecAlwaysAllowedPrefixes).toEqual({ homelab: ['npm test'] });
    expect(r.settings.hostExecAlwaysAllowedPrefixes).toEqual([]);

    const l = setup(
      { toolName: 'mcp__claude_threads__host_exec', detail },
      { remote: { daemonId: 'this-mac-container' }, remoteDaemons },
    );
    choice(l.btns, '`npm test`').click();
    await flush();
    expect(l.settings.hostExecAlwaysAllowedPrefixes).toEqual(['npm test']);
    expect(l.settings.remoteHostExecAlwaysAllowedPrefixes).toBeUndefined();
  });

  it('hostExecAllowAlways=false withholds the prefix offer', () => {
    const detail = `Run host_exec for a remote thread: ${JSON.stringify({ command: 'git status' })}`;
    const { el } = setup({ toolName: 'mcp__claude_threads__host_exec', detail }, { allowAlways: false });
    expect(primary(el)).toEqual(['Deny', 'Allow once']);
  });

  it('reads settings lazily at click time (a replaced settings object is the one mutated)', async () => {
    const { btns, settings, replaceSettings, saveSettings } = setup({ toolName: 'Edit', detail: '{}' });
    const next = { alwaysAllowedTools: [] as string[], hostExecAlwaysAllowedPrefixes: [] as string[] };
    replaceSettings(next);
    choice(btns, 'Every session').click();
    await flush();
    expect(next.alwaysAllowedTools).toEqual(['Edit']);
    expect(settings.alwaysAllowedTools).toEqual([]);
    expect(saveSettings).toHaveBeenCalledTimes(1);
  });

  it('re-exports summarizePermissionDetail', () => {
    expect(typeof summarizePermissionDetail).toBe('function');
    expect(summarizePermissionDetail('plain')).toBe(summarizePermissionDetail('plain'));
  });
});

// ── optional guard (the tray turns it on; the board does not) ────────────────────────────────────────────────────────

describe('appendPermissionButtons with a guard', () => {
  type Info = { toolName: string; detail: string; promptId?: number } | undefined;
  function guarded(initial: Info) {
    const state: { pending: Info; onSave?: () => Promise<void> | void } = { pending: initial };
    const order: string[] = [];
    const manager = {
      resolvePermission: vi.fn((_id: string, allow: boolean) => { order.push(`resolve:${allow}`); }),
      getRemoteScope: vi.fn(() => null),
    };
    const settings = { alwaysAllowedTools: [] as string[], hostExecAlwaysAllowedPrefixes: [] as string[] };
    const saveSettings = vi.fn(async () => { order.push('save'); await state.onSave?.(); });
    const onStale = vi.fn();
    const setBusy = vi.fn();
    const el = document.createElement('div');
    const snapshot = initial;
    appendPermissionButtons(el, 't1', snapshot, {
      manager, getSettings: () => settings, saveSettings, hostExecAllowAlways: true,
      guard: { getPending: () => state.pending, onStale, setBusy },
    });
    return Object.assign(state, { el, manager, settings, saveSettings, order, onStale, setBusy, btns: Array.from(el.querySelectorAll('button')) });
  }

  it('unchanged: a guarded click resolves once and marks the card busy first', () => {
    const g = guarded({ toolName: 'Edit', detail: '{}', promptId: 1 });
    g.btns[1].click();
    expect(g.manager.resolvePermission.mock.calls).toEqual([['t1', true]]);
    expect(g.setBusy).toHaveBeenCalledWith(true);
    expect(g.onStale).not.toHaveBeenCalled();
  });

  it('a different prompt id, a different tool or detail, or nothing pending is stale: no resolve, onStale', () => {
    for (const now of [
      { toolName: 'Edit', detail: '{}', promptId: 2 },
      { toolName: 'Write', detail: '{}', promptId: 1 },
      { toolName: 'Edit', detail: '{"x":1}', promptId: 1 },
      undefined,
    ] as Info[]) {
      const g = guarded({ toolName: 'Edit', detail: '{}', promptId: 1 });
      g.pending = now;
      g.btns[0].click(); g.btns[1].click(); choice(g.btns, 'Every session').click();
      expect(g.manager.resolvePermission).not.toHaveBeenCalled();
      expect(g.onStale).toHaveBeenCalled();
      expect(g.saveSettings).not.toHaveBeenCalled();
      expect(g.settings.alwaysAllowedTools).toEqual([]);
    }
  });

  it('Always: re-checks AFTER the save await and resolves nothing if the queue advanced', async () => {
    const g = guarded({ toolName: 'Edit', detail: '{}', promptId: 1 });
    g.onSave = () => { g.pending = { toolName: 'Bash', detail: 'rm -rf /', promptId: 2 }; };
    choice(g.btns, 'Every session').click();
    await flush();
    expect(g.manager.resolvePermission).not.toHaveBeenCalled();
    expect(g.onStale).toHaveBeenCalled();
    expect(g.settings.alwaysAllowedTools).toEqual(['Edit']);
  });

  it('Always `prefix`: same re-check after the await', async () => {
    const detail = `Run host_exec for a remote thread: ${JSON.stringify({ command: 'git status' })}`;
    const g = guarded({ toolName: 'mcp__claude_threads__host_exec', detail, promptId: 1 });
    g.onSave = () => { g.pending = { toolName: 'mcp__claude_threads__host_exec', detail, promptId: 2 }; }; // identical text, NEW prompt
    choice(g.btns, '`git status`').click();
    await flush();
    expect(g.manager.resolvePermission).not.toHaveBeenCalled();
  });

  it('fails CLOSED without prompt ids: a guard needs promptId on both sides, otherwise the click does nothing', () => {
    const g = guarded({ toolName: 'Edit', detail: '{}' }); // snapshot has no promptId
    g.btns[1].click();
    expect(g.manager.resolvePermission).not.toHaveBeenCalled();
    expect(g.onStale).toHaveBeenCalled();
    const g2 = guarded({ toolName: 'Edit', detail: '{}', promptId: 1 });
    g2.pending = { toolName: 'Edit', detail: '{}' }; // live side has none
    g2.btns[1].click();
    expect(g2.manager.resolvePermission).not.toHaveBeenCalled();
  });

  it('without a guard nothing changes (the board keeps its behaviour)', async () => {
    const { btns, manager } = setup({ toolName: 'Edit', detail: '{}' });
    btns[1].click();
    expect(manager.resolvePermission).toHaveBeenCalledWith('thread-1', true);
  });
});

describe('Always this session', () => {
  it('grants on the manager (not settings), then resolves', async () => {
    const { btns, manager, settings, saveSettings, order } = setup({ toolName: 'Edit', detail: '{}' });
    choice(btns, 'This session').click();
    await flush();
    expect(manager.allowToolForSession).toHaveBeenCalledWith('thread-1', 'Edit');
    expect(settings.alwaysAllowedTools).toEqual([]);
    expect(saveSettings).not.toHaveBeenCalled();
    expect(order).toEqual(['session', 'resolve:true']);
  });

  it('is offered for host_exec (any command), withdrawn when managed policy forbids always-allow, never for sync_resolve_conflict', () => {
    const he = { toolName: 'mcp__claude_threads__host_exec', detail: '{"command":"rm -rf x"}' };
    const hint = (el: HTMLElement) => el.querySelector('.ct-permission-choice-hint')?.textContent;
    const on = setup(he);
    expect(primary(on.el)).toEqual(['Deny', 'Allow once', 'This session']); // lone choice: plain button, no menu
    on.btns[2].click();
    expect(on.manager.allowToolForSession).toHaveBeenCalledWith('thread-1', 'mcp__claude_threads__host_exec');
    const off = setup(he, { allowAlways: false });
    expect(primary(off.el)).toEqual(['Deny', 'Allow once']);
    expect(setup({ toolName: 'mcp__claude_threads__sync_resolve_conflict', detail: '{}' }).btns.map((b) => b.textContent))
      .toEqual(['Deny', 'Allow']);
    expect(hint(setup({ toolName: 'Edit', detail: '{}' }).el)).toMatch(/this thread only/i);
  });

  it('is not offered with no pending info', () => {
    expect(setup(undefined).btns.map((b) => b.textContent)).toEqual(['Deny', 'Allow', 'Always']);
  });
});
