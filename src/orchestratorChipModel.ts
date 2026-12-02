/**
 * Pure model behind the orchestrator chip + popover (see orchestratorChip.ts):
 * state derivation, pending-item kinds, status-only list fallback and the
 * popover placement maths. No DOM, so all of it is unit-testable.
 */
import type { OrchestratorSplit } from './orchestratorThreads';

export type ChipState = 'idle' | 'working' | 'needs' | 'failed';
export type PendingKind = 'permission' | 'question' | 'plan' | 'reply' | 'decision' | 'failed';

/** What the chip needs to know about its orchestrator thread (read live from the manager). */
export interface ChipFlags {
  isRunning: boolean;
  hasActiveBackgroundTasks: boolean;
  hasPendingPermission: boolean;
  hasPendingQuestion: boolean;
  hasPendingPlan: boolean;
  /** A reply an orchestrator staged for Rick (thread.proposedReply): part of the board's Needs-you lane. */
  hasProposedReply?: boolean;
  /** Orchestrator decisions waiting on Rick (thread.pendingDecisions). */
  pendingDecisionCount?: number;
  lastError?: string;
}

/**
 * Pending items, in popover order. A failure is only an item when nothing else
 * is going on; a running thread with an old lastError is simply working.
 * Mirrors classifyThreadRow's precedence (awaiting > running > error).
 */
export function pendingKinds(flags: ChipFlags): PendingKind[] {
  const kinds: PendingKind[] = [];
  if (flags.hasPendingPermission) kinds.push('permission');
  if (flags.hasPendingQuestion) kinds.push('question');
  if (flags.hasPendingPlan) kinds.push('plan');
  // Same sources as threadNeedsInput (needsInput.ts): the board's Needs-you lane. A pending question is covered above.
  if (flags.hasProposedReply) kinds.push('reply');
  if ((flags.pendingDecisionCount ?? 0) > 0) kinds.push('decision');
  if (kinds.length === 0 && !flags.isRunning && !flags.hasActiveBackgroundTasks && flags.lastError) kinds.push('failed');
  return kinds;
}

export function deriveChipState(flags: ChipFlags): { state: ChipState; kinds: PendingKind[]; pendingCount: number } {
  const kinds = pendingKinds(flags);
  const pendingCount = kinds.length;
  if (kinds.length > 0 && kinds[0] !== 'failed') return { state: 'needs', kinds, pendingCount };
  if (flags.isRunning || flags.hasActiveBackgroundTasks) return { state: 'working', kinds, pendingCount };
  if (kinds[0] === 'failed') return { state: 'failed', kinds, pendingCount };
  return { state: 'idle', kinds, pendingCount };
}

export const CHIP_STATE_LABEL: Record<ChipState, string> = {
  idle: 'Idle',
  working: 'Working',
  needs: 'Needs input',
  failed: 'Failed',
};

export const PENDING_KIND_LABEL: Record<PendingKind, string> = {
  permission: 'Permission',
  question: 'Question',
  plan: 'Plan',
  reply: 'Proposed reply',
  decision: 'Decision',
  failed: 'Failed',
};

/** Only chips with something to act on open a popover; idle/working chips open the thread directly. */
export function chipOpensPopover(state: ChipState): boolean {
  return state === 'needs' || state === 'failed';
}

/** Count badge: only when more than one item is pending. */
export function chipBadgeCount(state: ChipState, pendingCount: number): number | undefined {
  return state === 'needs' && pendingCount > 1 ? pendingCount : undefined;
}

export function chipAriaLabel(scope: string, state: ChipState, pendingCount: number): string {
  const base = scope === 'Portfolio' ? 'Portfolio Orchestrator' : `${scope} Project Orchestrator`;
  const status = CHIP_STATE_LABEL[state].toLowerCase();
  if (chipOpensPopover(state)) {
    const items = pendingCount === 1 ? '1 pending item' : `${pendingCount} pending items`;
    return `${base}: ${status}, ${items}. Show details`;
  }
  return `${base}: ${status}. Open thread`;
}

export type ThreadGrouping = 'project' | 'status' | 'project-status';

/**
 * Orchestrators that stay in the status-only list: a project orchestrator that
 * needs input or failed must not be missable. Idle/working ones are hidden
 * (chip only), and the Portfolio orchestrator always lives in the toolbar.
 * Any grouping that has project headers keeps every orchestrator out of rows.
 */
export function orchestratorRowsToKeep<T>(
  split: OrchestratorSplit<T>,
  grouping: ThreadGrouping,
  stateOf: (thread: T) => ChipState,
): T[] {
  if (grouping !== 'status') return [];
  return [...split.byProject.values()].filter(thread => chipOpensPopover(stateOf(thread)));
}

export interface PlaceInput {
  anchor: { left: number; right: number; top: number; bottom: number };
  viewport: { width: number; height: number };
  popWidth: number;
  /** Header + all items + footer height, i.e. what the popover wants if unconstrained. */
  naturalHeight: number;
  margin?: number;
  gap?: number;
  minMaxHeight?: number;
}

export interface PlaceResult {
  left: number;
  top: number;
  maxHeight: number;
  placement: 'below' | 'above';
}

/** Right-aligns to the chip, clamps into the viewport, flips above when below is cramped. */
export function placePopover(input: PlaceInput): PlaceResult {
  const { anchor, viewport, popWidth, naturalHeight } = input;
  const margin = input.margin ?? 8;
  const gap = input.gap ?? 6;
  const minMax = input.minMaxHeight ?? 120;
  const left = Math.max(margin, Math.min(anchor.right - popWidth, viewport.width - popWidth - margin));
  const below = viewport.height - anchor.bottom - margin - gap;
  const above = anchor.top - margin - gap;
  if (naturalHeight <= below || below >= above) {
    return { left, top: anchor.bottom + gap, maxHeight: Math.max(minMax, below), placement: 'below' };
  }
  const maxHeight = Math.max(minMax, above);
  return { left, top: Math.max(margin, anchor.top - gap - Math.min(naturalHeight, above)), maxHeight, placement: 'above' };
}
