/**
 * QA helpers for PR #971 (orchestrator chip + popover). Drives the REAL ThreadManager inside the kanban harness through the
 * same private maps and event names the real manager uses (promptPermission / onAskUserQuestion), so both mounted views
 * (`?both=1`: Agents list next to the board) re-render through their real event pipelines.
 */
import { expect, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';

export const HARNESS = 'file://' + path.resolve('test/harness/kanban.html');
/** Review PNGs / findings are only written when QA_OUT is set (CI leaves it unset). */
export const OUT = process.env.QA_OUT ?? '';
export const HIP = 'k-orch-hiptrip';
export const THREADS = 'k-orch-threads';
export const PORTFOLIO = 'k-orchestrator';

export type Theme = 'dark' | 'light';

/** Installs window.__q (state drivers). Serialised into the page; no closures over test scope. */
export const INSTALL_Q = () => {
  const w = window as any;
  const m = w.__manager;
  const resolutions: any[] = []; w.__resolutions = resolutions;
  const answers: any[] = []; w.__answers = answers;
  const ev = (id: string, e: any) => m.emit(id, e);
  m.permissionHandler = (id: string, tool: string, detail: string) => new Promise<boolean>((res) => {
    m.registerPermissionResolver(id, (allow: boolean) => { resolutions.push({ id, tool, detail, allow }); res(allow); });
  });
  let seq = 0;
  w.__q = {
    resolutions, answers,
    /** n queued permission prompts (real queue: only the first is pending). */
    perm(id: string, n = 1, tool = 'Bash') {
      for (let i = 0; i < n; i++) void m.enqueuePermissionPrompt(id, tool, JSON.stringify({ command: `npm run deploy -- --env=prod-${++seq}` }));
    },
    permRaw(id: string, tool: string, detail: string) { void m.enqueuePermissionPrompt(id, tool, detail); },
    /** Live question: same sequence as ThreadManager.onAskUserQuestion. */
    ask(id: string, questions?: any[]) {
      const thread = m.getThread(id);
      const qs = questions ?? [{ id: 'q1', question: 'Roll the release to all regions?', header: 'Q', multiSelect: false, options: [{ label: 'Yes', description: 'Go' }, { label: 'No', description: 'Hold' }] }];
      thread.pendingQuestions = qs;
      ev(id, { type: 'pending_question_changed', questions: qs });
      ev(id, { type: 'question_ready', questions: qs });
      return new Promise<void>((resolve) => {
        m.registerQuestionResolver(id, (a: any) => {
          answers.push({ id, a });
          delete thread.pendingQuestions; m.pendingQuestionResolvers.delete(id);
          ev(id, { type: 'pending_question_changed', questions: undefined });
          resolve();
        });
      });
    },
    /** Restored question: thread.pendingQuestions set, NO live resolver (post-reload). */
    restoredQuestion(id: string, questions?: any[]) {
      const thread = m.getThread(id);
      thread.pendingQuestions = questions ?? [{ id: 'q1', question: 'Restored: ship it?', header: 'Q', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
      ev(id, { type: 'pending_question_changed', questions: thread.pendingQuestions });
    },
    plan(id: string, on = true) { const t = m.getThread(id); if (on) t.pendingPlan = 'Approve the rollout plan'; else delete t.pendingPlan; ev(id, { type: on ? 'plan_ready' : 'pending_plan_changed', planText: t.pendingPlan }); },
    error(id: string, msg?: string) { const t = m.getThread(id); t.lastError = msg; if (msg) ev(id, { type: 'error', message: msg }); else ev(id, { type: 'done' }); },
    reply(id: string, on = true) { const t = m.getThread(id); t.proposedReply = on ? { text: 'Looks good. Ship the nudge behind the flag.', generatedAt: 1, sourceThreadId: 'x' } : undefined; ev(id, { type: 'proposed_reply_changed' }); },
    decisions(id: string, n = 1) { const t = m.getThread(id); t.pendingDecisions = n ? Array.from({ length: n }, (_, i) => ({ id: `d${i}`, header: 'D', question: `Sort lanes by recency or alphabetically? (${i + 1})`, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], multiSelect: false, allowOther: true, createdAt: 1, sourceThreadId: 'x' })) : undefined; ev(id, { type: 'pending_decisions_changed' }); },
    run(id: string, on: boolean) {
      if (on) { m.sessions.set(id, { turnInFlight: true }); ev(id, { type: 'streaming_start' }); }
      else { m.sessions.delete(id); ev(id, { type: 'done' }); ev(id, { type: 'run_state_settled' }); }
    },
    /** Back to idle: everything cleared, events emitted. */
    clear(id: string) {
      const t = m.getThread(id); if (!t) return;
      m.sessions.delete(id); m.pendingPermissions.delete(id); m.permissionResolvers.delete(id); m.permissionQueue?.delete(id);
      m.pendingQuestionResolvers.delete(id);
      delete t.pendingQuestions; delete t.pendingPlan; delete t.lastError; delete t.proposedReply; delete t.pendingDecisions;
      ev(id, { type: 'permission_resolved' }); ev(id, { type: 'pending_question_changed' }); ev(id, { type: 'pending_plan_changed' }); ev(id, { type: 'run_state_settled' });
    },
  };
};

export interface St { running?: boolean; perm?: number; question?: boolean; plan?: boolean; error?: string; reply?: boolean; decisions?: number }
export async function setState(page: Page, id: string, st: St) {
  await page.evaluate(([i, s]) => {
    const q = (window as any).__q; q.clear(i);
    if (s.perm) q.perm(i, s.perm);
    if (s.question) void q.ask(i);
    if (s.plan) q.plan(i, true);
    if (s.reply) q.reply(i, true);
    if (s.decisions) q.decisions(i, s.decisions);
    if (s.error) q.error(i, s.error);
    if (s.running) q.run(i, true);
  }, [id, st] as const);
  await page.waitForTimeout(60); // views coalesce renders with setTimeout(0)
}

export async function openPage(page: Page, opts: { width?: number; height?: number; query?: string; board?: 'project' | 'status' | 'folder' | 'gallery' | null; listMode?: string; theme?: Theme } = {}) {
  const { width = 1400, height = 800, query = 'both=1&orchprojects=1&orch=idle', board = 'project', listMode, theme = 'dark' } = opts;
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date('2026-01-15T10:00:00Z'));
  await page.goto(`${HARNESS}?${query}`);
  await page.waitForFunction(() => !!(window as any).__manager);
  await page.evaluate(INSTALL_Q);
  if (board) await page.evaluate((b) => (window as any).__setGroupBy(b), board);
  if (listMode) await page.evaluate((b) => { (window as any).__setAgentsGroupBy ? 0 : 0; const l = (window as any).__list; if (l) { l.plugin.settings.agentsGroupBy = b; l.render(); } }, listMode);
  if (theme === 'light') await setLight(page);
  await page.waitForTimeout(150);
}

export async function setLight(page: Page) {
  await page.evaluate(() => {
    document.body.classList.remove('theme-dark'); document.body.classList.add('theme-light');
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries({
      '--background-primary': '#ffffff', '--background-primary-alt': '#f6f6f7', '--background-secondary': '#f3f4f6', '--background-secondary-alt': '#eceef1',
      '--background-modifier-border': '#d4d7dd', '--background-modifier-hover': 'rgba(0,0,0,0.05)',
      '--text-normal': '#222226', '--text-muted': '#5c5c64', '--text-faint': '#85858e',
      '--color-red': '#c0392b', '--color-orange': '#b45309', '--color-yellow': '#a16207', '--color-green': '#15803d',
    })) root.setProperty(k, v);
    document.body.style.background = '#e5e5e5';
  });
}

export async function shot(page: Page, theme: Theme, name: string, selector?: string) {
  if (!OUT) return '';
  const dir = path.join(OUT, theme); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name.endsWith('.png') ? name : `${name}.png`);
  if (selector) await page.locator(selector).first().screenshot({ path: file }); else await page.screenshot({ path: file });
  return file;
}

export const listChip = (page: Page, key: string) => page.locator(`.ct-agents-project-headrow .ct-orch-chip[data-orch-key="${key}"]`);
export const boardChip = (page: Page, key: string) => page.locator(`.ct-kanban-col-header .ct-orch-chip[data-orch-key="${key}"]`);
export const portfolioChips = (page: Page) => page.locator('.ct-orch-chip[data-orch-key="portfolio"]');

export async function noPageOverflow(page: Page) {
  const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bsw: document.body.scrollWidth, bcw: document.body.clientWidth }));
  expect(m.sw, `document scrollWidth ${m.sw} > clientWidth ${m.cw}`).toBeLessThanOrEqual(m.cw);
  return m;
}

export const FLIP_FINDINGS: string[] = [];
export function finding(msg: string) { if (!OUT) return; fs.mkdirSync(OUT, { recursive: true }); fs.appendFileSync(path.join(OUT, 'findings.log'), msg + '\n'); }
