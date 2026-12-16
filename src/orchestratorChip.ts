/**
 * Orchestrator chip + popover, shared by the Agents list (project headers and
 * toolbar) and the Agent Board (column headers and toolbar).
 *
 * The chip is a real <button>. Idle/working chips open the orchestrator thread
 * directly; needs-input/failed chips toggle a single shared popover listing the
 * pending items. Both views rebuild their DOM on every state event, so the
 * popover lives on <body> and re-binds to whichever chip carries the same key
 * after a render instead of closing.
 */
import { setIcon } from 'obsidian';
import type { ThreadManager } from './ThreadManager';
import type { Thread } from './types';
import { appendPermissionButtons, type PermissionButtonDeps } from './permissionCard';
import { summarizePermissionDetail, isFullyShownDetail } from './permissionDetail';
import { formatToolName } from './toolNameUtils';
import { answerPendingQuestions } from './questionActions';
import { questionAnswerDeps } from './managerActionDeps';
import { relativeTime } from './dashboardUtils';
import {
  CHIP_STATE_LABEL, PENDING_KIND_LABEL, chipAriaLabel, chipBadgeCount, chipOpensPopover, deriveChipState, placePopover,
  type ChipFlags, type ChipState, type PendingKind,
} from './orchestratorChipModel';

export type ChipManager = Pick<ThreadManager,
  'isRunning' | 'hasActiveBackgroundTasks' | 'hasPendingPermission' | 'hasPendingQuestion' | 'hasPendingPlan'
  | 'getPendingPermission' | 'resolvePermission' | 'getRemoteScope' | 'getPendingQuestionResolver' | 'allowToolForSession'
  | 'setThreadPendingQuestions' | 'sendMessage'>;

export interface OrchestratorChipDeps {
  manager: ChipManager;
  getSettings: PermissionButtonDeps['getSettings'];
  saveSettings(): Promise<void>;
  hostExecAllowAlways(): boolean;
  openThread(threadId: string): void;
  /** Which view renders the chip ('agents' | 'board'): a popover only follows re-renders of the view that opened it. */
  viewId: string;
}

export interface OrchestratorChipSpec {
  /** Stable across renders ('portfolio' or `project:<id>`); lets an open popover survive a re-render. */
  key: string;
  /** Project name, or 'Portfolio'. */
  scope: string;
  /** Fixed label text (Portfolio); otherwise the state label is shown. */
  fixedLabel?: string;
  thread: Thread;
}

export function liveChipFlags(manager: ChipManager, thread: Pick<Thread, 'id' | 'lastError' | 'proposedReply' | 'pendingDecisions'>): ChipFlags {
  return {
    isRunning: manager.isRunning(thread.id),
    hasActiveBackgroundTasks: manager.hasActiveBackgroundTasks(thread.id),
    hasPendingPermission: manager.hasPendingPermission(thread.id),
    hasPendingQuestion: manager.hasPendingQuestion(thread.id),
    hasPendingPlan: manager.hasPendingPlan(thread.id),
    hasProposedReply: !!thread.proposedReply,
    pendingDecisionCount: thread.pendingDecisions?.length ?? 0,
    lastError: thread.lastError,
  };
}

export function liveChipState(manager: ChipManager, thread: Pick<Thread, 'id' | 'lastError' | 'proposedReply' | 'pendingDecisions'>): ChipState {
  return deriveChipState(liveChipFlags(manager, thread)).state;
}

const POP_ID = 'ct-orch-pop';
const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

interface Active {
  key: string;
  chip: HTMLElement;
  spec: OrchestratorChipSpec;
  deps: OrchestratorChipDeps;
  signature: string;
}

const afterFrame = (doc: Document, fn: () => void): void => {
  const view = doc.defaultView;
  if (view?.requestAnimationFrame) view.requestAnimationFrame(() => fn()); else setTimeout(fn, 0);
};
let sweepScheduled = false;

/**
 * Views call this at the end of every render: an open popover whose chip did not come back (column filtered out,
 * view closed, orchestrator archived) is closed rather than stranded.
 */
export function sweepOrchestratorPopover(): void {
  if (sweepScheduled || !active) return;
  sweepScheduled = true;
  setTimeout(() => {
    sweepScheduled = false;
    if (active && !active.chip.isConnected) closePopover(false);
  }, 0);
}

/** A view is closing: take its popover (if it owns the open one) down with it. */
export function closeOrchestratorPopoverFor(viewId: string): void {
  if (active && active.deps.viewId === viewId) closePopover(false);
}

let pop: HTMLElement | null = null;
let scrim: HTMLElement | null = null;
let active: Active | null = null;
let teardownListeners: (() => void) | null = null;
let suppressClickUntil = 0;
/** True for the click that finishes a mouse press which already activated a chip. Keyboard (detail 0) and touch clicks never match. */
const completesMousePress = (e: Event): boolean =>
  Date.now() < suppressClickUntil && ((e as PointerEvent).pointerType === 'mouse' || (e as MouseEvent).detail > 0);
const focusPopoverIfOpen = (): void => {
  if (!active || !pop || pop.hidden || pop.contains(pop.ownerDocument.activeElement)) return;
  (pop.querySelector<HTMLElement>('button:not(:disabled)') ?? pop).focus({ preventScroll: true });
};
/** Disables buttons without dropping keyboard focus to <body>: focus moves to the dialog first if it sits on one of them. */
function disableButtons(buttons: Iterable<HTMLButtonElement>, disabled = true): void {
  const list = Array.from(buttons);
  if (disabled && pop && list.some(b => b === pop?.ownerDocument.activeElement)) pop.focus({ preventScroll: true });
  for (const b of list) b.disabled = disabled;
}
/** Action buttons of a prompt that just replaced another stay inert until this time (a double click must not reach the next prompt). */
let actionsLockedUntil = 0;
const ACTION_SETTLE_MS = 500;

const isMobile = (doc: Document): boolean => !!doc.defaultView?.matchMedia?.('(max-width: 480px)').matches;

export function renderOrchestratorChip(parent: HTMLElement, spec: OrchestratorChipSpec, deps: OrchestratorChipDeps): HTMLButtonElement {
  const { state, pendingCount } = deriveChipState(liveChipFlags(deps.manager, spec.thread));
  const opens = chipOpensPopover(state);
  const badge = chipBadgeCount(state, pendingCount);
  const text = spec.fixedLabel ?? CHIP_STATE_LABEL[state];
  const aria = chipAriaLabel(spec.scope, state, pendingCount);

  const chip = parent.createEl('button', {
    cls: `ct-orch-chip ct-orch-chip-${state}`,
    attr: { type: 'button', 'aria-label': aria, title: aria },
  });
  chip.dataset.orchKey = spec.key;
  const icon = chip.createSpan('ct-orch-chip-icon');
  setIcon(icon, 'bot');
  chip.createSpan('ct-orch-chip-dot');
  chip.createSpan({ cls: 'ct-orch-chip-label', text });
  if (badge !== undefined) {
    const count = chip.createSpan({ cls: 'ct-orch-chip-count', attr: { title: `${badge} pending` } });
    const bell = count.createSpan('ct-orch-chip-count-icon');
    setIcon(bell, 'bell');
    count.createSpan({ text: String(badge) });
  }

  const activate = (): void => {
    // Resolved against the live state at press time: a coalesced re-render may not have replaced this (stale) chip yet.
    const nowOpens = chipOpensPopover(deriveChipState(liveChipFlags(deps.manager, spec.thread)).state);
    if (!nowOpens) { deps.openThread(spec.thread.id); return; }
    if (active?.chip === chip || (active && active.key === spec.key && active.deps.viewId === deps.viewId)) closePopover(true);
    else openPopover(chip, spec, deps);
  };
  if (opens) {
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.setAttribute('aria-controls', POP_ID);
  }
  // Both views rebuild every chip on each state event, so a render between mousedown and mouseup would swallow the click.
  // A mouse press therefore activates immediately; only the click that COMPLETES that press (a mouse click) is then dropped.
  chip.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    suppressClickUntil = Date.now() + 600;
    activate();
  });
  // Keep the focus the popover just took: the browser's own mousedown focus (or blur to <body>) would otherwise land after it.
  chip.addEventListener('mousedown', e => { if (opens && e.button === 0) e.preventDefault(); });
  chip.addEventListener('click', e => {
    e.stopPropagation();
    if (completesMousePress(e)) { suppressClickUntil = 0; focusPopoverIfOpen(); return; }
    activate();
  });

  if (active && active.key === spec.key && active.deps.viewId === deps.viewId) rebindActive(chip, spec, deps, opens);
  sweepOrchestratorPopover();
  return chip;
}

/** The open popover's chip was rebuilt by a render: follow it, refresh content, or close if nothing is pending. */
function rebindActive(chip: HTMLElement, spec: OrchestratorChipSpec, deps: OrchestratorChipDeps, opens: boolean): void {
  if (!active) return;
  if (!opens) { closePopover(false); return; }
  active.chip = chip;
  active.spec = spec;
  active.deps = deps;
  chip.setAttribute('aria-expanded', 'true');
  refreshContent();
  // The view is still mid-render: measure once its layout has settled.
  afterFrame(chip.ownerDocument, () => { if (active?.chip === chip && chip.isConnected) placeActive(); });
}

function ensurePop(doc: Document): HTMLElement {
  if (pop && pop.ownerDocument === doc && pop.isConnected) return pop;
  pop?.remove();
  scrim?.remove();
  // A reloaded plugin may have left the previous generation's nodes behind: duplicate ids would make aria-controls ambiguous.
  doc.querySelectorAll(`#${POP_ID}, .ct-orch-scrim`).forEach(el => el.remove());
  pop = doc.body.createDiv({ cls: 'ct-orch-pop', attr: { id: POP_ID, role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': `${POP_ID}-title`, tabindex: '-1' } });
  pop.hidden = true;
  scrim = doc.body.createDiv('ct-orch-scrim');
  scrim.hidden = true;
  return pop;
}

function openPopover(chip: HTMLElement, spec: OrchestratorChipSpec, deps: OrchestratorChipDeps): void {
  closePopover(false);
  actionsLockedUntil = 0;
  const doc = chip.ownerDocument;
  const el = ensurePop(doc);
  active = { key: spec.key, chip, spec, deps, signature: '' };
  chip.setAttribute('aria-expanded', 'true');
  el.hidden = false;
  if (isMobile(doc) && scrim) scrim.hidden = false;
  refreshContent();
  placeActive();
  installListeners(doc);
  el.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
}

export function closePopover(restoreFocus: boolean): void {
  if (!active) return;
  const { chip } = active;
  active = null;
  if (pop) pop.hidden = true;
  if (scrim) scrim.hidden = true;
  chip.setAttribute('aria-expanded', 'false');
  teardownListeners?.();
  teardownListeners = null;
  if (restoreFocus && chip.isConnected) chip.focus();
}

interface ItemView {
  kind: PendingKind;
  text: string;
  /** Identity of the prompt behind the item (e.g. permission promptId): a change rebuilds the popover. */
  key?: string;
  /** Renders quick actions; falls back to a plain Open button when it adds none. */
  actions(container: HTMLElement): number;
}

function buildItems(spec: OrchestratorChipSpec, deps: OrchestratorChipDeps, kinds: PendingKind[]): ItemView[] {
  const { manager } = deps;
  const thread = spec.thread;
  return kinds.map((kind): ItemView => {
    switch (kind) {
      case 'permission': {
        const info = manager.getPendingPermission(thread.id);
        const detail = info?.detail ? ` ${summarizePermissionDetail(info.detail)}` : '';
        return {
          kind,
          key: info ? `${info.promptId ?? ''}|${info.toolName}|${info.detail}` : '',
          text: info?.toolName ? `${formatToolName(info.toolName)}${detail}` : 'Permission required',
          actions: container => {
            appendPermissionButtons(container, thread.id, info, {
              manager, getSettings: deps.getSettings, saveSettings: deps.saveSettings, hostExecAllowAlways: deps.hostExecAllowAlways(),
              // Prompts queue per thread: without the guard a double click (or a click on a card whose prompt was already settled) would answer the NEXT prompt.
              guard: {
                getPending: () => manager.getPendingPermission(thread.id),
                onStale: () => { if (active) active.signature = ''; refreshContent(); },
                setBusy: busy => disableButtons(Array.from(container.querySelectorAll('button')), busy),
              },
            });
            // What cannot be seen in full is not approved blind: Deny stays, approving happens in the thread (same rule as the dock tray).
            if (info?.detail && !isFullyShownDetail(info.detail)) container.querySelectorAll('.ct-permission-allow, .ct-permission-always').forEach(b => b.remove());
            if (info?.detail && !isFullyShownDetail(info.detail)) {
              const review = container.createEl('button', { text: 'Review in thread', cls: 'ct-orch-pop-btn ct-orch-pop-handoff', attr: { type: 'button' } });
              review.addEventListener('click', e => { e.stopPropagation(); openActiveThread(); });
            }
            return container.childElementCount;
          },
        };
      }
      case 'question': {
        const questions = thread.pendingQuestions ?? [];
        const q = questions[0];
        // Only the unambiguous shape is answerable from here; anything richer (multi-select, secrets, several questions) needs the thread.
        const quick = questions.length === 1 && !q.multiSelect && !q.isSecret && q.options.length > 0 && q.options.length <= 4;
        return {
          kind,
          text: q?.question ?? 'Waiting for your answer',
          actions: container => {
            if (!quick) return 0;
            const buttons: HTMLButtonElement[] = [];
            for (const option of q.options) {
              const btn = container.createEl('button', { text: option.label, cls: 'ct-orch-pop-btn', attr: { type: 'button', title: option.description } });
              buttons.push(btn);
              btn.addEventListener('click', e => {
                e.stopPropagation();
                // One answer only: every option goes busy at once, and a question that was settled meanwhile must not fall into
                // questionActions' "restored" path, which would post the answer as a chat message.
                disableButtons(buttons);
                if (!manager.hasPendingQuestion(thread.id)) { if (active) active.signature = ''; refreshContent(); return; }
                try {
                  answerPendingQuestions(questionAnswerDeps(manager as ThreadManager, () => deps.saveSettings()), thread.id, questions, { [q.id ?? q.question]: option.label });
                } catch (err) {
                  disableButtons(buttons, false);
                  console.error('[claude-threads] failed to answer orchestrator question:', err);
                }
              });
            }
            return q.options.length;
          },
        };
      }
      case 'plan':
        // Approving a plan unseen is not a decision to offer from a popover; review happens in the thread.
        return { kind, text: 'Plan ready for review', actions: () => 0 };
      case 'reply':
        return { kind, text: (thread.proposedReply?.text ?? 'A reply is staged for you').slice(0, 160), actions: () => 0 };
      case 'decision': {
        const decisions = thread.pendingDecisions ?? [];
        return { kind, text: decisions.length > 1 ? `${decisions.length} decisions waiting: ${decisions[0].question}` : (decisions[0]?.question ?? 'A decision is waiting'), actions: () => 0 };
      }
      default:
        return { kind, text: truncate(thread.lastError ?? 'The last run failed', 200), actions: () => 0 };
    }
  });
}

/** Rebuilds the popover body when the pending items changed; keeps the list's scroll position and focus otherwise. */
function refreshContent(): void {
  if (!active || !pop) return;
  const { spec, deps } = active;
  const derived = deriveChipState(liveChipFlags(deps.manager, spec.thread));
  if (!chipOpensPopover(derived.state)) { closePopover(false); return; }
  const items = buildItems(spec, deps, derived.kinds);
  const signature = JSON.stringify([spec.key, spec.thread.id, items.map(i => [i.kind, i.text, i.key ?? ''])]);
  if (signature === active.signature) return;
  const hadFocus = pop.contains(pop.ownerDocument.activeElement);
  const scrollTop = pop.querySelector('.ct-orch-pop-items')?.scrollTop ?? 0;
  active.signature = signature;
  pop.empty();
  pop.dataset.state = derived.state;

  const header = pop.createEl('header', 'ct-orch-pop-header');
  header.createEl('small', { text: spec.scope === 'Portfolio' ? 'Portfolio Orchestrator' : 'Project Orchestrator' });
  header.createEl('strong', { attr: { id: `${POP_ID}-title` }, text: spec.scope === 'Portfolio' ? 'Needs your attention' : spec.scope });

  const list = pop.createEl('ul', 'ct-orch-pop-items');
  const age = relativeTime(spec.thread.updatedAt);
  for (const item of items) {
    const li = list.createEl('li', 'ct-orch-pop-item');
    const kindRow = li.createDiv({ cls: `ct-orch-pop-kind ct-orch-pop-kind-${item.kind}` });
    kindRow.createSpan({ text: PENDING_KIND_LABEL[item.kind] });
    kindRow.createEl('i', { text: age });
    li.createDiv({ cls: 'ct-orch-pop-text', text: item.text });
    const acts = li.createDiv('ct-orch-pop-actions');
    if (item.actions(acts) === 0) {
      const open = acts.createEl('button', { text: 'Open', cls: 'ct-orch-pop-btn ct-orch-pop-open', attr: { type: 'button' } });
      open.addEventListener('click', e => { e.stopPropagation(); openActiveThread(); });
    }
  }

  const footer = pop.createEl('footer', 'ct-orch-pop-footer');
  const openThread = footer.createEl('button', { text: 'Open thread', cls: 'ct-orch-pop-btn ct-orch-pop-primary', attr: { type: 'button' } });
  openThread.addEventListener('click', e => { e.stopPropagation(); openActiveThread(); });
  footer.createSpan({ cls: 'ct-orch-pop-pending', text: `${items.length} pending` });

  const newList = pop.querySelector('.ct-orch-pop-items');
  if (newList) newList.scrollTop = scrollTop;
  // A rebuilt popover may hold a prompt the user has not seen: keep focus on the dialog, never on one of its action buttons.
  if (hadFocus) pop.focus({ preventScroll: true });
  applyActionLock();
}

/** Disables the quick-action buttons (not Open) until the settle window after the last answer has passed. */
function applyActionLock(): void {
  if (!pop) return;
  const remaining = actionsLockedUntil - Date.now();
  if (remaining <= 0) return;
  const locked = Array.from(pop.querySelectorAll<HTMLButtonElement>('.ct-orch-pop-actions button')).filter(b => !b.classList.contains('ct-orch-pop-open') && !b.classList.contains('ct-orch-pop-handoff'));
  disableButtons(locked);
  setTimeout(() => { disableButtons(locked.filter(b => b.isConnected), false); }, remaining + 20);
}

function openActiveThread(): void {
  if (!active) return;
  const { deps, spec } = active;
  closePopover(false);
  deps.openThread(spec.thread.id);
}

function placeActive(): void {
  if (!active || !pop) return;
  const doc = pop.ownerDocument;
  if (isMobile(doc)) { pop.style.left = ''; pop.style.top = ''; pop.style.maxHeight = ''; return; }
  const view = doc.defaultView;
  if (!view) return;
  const a = active.chip.getBoundingClientRect();
  const header = pop.querySelector<HTMLElement>('.ct-orch-pop-header');
  const items = pop.querySelector<HTMLElement>('.ct-orch-pop-items');
  const footer = pop.querySelector<HTMLElement>('.ct-orch-pop-footer');
  const natural = (header?.offsetHeight ?? 0) + (items?.scrollHeight ?? 0) + (footer?.offsetHeight ?? 0) + 2;
  const r = placePopover({
    anchor: { left: a.left, right: a.right, top: a.top, bottom: a.bottom },
    viewport: { width: view.innerWidth, height: view.innerHeight },
    popWidth: pop.offsetWidth,
    naturalHeight: natural,
  });
  // Only geometry is written: the item list's scrollTop is untouched, so repositioning never resets scrolling.
  pop.style.maxHeight = `${r.maxHeight}px`;
  pop.style.left = `${r.left}px`;
  pop.style.top = `${r.top}px`;
}

function installListeners(doc: Document): void {
  teardownListeners?.();
  const view = doc.defaultView;
  const onClick = (e: Event) => {
    if (!active || !pop) return;
    // The click that completes a mouse press which already toggled the popover may land on whatever replaced the chip: not an outside click.
    if (completesMousePress(e)) return;
    const target = e.target as Node;
    if (pop.contains(target) || active.chip.contains(target)) return;
    closePopover(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (!active || !pop) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePopover(true); return; }
    if (e.key !== 'Tab') return;
    const order = [active.chip, ...Array.from(pop.querySelectorAll<HTMLElement>('button:not(:disabled)'))];
    // Focus parked on the dialog itself (after an answer disabled the button that held it): Tab enters the list, Shift+Tab goes back to the chip.
    if (doc.activeElement === pop) { e.preventDefault(); (e.shiftKey ? order[0] : (order[1] ?? order[0])).focus(); return; }
    const index = order.indexOf(doc.activeElement as HTMLElement);
    if (index === -1) return;
    const next = e.shiftKey ? index - 1 : index + 1;
    // Leaving the popover: park focus on the chip and let the browser's Tab continue from there (next to the chip, not the document start).
    if (next < 0 || next >= order.length) { const chip = active.chip; closePopover(false); chip.focus(); return; }
    e.preventDefault();
    order[next].focus();
  };
  // Scrolling inside the popover's own list must not trigger a reposition.
  const onScroll = (e: Event) => { if (active && pop && !pop.contains(e.target as Node)) placeActive(); };
  const onResize = () => {
    // Crossing the 480px breakpoint swaps popover and bottom sheet: the scrim follows.
    if (scrim && active) scrim.hidden = !isMobile(doc);
    placeActive();
  };
  const onScrimClick = () => closePopover(false);
  // Any answer starts the settle window: the next prompt's buttons are inert until the user could actually have read it.
  const onActionClick = (e: Event) => {
    const btn = (e.target as HTMLElement | null)?.closest?.('.ct-orch-pop-actions button');
    if (btn && !btn.classList.contains('ct-orch-pop-open') && !btn.classList.contains('ct-orch-pop-handoff')) actionsLockedUntil = Date.now() + ACTION_SETTLE_MS;
  };
  pop?.addEventListener('click', onActionClick, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('scroll', onScroll, true);
  view?.addEventListener('resize', onResize);
  scrim?.addEventListener('click', onScrimClick);
  teardownListeners = () => {
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('scroll', onScroll, true);
    view?.removeEventListener('resize', onResize);
    scrim?.removeEventListener('click', onScrimClick);
    pop?.removeEventListener('click', onActionClick, true);
  };
}

/** Plugin unload: close the popover and remove its nodes from <body> (a reload would otherwise leave duplicates). */
export function disposeOrchestratorChip(): void {
  actionsLockedUntil = 0;
  suppressClickUntil = 0;
  closePopover(false);
  pop?.remove(); scrim?.remove();
  pop = null; scrim = null;
  removeStrayOrchestratorPopovers();
}

/** Removes any popover/scrim nodes left in <body> by another generation of this module (plugin reload). */
export function removeStrayOrchestratorPopovers(doc: Document = document): void {
  doc.querySelectorAll(`#${POP_ID}, .ct-orch-scrim`).forEach(el => el.remove());
}

export const resetOrchestratorChipForTests = disposeOrchestratorChip;
