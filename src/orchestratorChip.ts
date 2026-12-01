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
import { summarizePermissionDetail } from './permissionDetail';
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
  | 'getPendingPermission' | 'resolvePermission' | 'getRemoteScope' | 'getPendingQuestionResolver'
  | 'setThreadPendingQuestions' | 'sendMessage'>;

export interface OrchestratorChipDeps {
  manager: ChipManager;
  getSettings: PermissionButtonDeps['getSettings'];
  saveSettings(): Promise<void>;
  hostExecAllowAlways(): boolean;
  openThread(threadId: string): void;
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

export function liveChipFlags(manager: ChipManager, thread: Pick<Thread, 'id' | 'lastError'>): ChipFlags {
  return {
    isRunning: manager.isRunning(thread.id),
    hasActiveBackgroundTasks: manager.hasActiveBackgroundTasks(thread.id),
    hasPendingPermission: manager.hasPendingPermission(thread.id),
    hasPendingQuestion: manager.hasPendingQuestion(thread.id),
    hasPendingPlan: manager.hasPendingPlan(thread.id),
    lastError: thread.lastError,
  };
}

export function liveChipState(manager: ChipManager, thread: Pick<Thread, 'id' | 'lastError'>): ChipState {
  return deriveChipState(liveChipFlags(manager, thread)).state;
}

const POP_ID = 'ct-orch-pop';

interface Active {
  key: string;
  chip: HTMLElement;
  spec: OrchestratorChipSpec;
  deps: OrchestratorChipDeps;
  signature: string;
}

let pop: HTMLElement | null = null;
let scrim: HTMLElement | null = null;
let active: Active | null = null;
let teardownListeners: (() => void) | null = null;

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
  if (badge !== undefined) chip.createSpan({ cls: 'ct-orch-chip-count', text: String(badge) });

  // The chip often sits inside a click/Enter/Space toggle (project header); never let it collapse the group.
  chip.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); });
  if (opens) {
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.setAttribute('aria-controls', POP_ID);
    chip.addEventListener('click', e => {
      e.stopPropagation();
      if (active?.chip === chip) closePopover(true);
      else openPopover(chip, spec, deps);
    });
  } else {
    chip.addEventListener('click', e => { e.stopPropagation(); deps.openThread(spec.thread.id); });
  }

  if (active && active.key === spec.key) rebindActive(chip, spec, deps, opens);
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
  placeActive();
  // After the render settles, a chip that did not come back (filtered out, view closed) must not strand the popover.
  setTimeout(() => { if (active && !active.chip.isConnected) closePopover(false); }, 0);
}

function ensurePop(doc: Document): HTMLElement {
  if (pop && pop.ownerDocument === doc && pop.isConnected) return pop;
  pop?.remove();
  scrim?.remove();
  pop = doc.body.createDiv({ cls: 'ct-orch-pop', attr: { id: POP_ID, role: 'dialog', 'aria-modal': 'false' } });
  pop.hidden = true;
  scrim = doc.body.createDiv('ct-orch-scrim');
  scrim.hidden = true;
  return pop;
}

function openPopover(chip: HTMLElement, spec: OrchestratorChipSpec, deps: OrchestratorChipDeps): void {
  closePopover(false);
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
          text: info?.toolName ? `${formatToolName(info.toolName)}${detail}` : 'Permission required',
          actions: container => {
            appendPermissionButtons(container, thread.id, info, {
              manager, getSettings: deps.getSettings, saveSettings: deps.saveSettings, hostExecAllowAlways: deps.hostExecAllowAlways(),
            });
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
            for (const option of q.options) {
              const btn = container.createEl('button', { text: option.label, cls: 'ct-orch-pop-btn', attr: { type: 'button', title: option.description } });
              btn.addEventListener('click', e => {
                e.stopPropagation();
                btn.disabled = true;
                try {
                  answerPendingQuestions(questionAnswerDeps(manager as ThreadManager, () => deps.saveSettings()), thread.id, questions, { [q.id ?? q.question]: option.label });
                } catch (err) {
                  btn.disabled = false;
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
      default:
        return { kind, text: thread.lastError ?? 'The last run failed', actions: () => 0 };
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
  const signature = JSON.stringify([spec.key, spec.thread.id, items.map(i => [i.kind, i.text])]);
  if (signature === active.signature) return;
  const hadFocus = pop.contains(pop.ownerDocument.activeElement);
  const scrollTop = pop.querySelector('.ct-orch-pop-items')?.scrollTop ?? 0;
  active.signature = signature;
  pop.empty();
  pop.dataset.state = derived.state;

  const header = pop.createEl('header', 'ct-orch-pop-header');
  header.createEl('small', { text: spec.scope === 'Portfolio' ? 'Portfolio Orchestrator' : 'Project Orchestrator' });
  header.createEl('strong', { text: spec.scope === 'Portfolio' ? 'Needs your attention' : spec.scope });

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
      const open = acts.createEl('button', { text: 'Open', cls: 'ct-orch-pop-btn', attr: { type: 'button' } });
      open.addEventListener('click', e => { e.stopPropagation(); openActiveThread(); });
    }
  }

  const footer = pop.createEl('footer', 'ct-orch-pop-footer');
  const openThread = footer.createEl('button', { text: 'Open thread', cls: 'ct-orch-pop-btn ct-orch-pop-primary', attr: { type: 'button' } });
  openThread.addEventListener('click', e => { e.stopPropagation(); openActiveThread(); });
  footer.createSpan({ cls: 'ct-orch-pop-pending', text: `${items.length} pending` });

  const newList = pop.querySelector('.ct-orch-pop-items');
  if (newList) newList.scrollTop = scrollTop;
  if (hadFocus) pop.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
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
    const target = e.target as Node;
    if (pop.contains(target) || active.chip.contains(target)) return;
    closePopover(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (!active || !pop) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePopover(true); return; }
    if (e.key !== 'Tab') return;
    const order = [active.chip, ...Array.from(pop.querySelectorAll<HTMLElement>('button'))];
    const index = order.indexOf(doc.activeElement as HTMLElement);
    if (index === -1) return;
    const next = e.shiftKey ? index - 1 : index + 1;
    if (next < 0 || next >= order.length) { closePopover(false); return; }
    e.preventDefault();
    order[next].focus();
  };
  // Scrolling inside the popover's own list must not trigger a reposition.
  const onScroll = (e: Event) => { if (active && pop && !pop.contains(e.target as Node)) placeActive(); };
  const onResize = () => placeActive();
  const onScrimClick = () => closePopover(false);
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
  };
}

/** Test hook: drop module state between tests. */
export function resetOrchestratorChipForTests(): void {
  closePopover(false);
  pop?.remove(); scrim?.remove();
  pop = null; scrim = null;
}
