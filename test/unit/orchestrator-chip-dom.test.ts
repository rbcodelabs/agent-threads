/**
 * orchestrator-chip-dom.test.ts
 * @vitest-environment jsdom
 */
import '../setup/obsidian-dom';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('../../src/ClaudeSession', () => ({ formatToolName: (n: string) => n }));

import { renderOrchestratorChip, resetOrchestratorChipForTests, type ChipManager, type OrchestratorChipDeps } from '../../src/orchestratorChip';
import type { Thread } from '../../src/types';

interface FakeState { running?: boolean; permission?: boolean; question?: boolean; plan?: boolean }

function setup(state: FakeState, thread: Partial<Thread> = {}) {
  const resolvePermission = vi.fn();
  const openThread = vi.fn();
  const manager = {
    isRunning: () => !!state.running,
    hasActiveBackgroundTasks: () => false,
    hasPendingPermission: () => !!state.permission,
    hasPendingQuestion: () => !!state.question,
    hasPendingPlan: () => !!state.plan,
    getPendingPermission: () => (state.permission ? { toolName: 'Bash', detail: 'ls', promptId: 1 } : undefined),
    resolvePermission,
    getRemoteScope: () => undefined,
    getPendingQuestionResolver: () => undefined,
    setThreadPendingQuestions: vi.fn(),
    sendMessage: vi.fn(),
  } as unknown as ChipManager;
  const deps: OrchestratorChipDeps = {
    manager,
    getSettings: () => ({ hostExecAlwaysAllowedPrefixes: [] }) as never,
    saveSettings: async () => {},
    hostExecAllowAlways: () => false,
    openThread,
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const spec = { key: 'project:p1', scope: 'Acme', thread: { id: 't1', updatedAt: Date.now(), ...thread } as Thread };
  const chip = renderOrchestratorChip(host, spec, deps);
  return { host, chip, spec, deps, resolvePermission, openThread };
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

  it('an open popover survives a re-render and re-binds to the new chip', () => {
    const { host, chip, spec, deps } = setup({ plan: true });
    chip.click();
    host.empty();
    const fresh = renderOrchestratorChip(host, spec, deps);
    expect(fresh.getAttribute('aria-expanded')).toBe('true');
    fresh.click();
    expect(document.getElementById('ct-orch-pop')!.hidden).toBe(true);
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
});
