/**
 * Local daemon: the guided setup dialog. A short list of plain stages with one active headline; the raw container
 * output is kept out of sight behind "Show details". All side effects come from injected deps (see `setupFlow.ts`).
 */

import { App, Modal } from 'obsidian';
import type { LocalDaemonProgress } from './controller';
import type { LocalDaemonStatus } from './assess';
import {
  appendDetailLine,
  buildStageRows,
  friendlyProgress,
  isLocalDaemonReady,
  runGuidedSetup,
  stageOfLabel,
  type GuidedSetupDeps,
  type SetupStageId,
} from './setupFlow';

export interface LocalDaemonSetupModalDeps extends GuidedSetupDeps {
  openUrl(url: string): void;
  /** Called once when the daemon is Running (e.g. make it the default "Run on" target). Returns a sentence to show, if any. */
  onReady?(): Promise<string | undefined>;
  /** Administrator reason the daemon may not be set up (managed policy), or undefined. */
  managedBlock?(): string | undefined;
}

type Phase = 'intro' | 'running' | 'failed' | 'done';

export class LocalDaemonSetupModal extends Modal {
  private phase: Phase = 'intro';
  private current: SetupStageId | null = null;
  private headline = '';
  private details: string[] = [];
  private error = '';
  private failedStage: SetupStageId | null = null;
  private readyNote = '';
  private signInUrl = '';
  private signInStatus = '';
  private codeResolver: ((code: string | null) => void) | null = null;
  private abort: AbortController | null = null;
  private status: LocalDaemonStatus | undefined;

  constructor(app: App, private readonly deps: LocalDaemonSetupModalDeps) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('ct-daemon-setup-modal');
    void this.deps.snapshot({ quick: true }).then((snap) => {
      this.status = snap.assessment.status;
      if (isLocalDaemonReady(this.status) && this.phase === 'intro') this.phase = 'done';
      this.render();
    }, () => this.render());
    this.render();
  }

  onClose(): void {
    // Closing mid-setup leaves it running (it is idempotent); only a pending code prompt is released.
    this.codeResolver?.(null);
    this.codeResolver = null;
    this.contentEl.empty();
  }

  private render(): void {
    const el = this.contentEl;
    el.empty();
    el.createEl('h2', { text: this.phase === 'done' ? 'Your local daemon is ready' : 'Set up your local daemon' });
    if (this.phase === 'intro') {
      el.createEl('p', {
        cls: 'ct-daemon-setup-lede',
        text: 'The local daemon runs your agents in a sandboxed VM on this Mac. Work keeps going when you close the app, '
          + 'and it is the best place to run threads. It takes a few minutes the first time.',
      });
    }
    this.renderStages(el);
    if (this.phase === 'running') this.renderRunning(el);
    if (this.phase === 'failed') {
      el.createDiv({ cls: 'ct-daemon-setup-error', text: this.error, attr: { role: 'alert' } });
    }
    if (this.phase === 'done') {
      el.createEl('p', { cls: 'ct-daemon-setup-lede', text: this.readyNote || 'Agents you start now run here.' });
    }
    this.renderDetails(el);
    this.renderButtons(el);
  }

  private renderStages(el: HTMLElement): void {
    const rows = this.phase === 'done'
      ? buildStageRows('running')
      : buildStageRows(this.status, { current: this.current });
    const list = el.createEl('ol', { cls: 'ct-daemon-setup-stages' });
    for (const row of rows) {
      const hasFailed = this.phase === 'failed' && this.failedStage === row.id;
      const state = hasFailed ? 'error' : row.state;
      const li = list.createEl('li', { cls: `ct-daemon-setup-stage ct-daemon-setup-stage-${state}` });
      const mark = state === 'done' ? '✓' : state === 'error' ? '!' : state === 'active' ? '…' : '○';
      li.createSpan({ cls: 'ct-daemon-setup-mark', text: mark, attr: { 'aria-hidden': 'true' } });
      const body = li.createDiv('ct-daemon-setup-stage-body');
      body.createDiv({ cls: 'ct-daemon-setup-stage-title', text: row.title });
      if (state === 'active') body.createDiv({ cls: 'ct-daemon-setup-stage-blurb', text: row.blurb });
    }
  }

  private renderRunning(el: HTMLElement): void {
    if (this.headline) el.createDiv({ cls: 'ct-daemon-setup-headline', text: this.headline, attr: { role: 'status' } });
    if (this.current === 'sign-in' || this.signInUrl || this.codeResolver) {
      const box = el.createDiv('ct-daemon-setup-signin');
      if (this.signInStatus) box.createDiv({ text: this.signInStatus });
      if (this.signInUrl) {
        const link = box.createEl('a', { text: 'Browser didn’t open? Open the sign-in page', href: this.signInUrl });
        link.setAttr('target', '_blank');
        link.setAttr('rel', 'noopener');
      }
      if (this.codeResolver) {
        const row = box.createDiv('ct-daemon-setup-code');
        row.createDiv({ text: 'Paste the login code shown in your browser:' });
        const input = row.createEl('input', { type: 'text', placeholder: 'Login code' });
        const submit = row.createEl('button', { cls: 'mod-cta', text: 'Continue' });
        const finish = () => {
          const resolve = this.codeResolver;
          this.codeResolver = null;
          resolve?.(input.value.trim() || null);
          this.render();
        };
        submit.addEventListener('click', finish);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(); });
        window.setTimeout(() => input.focus(), 0);
      }
    }
  }

  private renderDetails(el: HTMLElement): void {
    if (this.details.length === 0) return;
    const wrap = el.createEl('details', { cls: 'ct-daemon-setup-details' });
    wrap.createEl('summary', { text: 'Show details' });
    const pre = wrap.createEl('pre', { text: this.details.join('\n') });
    pre.scrollTop = pre.scrollHeight;
  }

  private renderButtons(el: HTMLElement): void {
    const row = el.createDiv('ct-daemon-setup-actions');
    const block = this.deps.managedBlock?.();
    if (block) row.createDiv({ cls: 'ct-daemon-setup-managed', text: `Managed by your administrator: ${block}` });
    const close = (text: string, cta = false) => {
      const b = row.createEl('button', { text, ...(cta ? { cls: 'mod-cta' } : {}) });
      b.addEventListener('click', () => this.close());
      return b;
    };
    if (this.phase === 'intro' || this.phase === 'failed') {
      const go = row.createEl('button', { cls: 'mod-cta', text: this.phase === 'failed' ? 'Retry' : 'Set up now' });
      if (block) { go.disabled = true; go.title = block; }
      go.addEventListener('click', () => { void this.start(); });
      close(this.phase === 'failed' ? 'Close' : 'Not now');
    } else if (this.phase === 'running') {
      const cancel = row.createEl('button', { text: 'Cancel' });
      cancel.addEventListener('click', () => { this.abort?.abort(); });
      close('Keep working in the background');
    } else {
      close('Done', true);
    }
  }

  private onProgress = (p: LocalDaemonProgress): void => {
    const stage = stageOfLabel(p.label);
    if (stage) this.current = stage;
    if (p.label) this.headline = friendlyProgress(p);
    this.details = appendDetailLine(this.details, p.line);
    // Do not rebuild the dialog under a half-typed login code.
    if (!this.codeResolver) this.render();
  };

  private async start(): Promise<void> {
    this.phase = 'running';
    this.error = '';
    this.failedStage = null;
    this.current = 'runtime';
    this.headline = 'Getting started…';
    this.signInUrl = '';
    this.signInStatus = '';
    this.abort = new AbortController();
    this.render();
    const result = await runGuidedSetup(this.deps, {
      onProgress: this.onProgress,
      signal: this.abort.signal,
      signIn: {
        onProgress: (text) => { this.signInStatus = text; this.details = appendDetailLine(this.details, text); if (!this.codeResolver) this.render(); },
        onUrl: (url) => {
          this.signInUrl = url;
          this.current = 'sign-in';
          try { this.deps.openUrl(url); } catch { /* the link in the dialog is the fallback */ }
          this.render();
        },
        onCodePrompt: () => new Promise<string | null>((resolve) => { this.codeResolver = resolve; this.render(); }),
      },
    });
    this.abort = null;
    this.codeResolver = null;
    if (result.ok) {
      this.phase = 'done';
      this.status = 'running';
      try { this.readyNote = (await this.deps.onReady?.()) ?? ''; } catch { /* the daemon is ready regardless */ }
    } else {
      this.phase = 'failed';
      this.failedStage = result.stage;
      this.error = result.error;
      this.details = appendDetailLine(this.details, result.error);
    }
    this.render();
  }
}
