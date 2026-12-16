/**
 * Local daemon: the guided first-run setup. Pure logic only (no DOM, no Obsidian), so the stages, the orchestration
 * and the "make it the default" rule are unit-tested directly. The dialog in `setupModal.ts` and the Geode checklist
 * step in `main.ts` are thin shells over this.
 */

import type { RemoteDaemonConfig } from '../types';
import { normalizeRunOnPriority } from '../remote/runOn';
import type { LocalDaemonProgress, LocalDaemonSnapshot, SignInHandlers } from './controller';
import type { LocalDaemonStatus } from './assess';
import { LOCAL_DAEMON_ID } from './spec';

/** Id of the Geode Getting Started checklist step (namespaced by the plugin's real, historical id). */
export const LOCAL_DAEMON_ONBOARDING_STEP_ID = 'claude-threads:set-up-local-daemon';
export const LOCAL_DAEMON_SETUP_COMMAND_ID = 'set-up-local-daemon';
export const LOCAL_DAEMON_SETUP_COMMAND_NAME = 'Set up the local daemon';

export type SetupStageId = 'runtime' | 'daemon' | 'sign-in' | 'ready';

export interface SetupStage {
  id: SetupStageId;
  title: string;
  /** Shown under the active stage while it runs. */
  blurb: string;
}

export const SETUP_STAGES: readonly SetupStage[] = [
  { id: 'runtime', title: 'Prepare the container runtime', blurb: 'Installing and starting the small VM runtime that keeps your agents isolated. This is a one-time download.' },
  { id: 'daemon', title: 'Start your local daemon', blurb: 'Building the agent environment and starting it. The first run takes a few minutes.' },
  { id: 'sign-in', title: 'Sign in to Claude', blurb: 'Your browser opens so you can approve access once. The daemon then reuses it.' },
  { id: 'ready', title: 'Ready', blurb: 'Agents you start now keep running when you close the app.' },
];

/**
 * Which stage each controller progress label belongs to. The labels are the controller's own `ACTION_LABEL` strings;
 * a unit test asserts every one of them is covered, so a new plan action cannot silently show no progress.
 */
const STAGE_BY_LABEL: Record<string, SetupStageId> = {
  'Installing the container runtime': 'runtime',
  'Starting the container runtime': 'runtime',
  'Downloading the daemon image': 'daemon',
  'Adding the agent CLIs to the image': 'daemon',
  'Creating storage': 'daemon',
  'Preparing storage': 'daemon',
  'Replacing the container': 'daemon',
  'Starting the daemon': 'daemon',
  'Restarting the daemon': 'daemon',
  'Creating an access token': 'daemon',
  'Adding it to Remote daemons': 'daemon',
  'Applying the Claude sign-in': 'sign-in',
};

export function stageOfLabel(label: string | undefined): SetupStageId | null {
  return label ? STAGE_BY_LABEL[label] ?? null : null;
}

export const KNOWN_PROGRESS_LABELS: readonly string[] = Object.keys(STAGE_BY_LABEL);

export type StageState = 'pending' | 'active' | 'done' | 'error';

export interface StageRow extends SetupStage {
  state: StageState;
}

const UP_STATUSES: ReadonlySet<LocalDaemonStatus> = new Set<LocalDaemonStatus>(['running', 'needs-sign-in', 'degraded']);

/** The daemon exists, runs and (when Claude is on) is signed in. */
export function isLocalDaemonReady(status: LocalDaemonStatus | undefined): boolean {
  return status === 'running';
}

/** False on Intel Macs, old macOS, no on-disk vault, or when another container owns the name. Nothing to offer then. */
export function canOfferLocalDaemon(status: LocalDaemonStatus | undefined): boolean {
  return status !== undefined && status !== 'unsupported' && status !== 'conflict';
}

/**
 * The stage list for the dialog.
 * `current` is the stage the running operation reported (from its progress label), `failed` marks it as the error.
 */
export function buildStageRows(
  status: LocalDaemonStatus | undefined,
  opts: { current?: SetupStageId | null; failed?: boolean } = {},
): StageRow[] {
  const order = SETUP_STAGES.map((s) => s.id);
  const up = status !== undefined && UP_STATUSES.has(status);
  // Where setup has got to, from what is observable, so reopening the dialog mid-way shows the true position.
  let reached: number;
  if (status === 'running') reached = order.indexOf('ready') + 1;
  else if (status === 'needs-sign-in') reached = order.indexOf('sign-in');
  else if (up) reached = order.indexOf('sign-in');
  else reached = 0;
  const currentIdx = opts.current ? order.indexOf(opts.current) : -1;
  return SETUP_STAGES.map((s, i): StageRow => {
    let state: StageState;
    if (i < reached) state = 'done';
    else if (currentIdx >= 0 && i === currentIdx) state = opts.failed ? 'error' : 'active';
    else if (currentIdx < 0 && i === reached && opts.failed) state = 'error';
    else state = 'pending';
    return { ...s, state };
  });
}

/** One human line for the headline of the dialog and the Settings block while something runs. */
export function friendlyProgress(p: Pick<LocalDaemonProgress, 'label' | 'percent'>): string {
  return p.percent !== undefined ? `${p.label} (${p.percent}%)` : p.label;
}

/** Last N raw output lines, for the collapsed "Show details" view. Blank lines and duplicates in a row are dropped. */
export function appendDetailLine(lines: readonly string[], line: string | undefined, max = 200): string[] {
  const text = line?.trim();
  if (!text || lines[lines.length - 1] === text) return [...lines];
  const next = [...lines, text];
  return next.length > max ? next.slice(next.length - max) : next;
}

// ── Orchestration ────────────────────────────────────────────────────────────

export interface GuidedSetupDeps {
  setUp(opts: { signal?: AbortSignal; onProgress?: (p: LocalDaemonProgress) => void }): Promise<unknown>;
  signIn(handlers: SignInHandlers, opts: { signal?: AbortSignal; onProgress?: (p: LocalDaemonProgress) => void }): Promise<{ ok: true } | { ok: false; error: string }>;
  snapshot(opts?: { quick?: boolean }): Promise<Pick<LocalDaemonSnapshot, 'assessment'>>;
}

export type GuidedSetupResult = { ok: true } | { ok: false; error: string; stage: SetupStageId };

/**
 * Set up, then sign in if Claude still needs it, then confirm the daemon reports Running.
 * Never throws: every failure comes back with the stage it happened in so the dialog can point at it and offer Retry.
 * Idempotent (the controller's own operations are), so Retry after any failure is safe.
 */
export async function runGuidedSetup(
  deps: GuidedSetupDeps,
  hooks: { onProgress?: (p: LocalDaemonProgress) => void; signIn: SignInHandlers; signal?: AbortSignal },
): Promise<GuidedSetupResult> {
  const opts = { ...(hooks.signal ? { signal: hooks.signal } : {}), ...(hooks.onProgress ? { onProgress: hooks.onProgress } : {}) };
  let stage: SetupStageId = 'runtime';
  const wrap = (): ((p: LocalDaemonProgress) => void) => (p) => {
    stage = stageOfLabel(p.label) ?? stage;
    hooks.onProgress?.(p);
  };
  try {
    await deps.setUp({ ...opts, onProgress: wrap() });
    stage = 'sign-in';
    let status = (await deps.snapshot()).assessment.status;
    if (status === 'needs-sign-in') {
      const result = await deps.signIn(hooks.signIn, { ...opts, onProgress: wrap() });
      if (!result.ok) return { ok: false, error: result.error, stage: 'sign-in' };
      status = (await deps.snapshot()).assessment.status;
    }
    if (!isLocalDaemonReady(status)) {
      return { ok: false, error: `The daemon is not running yet (status: ${status}). Retry, or check Settings → Remote → Local daemon.`, stage: 'daemon' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), stage };
  }
}

// ── Default environment ──────────────────────────────────────────────────────

/**
 * "Run on" priority once the daemon is ready. Only a user who never chose (`undefined`) is changed: the daemon goes
 * first, everything else keeps its default order behind it. An explicit list, even one that omits the daemon, is the
 * user's decision and is returned untouched (`null` = no change).
 */
export function priorityWithLocalDaemonFirst(
  priority: readonly string[] | undefined,
  daemons: readonly RemoteDaemonConfig[],
  isMobile: boolean,
): string[] | null {
  if (priority !== undefined) return null;
  if (!daemons.some((d) => d.id === LOCAL_DAEMON_ID)) return null;
  const { active } = normalizeRunOnPriority(undefined, daemons, isMobile);
  return [LOCAL_DAEMON_ID, ...active.filter((id) => id !== LOCAL_DAEMON_ID)];
}
