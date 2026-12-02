/**
 * orchestrator-chip-dom.test.ts
 * @vitest-environment jsdom
 */
import '../setup/obsidian-dom';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ClaudeSession', () => ({ formatToolName: (n: string) => n }));

import { renderOrchestratorChip, resetOrchestratorChipForTests, sweepOrchestratorPopover, closeOrchestratorPopoverFor, disposeOrchestratorChip, removeStrayOrchestratorPopovers, type ChipManager, type OrchestratorChipDeps } from '../../src/orchestratorChip';
import type { Thread } from '../../src/types';

interface FakeState { running?: boolean; permission?: boolean; question?: boolean; plan?: boolean; promptId?: number }

function setup(state: FakeState, thread: Partial<Thread> = {}) {
  const resolvePermission = vi.fn();
  const openThread = vi.fn();
  const sendMessage = vi.fn();
  const questionResolver = vi.fn(() => { state.question = false; });
  const manager = {
    isRunning: () => !!state.running,
    hasActiveBackgroundTasks: () => false,
    hasPendingPermission: () => !!state.permission,
    hasPendingQuestion: () => !!state.question,
    hasPendingPlan: () => !!state.plan,
    getPendingPermission: () => (state.permission ? { toolName: 'Bash', detail: 'ls', promptId: state.promptId ?? 1 } : undefined),
    resolvePermission,
    getRemoteScope: () => undefined,
    getPendingQuestionResolver: () => (state.question ? questionResolver : undefined),
    setThreadPendingQuestions: vi.fn(),
    sendMessage,
  } as unknown as ChipManager;
  const deps: OrchestratorChipDeps = {
    manager,
    getSettings: () => ({ hostExecAlwaysAllowedPrefixes: [] }) as never,
    saveSettings: async () => {},
    hostExecAllowAlways: () => false,
    openThread,
    viewId: 'agents',
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const spec = { key: 'project:p1', scope: 'Acme', thread: { id: 't1', updatedAt: Date.now(), ...thread } as Thread };
  const chip = renderOrchestratorChip(host, spec, deps);
  return { host, chip, spec, deps, resolvePermission, openThread, sendMessage, questionResolver, state };
}

beforeEach(() => {
  resetOrchestratorChipForTests();
  document.body.innerHTML = '';
});

describe('orchestrator chip', () => {
  it('idle chip is a button that opens the thread directly and has no popover wiring', () => {
    const { chip, openThread } = setup({});
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.classList.contains('ct-orch-chip-idle')).toBe(true);
    expect(chip.hasAttribute('aria-haspopup')).toBe(false);
    chip.click();
    expect(openThread).toHaveBeenCalledWith('t1');
  });

  it('working chip shows its label', () => {
    const { chip } = setup({ running: true });
    expect(chip.textContent).toContain('Working');
  });

  it('needs-input chip carries popover aria, a count badge, and toggles the popover', () => {
    const { chip } = setup({ permission: true, plan: true });
    expect(chip.getAttribute('aria-haspopup')).toBe('dialog');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.getAttribute('aria-label')).toContain('2 pending items');
    expect(chip.querySelector('.ct-orch-chip-count')?.textContent).toBe('2');
    chip.click();
    const pop = document.getElementById(chip.getAttribute('aria-controls')!)!;
    expect(pop.hidden).toBe(false);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(pop.textContent).toContain('Project Orchestrator');
    expect(pop.textContent).toContain('Acme');
    expect(pop.textContent).toContain('Permission');
    expect(pop.textContent).toContain('2 pending');
    chip.click();
    expect(pop.hidden).toBe(true);
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  it('permission item resolves through the manager; plan item only offers Open', () => {
    const { chip, resolvePermission, openThread } = setup({ permission: true, plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const items = pop.querySelectorAll('li');
    items[0].querySelector<HTMLElement>('.ct-permission-allow')!.click();
    expect(resolvePermission).toHaveBeenCalledWith('t1', true);
    const planButtons = Array.from(items[1].querySelectorAll('button')).map(b => b.textContent);
    expect(planButtons).toEqual(['Open']);
    items[1].querySelector('button')!.click();
    expect(openThread).toHaveBeenCalledWith('t1');
    expect(pop.hidden).toBe(true);
  });

  it('Escape closes and returns focus to the chip; outside click closes', () => {
    const { chip } = setup({ plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(pop.hidden).toBe(true);
    expect(document.activeElement).toBe(chip);
    chip.click();
    document.body.click();
    expect(pop.hidden).toBe(true);
  });

  it('Tab past the last button closes the popover', () => {
    const { chip } = setup({ plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const last = Array.from(pop.querySelectorAll<HTMLElement>('button')).pop()!;
    last.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(pop.hidden).toBe(true);
  });

  it('opening another chip closes the first', () => {
    const a = setup({ plan: true });
    const b = renderOrchestratorChip(a.host, { ...a.spec, key: 'project:p2', scope: 'Beta' }, a.deps);
    a.chip.click();
    b.click();
    expect(a.chip.getAttribute('aria-expanded')).toBe('false');
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('ct-orch-pop')!.textContent).toContain('Beta');
  });

  it('an open popover survives a re-render, re-binds to the new chip and shows refreshed content', () => {
    const { host, chip, spec, deps, state } = setup({ plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    expect(pop.textContent).not.toContain('Permission');
    state.permission = true;
    host.empty();
    const fresh = renderOrchestratorChip(host, spec, deps);
    expect(fresh.getAttribute('aria-expanded')).toBe('true');
    expect(pop.textContent).toContain('Permission');
    expect(pop.textContent).toContain('2 pending');
    fresh.click();
    expect(pop.hidden).toBe(true);
  });

  it('does not rebind to a chip of another view', () => {
    const { host, chip, spec, deps } = setup({ plan: true });
    chip.click();
    const other = document.createElement('div');
    document.body.appendChild(other);
    const otherChip = renderOrchestratorChip(other, spec, { ...deps, viewId: 'board' });
    expect(otherChip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(host.isConnected).toBe(true);
  });

  it('closes when a render omits the chip (sweep) and when its view closes', async () => {
    const a = setup({ plan: true });
    a.chip.click();
    a.host.empty();
    sweepOrchestratorPopover();
    await new Promise(r => setTimeout(r, 5));
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(true);
    const b = setup({ plan: true });
    b.chip.click();
    closeOrchestratorPopoverFor('board');
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(false);
    closeOrchestratorPopoverFor('agents');
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(true);
  });

  it('a double click on Allow resolves once and a settled prompt is never answered', () => {
    const { chip, resolvePermission, state } = setup({ permission: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const allow = pop.querySelector<HTMLElement>('.ct-permission-allow')!;
    allow.click();
    allow.click();
    expect(resolvePermission).toHaveBeenCalledTimes(1);
    // A different prompt is now pending: the old buttons must not answer it.
    state.promptId = 2;
    pop.querySelector<HTMLButtonElement>('.ct-permission-deny')!.disabled = false;
    pop.querySelector<HTMLElement>('.ct-permission-deny')!.click();
    expect(resolvePermission).toHaveBeenCalledTimes(1);
  });

  it('a stale prompt rebuilds the popover (promptId is part of the refresh signature)', () => {
    const { host, chip, spec, deps, state } = setup({ permission: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const before = pop.querySelector('.ct-permission-allow');
    state.promptId = 2;
    host.empty();
    renderOrchestratorChip(host, spec, deps);
    expect(pop.querySelector('.ct-permission-allow')).not.toBe(before);
  });

  const asked = { pendingQuestions: [{ question: 'Roll forward?', header: 'Q', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] } as Partial<Thread>;

  it('question quick action answers once and disables every option', () => {
    const { chip, questionResolver } = setup({ question: true }, asked);
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const [yes, no] = Array.from(pop.querySelectorAll<HTMLButtonElement>('.ct-orch-pop-items button'));
    yes.click();
    expect(questionResolver).toHaveBeenCalledWith({ 'Roll forward?': 'Yes' });
    expect(no.disabled).toBe(true);
    no.click();
    expect(questionResolver).toHaveBeenCalledTimes(1);
  });

  it('a question settled before the click is not posted as a chat message', () => {
    const { chip, questionResolver, sendMessage, state } = setup({ question: true }, asked);
    chip.click();
    const yes = document.getElementById('ct-orch-pop')!.querySelector<HTMLButtonElement>('.ct-orch-pop-items button')!;
    state.question = false;
    yes.click();
    expect(questionResolver).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('a proposed reply or decision makes the chip need input and only offers Open', () => {
    const reply = setup({}, { proposedReply: { text: 'Ship it', generatedAt: 1 } } as Partial<Thread>);
    expect(reply.chip.classList.contains('ct-orch-chip-needs')).toBe(true);
    reply.chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    expect(pop.textContent).toContain('Ship it');
    expect(Array.from(pop.querySelectorAll('li button')).map(b => b.textContent)).toEqual(['Open']);
    resetOrchestratorChipForTests();
    document.body.innerHTML = '';
    const dec = setup({}, { pendingDecisions: [{ id: 'd', question: 'Pick one', header: 'H', options: [], multiSelect: false, allowOther: false, createdAt: 1, sourceThreadId: 's' }] } as Partial<Thread>);
    expect(dec.chip.classList.contains('ct-orch-chip-needs')).toBe(true);
  });

  it('chip click does not bubble to a collapsible header', () => {
    const { host, chip } = setup({ plan: true });
    const onHeader = vi.fn();
    host.addEventListener('click', onHeader);
    chip.click();
    expect(onHeader).not.toHaveBeenCalled();
  });

  it('failed chip shows the error in the popover', () => {
    const { chip } = setup({}, { lastError: 'rate limited' });
    expect(chip.classList.contains('ct-orch-chip-failed')).toBe(true);
    chip.click();
    expect(document.getElementById('ct-orch-pop')!.textContent).toContain('rate limited');
  });

  it('names the dialog from its header and keeps a single #ct-orch-pop', () => {
    const { chip } = setup({ plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const label = document.getElementById(pop.getAttribute('aria-labelledby')!)!;
    expect(label.textContent).toBe('Acme');
    expect(document.querySelectorAll('#ct-orch-pop').length).toBe(1);
  });

  it('plugin unload removes the popover and scrim from <body>; a stray generation is swept on next open', () => {
    const { chip } = setup({ plan: true });
    chip.click();
    disposeOrchestratorChip();
    expect(document.getElementById('ct-orch-pop')).toBeNull();
    expect(document.querySelector('.ct-orch-scrim')).toBeNull();
    const stray = document.createElement('div');
    stray.id = 'ct-orch-pop';
    document.body.appendChild(stray);
    const again = setup({ plan: true });
    again.chip.click();
    expect(document.querySelectorAll('#ct-orch-pop').length).toBe(1);
  });

  it('truncates a very long failure message (Open shows the rest)', () => {
    const { chip } = setup({}, { lastError: 'x'.repeat(5000) });
    chip.click();
    const text = document.getElementById('ct-orch-pop')!.querySelector('.ct-orch-pop-text')!.textContent!;
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text.endsWith('…')).toBe(true);
  });

  it('Tab past the last button parks focus on the chip so Tab continues next to it', () => {
    const { chip } = setup({ plan: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    Array.from(pop.querySelectorAll<HTMLElement>('button')).pop()!.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(chip);
  });

  it('a mouse press activates at once and the click after a re-render is not a second toggle', () => {
    const { host, chip, spec, deps } = setup({ plan: true });
    chip.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    // jsdom's PointerEvent lacks pointerType: stamp it
    expect(document.getElementById('ct-orch-pop')).toBeNull(); // not a mouse pointer: ignored
    const down = new MouseEvent('pointerdown', { bubbles: true, button: 0 });
    Object.defineProperty(down, 'pointerType', { value: 'mouse' });
    chip.dispatchEvent(down);
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(false);
    host.empty();
    const fresh = renderOrchestratorChip(host, spec, deps);
    fresh.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); // the click that completes the press: swallowed, popover stays open
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(false);
    fresh.click(); // a later (keyboard) click toggles
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(true);
  });
});

describe('orchestrator chip — settle window after an answer', () => {
  beforeEach(() => { vi.useFakeTimers(); resetOrchestratorChipForTests(); document.body.innerHTML = ''; });
  afterEach(() => { vi.useRealTimers(); });

  for (const gap of [100, 150]) {
    it(`a second Allow ${gap}ms after the first does not approve the next queued prompt`, () => {
      const { host, chip, spec, deps, resolvePermission, state } = setup({ permission: true });
      chip.click();
      const pop = document.getElementById('ct-orch-pop')!;
      pop.querySelector<HTMLElement>('.ct-permission-allow')!.click();
      expect(resolvePermission).toHaveBeenCalledTimes(1);
      // The manager moves on to queued prompt #2 and the views re-render.
      state.promptId = 2;
      host.empty();
      renderOrchestratorChip(host, spec, deps);
      vi.advanceTimersByTime(gap);
      const allow = pop.querySelector<HTMLButtonElement>('.ct-permission-allow')!;
      expect(allow.disabled).toBe(true);
      allow.click();
      expect(resolvePermission).toHaveBeenCalledTimes(1);
      // Once the user could have read prompt #2 it is answerable again.
      vi.advanceTimersByTime(600);
      expect(pop.querySelector<HTMLButtonElement>('.ct-permission-allow')!.disabled).toBe(false);
    });
  }

  it('never moves focus onto an action button of a rebuilt prompt', () => {
    const { host, chip, spec, deps, state } = setup({ permission: true });
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    expect(pop.contains(document.activeElement)).toBe(true);
    state.promptId = 2;
    host.empty();
    renderOrchestratorChip(host, spec, deps);
    expect(document.activeElement).toBe(pop);
  });
});

describe('orchestrator chip — press, focus and stale-chip regressions', () => {
  beforeEach(() => { resetOrchestratorChipForTests(); document.body.innerHTML = ''; });
  const mouseDown = (el: Element) => { const e = new MouseEvent('pointerdown', { bubbles: true, button: 0 }); Object.defineProperty(e, 'pointerType', { value: 'mouse' }); el.dispatchEvent(e); };

  it('R1: a keyboard click right after a mouse press is NOT swallowed', () => {
    const { chip } = setup({ plan: true });
    mouseDown(chip); // opens
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(false);
    chip.click(); // detail 0: Enter/Space, not the press's own click
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(true);
  });

  it('R2: after a mouse open focus is inside the dialog, and the completing click keeps it there', () => {
    const { chip } = setup({ plan: true });
    mouseDown(chip);
    const pop = document.getElementById('ct-orch-pop')!;
    expect(pop.contains(document.activeElement)).toBe(true);
    (document.activeElement as HTMLElement).blur();
    chip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(pop.contains(document.activeElement)).toBe(true);
  });

  it('R3: answering with the keyboard moves focus to the dialog instead of dropping it, and Tab/Shift+Tab still work', () => {
    const { chip, state } = setup({ question: true }, { pendingQuestions: [{ question: 'Roll?', header: 'Q', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] } as Partial<Thread>);
    chip.click();
    const pop = document.getElementById('ct-orch-pop')!;
    const yes = pop.querySelector<HTMLButtonElement>('.ct-orch-pop-items button')!;
    yes.focus();
    state.question = true;
    yes.click();
    expect(yes.disabled).toBe(true);
    expect(document.activeElement).toBe(pop);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(chip);
    pop.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(pop.contains(document.activeElement) && document.activeElement !== pop).toBe(true);
  });

  it('R4: a press on a stale idle chip opens the popover once the orchestrator needs input (state read at press time)', () => {
    const { chip, state, openThread } = setup({});
    state.plan = true; // the coalesced re-render has not replaced the chip yet
    mouseDown(chip);
    expect(openThread).not.toHaveBeenCalled();
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(false);
  });

  it('D10: strays from a previous generation are removed on load and on unload', () => {
    for (let i = 0; i < 2; i++) { const d = document.createElement('div'); d.id = 'ct-orch-pop'; document.body.appendChild(d); }
    const scrim = document.createElement('div'); scrim.className = 'ct-orch-scrim'; document.body.appendChild(scrim);
    removeStrayOrchestratorPopovers();
    expect(document.querySelectorAll('#ct-orch-pop, .ct-orch-scrim').length).toBe(0);
    const d = document.createElement('div'); d.className = 'ct-orch-scrim'; document.body.appendChild(d);
    disposeOrchestratorChip();
    expect(document.querySelectorAll('.ct-orch-scrim').length).toBe(0);
  });
});
