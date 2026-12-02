import { describe, it, expect } from 'vitest';
import {
  chipAriaLabel, chipBadgeCount, chipOpensPopover, deriveChipState, orchestratorRowsToKeep, pendingKinds, placePopover,
  type ChipFlags, type ChipState,
} from '../../src/orchestratorChipModel';
import { splitOrchestrators, type OrchestratorContext } from '../../src/orchestratorThreads';

const base: ChipFlags = { isRunning: false, hasActiveBackgroundTasks: false, hasPendingPermission: false, hasPendingQuestion: false, hasPendingPlan: false };

describe('deriveChipState', () => {
  it('is idle with nothing going on', () => {
    expect(deriveChipState(base)).toMatchObject({ state: 'idle', pendingCount: 0 });
  });
  it('is working while running or while a background task runs', () => {
    expect(deriveChipState({ ...base, isRunning: true }).state).toBe('working');
    expect(deriveChipState({ ...base, hasActiveBackgroundTasks: true }).state).toBe('working');
  });
  it('needs input beats working and counts every pending item', () => {
    const r = deriveChipState({ ...base, isRunning: true, hasPendingPermission: true, hasPendingQuestion: true, hasPendingPlan: true });
    expect(r).toMatchObject({ state: 'needs', pendingCount: 3, kinds: ['permission', 'question', 'plan'] });
  });
  it('a proposed reply, pending decisions or a restored question each need input (the board Needs-you sources)', () => {
    expect(deriveChipState({ ...base, hasProposedReply: true })).toMatchObject({ state: 'needs', kinds: ['reply'] });
    expect(deriveChipState({ ...base, pendingDecisionCount: 2 })).toMatchObject({ state: 'needs', kinds: ['decision'] });
    expect(deriveChipState({ ...base, hasPendingQuestion: true })).toMatchObject({ state: 'needs', kinds: ['question'] });
    expect(deriveChipState({ ...base, isRunning: true, hasProposedReply: true, lastError: 'x' }).state).toBe('needs');
    expect(deriveChipState({ ...base, hasProposedReply: true, pendingDecisionCount: 1, hasPendingPlan: true }).pendingCount).toBe(3);
  });
  it('is failed only when idle with a lastError', () => {
    expect(deriveChipState({ ...base, lastError: 'boom' })).toMatchObject({ state: 'failed', kinds: ['failed'] });
    expect(deriveChipState({ ...base, isRunning: true, lastError: 'old' }).state).toBe('working');
    expect(pendingKinds({ ...base, hasPendingPlan: true, lastError: 'boom' })).toEqual(['plan']);
  });
});

describe('chip presentation rules', () => {
  it('only needs/failed open a popover', () => {
    const open = (['idle', 'working', 'needs', 'failed'] as ChipState[]).filter(chipOpensPopover);
    expect(open).toEqual(['needs', 'failed']);
  });
  it('shows a count badge only for more than one pending item', () => {
    expect(chipBadgeCount('needs', 1)).toBeUndefined();
    expect(chipBadgeCount('needs', 2)).toBe(2);
    expect(chipBadgeCount('failed', 1)).toBeUndefined();
  });
  it('writes a descriptive aria label', () => {
    expect(chipAriaLabel('Acme', 'needs', 2)).toBe('Acme Project Orchestrator: needs input, 2 pending items. Show details');
    expect(chipAriaLabel('Portfolio', 'idle', 0)).toBe('Portfolio Orchestrator: idle. Open thread');
  });
});

describe('splitOrchestrators and list fallback', () => {
  const ctx: OrchestratorContext = { portfolioThreadId: 'port', projects: [{ id: 'p1', name: 'One', orchestratorThreadId: 'o1' }, { id: 'p2', name: 'Two' }] };
  const threads = [{ id: 'a' }, { id: 'o1' }, { id: 'port' }, { id: 'b' }];

  it('removes orchestrators from the ordinary list', () => {
    const split = splitOrchestrators(threads, ctx);
    expect(split.rest.map(t => t.id)).toEqual(['a', 'b']);
    expect(split.portfolio?.id).toBe('port');
    expect(split.byProject.get('p1')?.id).toBe('o1');
    expect(split.byProject.has('p2')).toBe(false);
  });

  it('keeps no orchestrator rows when the grouping has project headers', () => {
    const split = splitOrchestrators(threads, ctx);
    expect(orchestratorRowsToKeep(split, 'project', () => 'needs')).toEqual([]);
    expect(orchestratorRowsToKeep(split, 'project-status', () => 'failed')).toEqual([]);
  });

  it('status-only keeps a needs-input or failed project orchestrator, hides idle/working, never the portfolio', () => {
    const split = splitOrchestrators(threads, ctx);
    const states: Record<string, ChipState> = { o1: 'needs', port: 'needs' };
    expect(orchestratorRowsToKeep(split, 'status', t => states[t.id]).map(t => t.id)).toEqual(['o1']);
    // Orchestrators with staged replies / decisions stay in the list too: they derive `needs`.
    const input = splitOrchestrators([{ id: 'o1', r: true }], ctx);
    expect(orchestratorRowsToKeep(input, 'status', t => deriveChipState({ ...base, hasProposedReply: t.r }).state).map(t => t.id)).toEqual(['o1']);
    for (const s of ['idle', 'working'] as ChipState[]) expect(orchestratorRowsToKeep(split, 'status', () => s)).toEqual([]);
    expect(orchestratorRowsToKeep(split, 'status', () => 'failed').map(t => t.id)).toEqual(['o1']);
  });
});

describe('placePopover', () => {
  const viewport = { width: 1000, height: 800 };
  it('right-aligns under the chip when there is room', () => {
    const r = placePopover({ anchor: { left: 500, right: 560, top: 100, bottom: 120 }, viewport, popWidth: 300, naturalHeight: 200 });
    expect(r).toMatchObject({ placement: 'below', left: 260, top: 126 });
  });
  it('clamps horizontally into the viewport', () => {
    expect(placePopover({ anchor: { left: 0, right: 40, top: 10, bottom: 30 }, viewport, popWidth: 300, naturalHeight: 100 }).left).toBe(8);
    expect(placePopover({ anchor: { left: 980, right: 1000, top: 10, bottom: 30 }, viewport, popWidth: 300, naturalHeight: 100 }).left).toBe(692);
  });
  it('flips above when below is cramped and above is roomier', () => {
    const r = placePopover({ anchor: { left: 500, right: 560, top: 700, bottom: 720 }, viewport, popWidth: 300, naturalHeight: 300 });
    expect(r.placement).toBe('above');
    expect(r.top).toBe(700 - 6 - 300);
    expect(r.maxHeight).toBe(700 - 8 - 6);
  });
  it('stays below and scrolls internally when neither side fits but below is larger', () => {
    const r = placePopover({ anchor: { left: 500, right: 560, top: 100, bottom: 120 }, viewport, popWidth: 300, naturalHeight: 2000 });
    expect(r.placement).toBe('below');
    expect(r.maxHeight).toBe(800 - 120 - 8 - 6);
  });
  it('never returns a max height under the floor', () => {
    expect(placePopover({ anchor: { left: 0, right: 10, top: 395, bottom: 405 }, viewport: { width: 1000, height: 420 }, popWidth: 300, naturalHeight: 500 }).maxHeight).toBeGreaterThanOrEqual(120);
  });
});
