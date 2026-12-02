import { test, expect } from '@playwright/test';
import { openPage, setState, shot, listChip, boardChip, portfolioChips, noPageOverflow, HIP, THREADS, PORTFOLIO, type St, type Theme } from './qa-helpers';

/** QA #971 item 2: state matrix screenshots (dark + light). Evidence only plus overflow / viewport invariants. */
const STATES: Array<[string, St]> = [
  ['idle', {}],
  ['working', { running: true }],
  ['needs-1', { question: true }],
  ['needs-3', { perm: 1, question: true, plan: true }],
  ['failed', { error: 'Claude process exited unexpectedly (code 1)' }],
];
const POPS: Array<[string, St]> = [
  ['permission', { perm: 1 }],
  ['question', { question: true }],
  ['plan', { plan: true }],
  ['reply', { reply: true }],
  ['decision', { decisions: 2 }],
  ['failed', { error: 'Claude process exited unexpectedly (code 1)' }],
  ['all-5-scroll', { perm: 1, question: true, plan: true, reply: true, decisions: 3 }],
];

for (const theme of ['dark', 'light'] as Theme[]) {
  test.describe(`matrix ${theme}`, () => {
    test(`list + board header chips in every state`, async ({ page }) => {
      await openPage(page, { theme, width: 1400, height: 800 });
      for (const [name, st] of STATES) {
        await setState(page, HIP, st);
        await setState(page, THREADS, st);
        await shot(page, theme, `list-header-chip-${name}`, '.ct-agents-project:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"]) .ct-agents-project-header');
        await shot(page, theme, `board-col-header-chip-${name}`, '.ct-kanban-col-header:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])');
        await shot(page, theme, `both-views-${name}`);
        await expect(listChip(page, 'project:proj-hiptrip')).toHaveClass(new RegExp(`ct-orch-chip-${name.startsWith('needs') ? 'needs' : name}`));
        await expect(boardChip(page, 'project:proj-hiptrip')).toHaveClass(new RegExp(`ct-orch-chip-${name.startsWith('needs') ? 'needs' : name}`));
      }
    });

    test(`popover per kind in list and board`, async ({ page }) => {
      await openPage(page, { theme, width: 1400, height: 800 });
      for (const [name, st] of POPS) {
        await setState(page, HIP, st);
        for (const [where, chip] of [['list', listChip(page, 'project:proj-hiptrip')], ['board', boardChip(page, 'project:proj-hiptrip')]] as const) {
          await chip.click();
          await expect(page.locator('.ct-orch-pop')).toBeVisible();
          await shot(page, theme, `popover-${where}-${name}`);
          await page.keyboard.press('Escape');
          await expect(page.locator('.ct-orch-pop')).toBeHidden();
        }
      }
    });

    test(`5 items scroll inside a short viewport`, async ({ page }) => {
      await openPage(page, { theme, width: 1100, height: 420 });
      await setState(page, HIP, { perm: 1, question: true, plan: true, reply: true, decisions: 3 });
      await boardChip(page, 'project:proj-hiptrip').click();
      const pop = page.locator('.ct-orch-pop');
      const m = await pop.evaluate((p) => { const l = p.querySelector('.ct-orch-pop-items') as HTMLElement; return { sh: l.scrollHeight, ch: l.clientHeight, ph: p.getBoundingClientRect().height }; });
      expect(m.sh).toBeGreaterThan(m.ch);
      await pop.locator('.ct-orch-pop-items').evaluate((l) => { l.scrollTop = l.scrollHeight; });
      await shot(page, theme, 'popover-5-items-scrolled-short-viewport');
      // footer + header must stay visible while the list scrolls
      await expect(pop.locator('footer .ct-orch-pop-primary')).toBeInViewport();
    });

    test(`list: collapsed / orchestrator-only / no-orchestrator / Unassigned / status-only / all grouping modes`, async ({ page }) => {
      await openPage(page, { theme, width: 1400, height: 800 });
      await setState(page, HIP, { perm: 1, question: true });
      await setState(page, THREADS, { running: true });
      await page.locator('.ct-agents-project-header:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])').click({ position: { x: 6, y: 8 } });
      await shot(page, theme, 'list-project-collapsed-with-chip');
      await page.evaluate(() => (window as any).__orphanProject?.('proj-threads')); // orchestrator-only project (also re-renders the board view)
      await page.evaluate(() => (window as any).__list.render());
      await shot(page, theme, 'list-orchestrator-only-project');
      // Unassigned + project without orchestrator are visible in the fixture: acme-api (no orch), Unassigned
      await expect(page.locator('.ct-agents-project-header', { hasText: 'Unassigned' })).toBeVisible();
      await expect(page.locator('.ct-agents-project-header:has-text("acme-api") .ct-orch-chip')).toHaveCount(0);
      await expect(page.locator('.ct-agents-project-header:has-text("Unassigned") .ct-orch-chip')).toHaveCount(0);
      for (const mode of ['project-status', 'project', 'status']) {
        await page.evaluate((b) => { const l = (window as any).__list; l.plugin.settings.agentsGroupBy = b; l.render(); }, mode);
        await shot(page, theme, `list-grouping-${mode}`);
      }
      // status-only: needs-input orchestrator stays as a row
      await expect(page.locator('.ct-agents-row-title-text', { hasText: 'HipTrip Orchestrator' })).toHaveCount(1);
      await expect(page.locator('.ct-agents-row-title-text', { hasText: 'Agent Threads Orchestrator' })).toHaveCount(0); // working: hidden
    });

    test(`board: project-columns, status, folder, gallery`, async ({ page }) => {
      await openPage(page, { theme, width: 1400, height: 800 });
      await setState(page, HIP, { perm: 1, question: true });
      for (const mode of ['project', 'status', 'folder', 'gallery'] as const) {
        await page.evaluate((b) => (window as any).__setGroupBy(b), mode);
        await page.waitForTimeout(200);
        await shot(page, theme, `board-mode-${mode}`);
        // Project orchestrators render as chips only on project columns; the Portfolio chip is in the toolbar in every mode.
        const n = await page.locator('.ct-kanban-col-header .ct-orch-chip').count();
        if (mode === 'project') expect(n).toBeGreaterThan(0); else expect(n).toBe(0);
      }
    });

    test(`portfolio chip idle / needs input / failed in list and board toolbar`, async ({ page }) => {
      await openPage(page, { theme, width: 1400, height: 800, query: 'both=1&orchprojects=1&orch=idle' });
      for (const [name, st] of [['idle', {}], ['needs', { perm: 1, question: true }], ['failed', { error: 'Claude process exited unexpectedly (code 1)' }]] as Array<[string, St]>) {
        await setState(page, PORTFOLIO, st);
        await shot(page, theme, `portfolio-chip-${name}-list`, '.ct-agents-orch-toolbar');
        await shot(page, theme, `portfolio-chip-${name}-board-toolbar`, '.ct-agents-panel-meta');
        await shot(page, theme, `portfolio-${name}-both`);
        const chips = portfolioChips(page);
        expect(await chips.count()).toBeGreaterThanOrEqual(1);
      }
    });
  });
}

// ── viewports (item 3) ───────────────────────────────────────────────────────────────────────────────────────────────
const VPS: Array<[string, number, number]> = [['1280', 1280, 800], ['900', 900, 800], ['700', 700, 800], ['390', 390, 844], ['375x667', 375, 667], ['320', 320, 640]];
for (const [label, w, h] of VPS) {
  test(`viewport ${label}: list + board with all chips needing input: no horizontal page overflow, popover inside viewport`, async ({ page }) => {
    // list alone (narrow viewports show a single view); board alone (project columns)
    for (const which of ['list', 'board'] as const) {
      await openPage(page, which === 'list' ? { width: w, height: h, query: `dashboard=1&orchprojects=1&orch=idle${w <= 480 ? '&narrow=1' : ''}`, board: null } : { width: w, height: h, query: `orchprojects=1&orch=idle${w <= 480 ? '&narrow=1' : ''}` });
      for (const id of [HIP, THREADS, PORTFOLIO]) await setState(page, id, { perm: 2, question: true, plan: true });
      await noPageOverflow(page);
      await shot(page, 'dark', `viewport-${label}-${which}`);
      const chips = which === 'list' ? page.locator('.ct-agents-project-header .ct-orch-chip') : page.locator('.ct-kanban-col-header .ct-orch-chip');
      const n = await chips.count();
      expect(n).toBeGreaterThan(0);
      for (let i = 0; i < n; i++) {
        const chip = chips.nth(i);
        await chip.scrollIntoViewIfNeeded();
        await chip.click();
        const pop = page.locator('.ct-orch-pop');
        await expect(pop).toBeVisible();
        const box = (await pop.boundingBox())!;
        expect(box.x, `popover left (${which} chip ${i})`).toBeGreaterThanOrEqual(-0.5);
        expect(box.y, `popover top`).toBeGreaterThanOrEqual(-0.5);
        expect(box.x + box.width, 'popover right').toBeLessThanOrEqual(w + 0.5);
        expect(box.y + box.height, 'popover bottom').toBeLessThanOrEqual(h + 0.5);
        if (i === 0) await shot(page, 'dark', `viewport-${label}-${which}-popover`);
        if (w <= 480) {
          await expect(page.locator('.ct-orch-scrim')).toBeVisible();
          for (const bh of await pop.locator('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) expect(bh).toBeGreaterThanOrEqual(40);
        }
        await page.keyboard.press('Escape');
        await noPageOverflow(page);
      }
    }
  });
}

test('200px-wide board columns: header chip stays inside, no page overflow', async ({ page }) => {
  await openPage(page, { width: 1100, height: 760, query: 'orchprojects=1&orch=idle' });
  await setState(page, HIP, { perm: 2, question: true });
  await page.addStyleTag({ content: '.ct-kanban-col.ct-kanban-project-col { width: 200px !important; min-width: 200px !important; max-width: 200px !important; flex-basis: 200px !important; }' });
  await page.waitForTimeout(100);
  await shot(page, 'dark', 'board-200px-columns');
  await noPageOverflow(page);
  await boardChip(page, 'project:proj-hiptrip').click();
  const box = (await page.locator('.ct-orch-pop').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  await shot(page, 'dark', 'board-200px-columns-popover');
});
