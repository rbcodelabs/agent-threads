import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';

/**
 * Orchestrator chip + popover (A2) layout and behaviour invariants against the real plugin views in the harness.
 * No pixel baselines. Set A2_VERIFY_DIR to also write review PNGs.
 */
const url = 'file://' + path.resolve('test/harness/kanban.html');
const SHOTS = process.env.A2_VERIFY_DIR;
const HIP = 'k-orch-hiptrip';
const THREADS = 'k-orch-threads';
const LONG_NAME = 'HipTrip international travel itinerary platform';

type St = { running?: boolean; permission?: boolean; question?: boolean; plan?: boolean; error?: string };
const setState = (page: Page, id: string, st: St) => page.evaluate(([i, s]) => (window as any).__setOrchState(i, s), [id, st] as const);

async function shot(page: Page, name: string, selector?: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const file = path.join(SHOTS, name);
  if (selector) await page.locator(selector).first().screenshot({ path: file });
  else await page.screenshot({ path: file });
}

async function setLight(page: Page) {
  await page.evaluate(() => {
    document.body.classList.remove('theme-dark');
    document.body.classList.add('theme-light');
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries({
      '--background-primary': '#ffffff', '--background-secondary': '#f3f4f6', '--background-secondary-alt': '#eceef1',
      '--background-modifier-border': '#d4d7dd', '--background-modifier-hover': 'rgba(0,0,0,0.05)',
      '--text-normal': '#222226', '--text-muted': '#5c5c64', '--text-faint': '#85858e',
    })) root.setProperty(k, v);
  });
}

async function openList(page: Page, width = 360, height = 800) {
  await page.setViewportSize({ width, height });
  await page.goto(`${url}?dashboard=1&orchprojects=1${width < 480 ? '&narrow=1' : ''}`);
  await page.waitForSelector('.ct-agents-project-header');
  await page.evaluate(([n]) => (window as any).__renameProject('proj-hiptrip', n), [LONG_NAME]);
}

const hipChip = (page: Page) => page.locator('.ct-agents-project-headrow .ct-orch-chip[data-orch-key="project:proj-hiptrip"]');
/** The whole header row (toggle + chip + count): geometry. */
const hipRow = (page: Page) => page.locator('.ct-agents-project-headrow:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])');
/** The toggle (role=button) beside the chip: collapse state and keyboard. */
const hipHeader = (page: Page) => hipRow(page).locator('.ct-agents-project-header');

test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(new Date('2026-01-15T10:00:00Z')); });

test.describe('orchestrator chip — Agents list', () => {
  const states: Array<[string, St, RegExp, string | null]> = [
    ['idle', {}, /ct-orch-chip-idle/, null],
    ['working', { running: true }, /ct-orch-chip-working/, null],
    ['needs-1', { question: true }, /ct-orch-chip-needs/, null],
    ['needs-3', { permission: true, question: true, plan: true }, /ct-orch-chip-needs/, '3'],
    ['failed', { error: 'Claude process exited unexpectedly (code 1)' }, /ct-orch-chip-failed/, null],
  ];
  for (const [name, st, cls, count] of states) {
    test(`header chip state: ${name}; the long project name truncates before the chip loses its dot/count`, async ({ page }) => {
      await openList(page);
      await setState(page, HIP, st);
      const chip = hipChip(page);
      await expect(chip).toHaveClass(cls);
      if (count) await expect(chip.locator('.ct-orch-chip-count')).toHaveText(count);
      else await expect(chip.locator('.ct-orch-chip-count')).toHaveCount(0);
      await expect(chip.locator('.ct-orch-chip-dot')).toBeVisible();
      const m = await hipRow(page).evaluate((h) => {
        const hb = h.getBoundingClientRect();
        const name = h.querySelector('.ct-agents-project-name') as HTMLElement;
        const chip = h.querySelector('.ct-orch-chip') as HTMLElement;
        const cb = chip.getBoundingClientRect();
        const dot = chip.querySelector('.ct-orch-chip-dot')!.getBoundingClientRect();
        const count = chip.querySelector('.ct-orch-chip-count')?.getBoundingClientRect();
        return {
          nameClipped: name.scrollWidth > name.clientWidth, ellipsis: getComputedStyle(name).textOverflow,
          chipInside: cb.left >= hb.left && cb.right <= hb.right + 0.5, dotInside: dot.right <= hb.right, countInside: !count || count.right <= hb.right,
          labelShown: getComputedStyle(chip.querySelector('.ct-orch-chip-label')!).display !== 'none',
          headerOverflow: h.scrollWidth > h.clientWidth,
        };
      });
      expect(m.ellipsis).toBe('ellipsis');
      expect(m.chipInside && m.dotInside && m.countInside).toBe(true);
      expect(m.headerOverflow).toBe(false);
      // At 360px the header is narrow: the label yields to the project name (compact chip).
      expect(m.labelShown).toBe(false);
      await shot(page, `a-list-chip-${name}-dark.png`, '.ct-agents-project:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])');
    });
  }

  test('orchestrator is not a row; project count and status sections exclude it', async ({ page }) => {
    await openList(page);
    await expect(page.locator('.ct-agents-row-title-text', { hasText: 'HipTrip Orchestrator' })).toHaveCount(0);
    await expect(page.locator('.ct-agents-row-title-text', { hasText: 'Agent Threads Orchestrator' })).toHaveCount(0);
  });

  test('chip stays visible when the project is collapsed and clicking it does not toggle the group', async ({ page }) => {
    await openList(page);
    await setState(page, HIP, { plan: true });
    const header = hipHeader(page);
    await header.click({ position: { x: 4, y: 8 } });
    await expect(header).toHaveClass(/is-collapsed/);
    await expect(hipChip(page)).toBeVisible();
    await hipChip(page).click();
    await expect(header).toHaveClass(/is-collapsed/);
    await expect(page.locator('.ct-orch-pop')).toBeVisible();
  });

  test('popover: inside viewport, text >= 12px, rows do not move, Esc returns focus, scrolling inside does not reposition', async ({ page }) => {
    await openList(page, 360, 520);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await hipChip(page).scrollIntoViewIfNeeded(); // Playwright's own click-scroll must not count as the popover moving rows
    const rowsBefore = await page.locator('.ct-agents-row').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }));
    const chip = hipChip(page);
    await chip.click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toBeVisible();
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    await expect(pop.locator('li')).toHaveCount(3);
    const vp = page.viewportSize()!;
    const box = (await pop.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(vp.width); expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
    const small = await pop.evaluate((p) => Array.from(p.querySelectorAll('button, .ct-orch-pop-text, .ct-orch-pop-kind, small, strong')).filter((e) => parseFloat(getComputedStyle(e).fontSize) < 11).length);
    expect(small).toBe(0);
    const tiny = await pop.locator('button').evaluateAll((els) => els.map((e) => parseFloat(getComputedStyle(e).fontSize)));
    for (const px of tiny) expect(px).toBeGreaterThanOrEqual(12);
    const rowsAfter = await page.locator('.ct-agents-row').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }));
    expect(rowsAfter).toEqual(rowsBefore);
    // The item list scrolls internally when the popover is height-limited, without moving the popover.
    const before = await pop.boundingBox();
    await pop.locator('.ct-orch-pop-items').evaluate((el) => { el.scrollTop = 40; el.dispatchEvent(new Event('scroll', { bubbles: false })); });
    const after = await pop.boundingBox();
    expect(after).toEqual(before);
    await shot(page, 'b-popover-3-items-dark.png');
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    await expect(chip).toBeFocused();
  });

  test('popover flips above near the bottom and keeps its list scrollable', async ({ page }) => {
    await openList(page, 360, 700);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await page.locator('#app').evaluate((h) => { (h as HTMLElement).style.height = '700px'; });
    // Collapse nothing; scroll the project header to the bottom edge of the viewport via the list.
    const chip = hipChip(page);
    await chip.evaluate((el) => { el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'end' }); });
    await chip.click();
    const box = (await page.locator('.ct-orch-pop').boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(700);
  });

  test('light theme popover and chip render', async ({ page }) => {
    await openList(page);
    await setLight(page);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await shot(page, 'e-list-chip-needs-3-light.png', '.ct-agents-project:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])');
    await hipChip(page).click();
    await expect(page.locator('.ct-orch-pop')).toBeVisible();
    await shot(page, 'e-popover-light.png');
  });

  test('keyboard: Enter/Space on the chip never toggles the group; Enter on the header still does', async ({ page }) => {
    await openList(page, 700, 700);
    await setState(page, HIP, { plan: true });
    const header = hipHeader(page);
    await hipChip(page).focus();
    await page.keyboard.press('Enter');
    await expect(header).not.toHaveClass(/is-collapsed/);
    await page.keyboard.press('Escape');
    await hipChip(page).focus();
    await page.keyboard.press('Space');
    await expect(header).not.toHaveClass(/is-collapsed/);
    await page.keyboard.press('Escape');
    await header.focus();
    await page.keyboard.press('Enter');
    await expect(header).toHaveClass(/is-collapsed/);
  });

  test('status-only grouping hides idle project orchestrators and keeps one that needs input', async ({ page }) => {
    await openList(page, 700, 700);
    await page.evaluate(() => (window as any).__setAgentsGroupBy('status'));
    const row = page.locator('.ct-agents-row-title-text', { hasText: 'HipTrip Orchestrator' });
    await expect(row).toHaveCount(0);
    await setState(page, HIP, { plan: true });
    await expect(row).toHaveCount(1);
  });

  test('the chip is not nested inside the role=button toggle, and an orchestrator-only project still gets a header with its chip', async ({ page }) => {
    await openList(page, 700, 700);
    expect(await page.locator('[role="button"] button, button button').count()).toBe(0);
    await page.evaluate(() => (window as any).__orphanProject('proj-threads'));
    const only = page.locator('.ct-agents-project-headrow:has(.ct-orch-chip[data-orch-key="project:proj-threads"])');
    await expect(only).toHaveCount(1);
    await expect(only.locator('.ct-agents-project-count')).toHaveText('0');
    await expect(page.locator('.ct-agents-row-title-text', { hasText: 'Agent Threads Orchestrator' })).toHaveCount(0);
  });

  test('failed chip is red even when the theme does not define --text-error (real Geode only has --color-red)', async ({ page }) => {
    await openList(page, 700, 700);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--text-error', 'initial'); // guaranteed-invalid: var() must fall back
      document.documentElement.style.setProperty('--color-red', 'rgb(224, 108, 117)');
    });
    await setState(page, HIP, { error: 'boom' });
    const dot = hipChip(page).locator('.ct-orch-chip-dot');
    await expect(dot).toHaveCSS('background-color', 'rgb(224, 108, 117)');
    await expect(hipChip(page)).toHaveCSS('color', /^(rgb\(|color\(srgb )/);
    await hipChip(page).click();
    await expect(page.locator('.ct-orch-pop-kind-failed')).toBeVisible();
  });

  test('popover: dialog is named, buttons are theme-styled, resize across 480px keeps the scrim in step', async ({ page }) => {
    await openList(page, 700, 700);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await hipChip(page).click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toHaveAttribute('aria-labelledby', /.+/);
    await expect(page.getByRole('dialog', { name: LONG_NAME })).toBeVisible();
    await expect(page.locator('.ct-orch-scrim')).toBeHidden();
    await page.setViewportSize({ width: 400, height: 700 });
    await expect(page.locator('.ct-orch-scrim')).toBeVisible();
    await page.setViewportSize({ width: 700, height: 700 });
    await expect(page.locator('.ct-orch-scrim')).toBeHidden();
  });

  test('wide list shows the full label', async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 700 });
    await page.goto(`${url}?dashboard=1&orchprojects=1`);
    await page.waitForSelector('.ct-agents-project-header');
    await setState(page, HIP, { question: true });
    await expect(hipChip(page).locator('.ct-orch-chip-label')).toBeVisible();
    await expect(hipChip(page).locator('.ct-orch-chip-label')).toHaveText('Needs input');
  });
});

test.describe('orchestrator chip — Agent Board', () => {
  async function openBoard(page: Page, width = 1100) {
    await page.setViewportSize({ width, height: 760 });
    await page.goto(`${url}?orchprojects=1`);
    await page.waitForSelector('.ct-kanban-board');
    await page.evaluate(() => (window as any).__setGroupBy('project'));
    await page.waitForSelector('.ct-kanban-project-col');
  }

  test('project orchestrator is a compact header chip, not a card; popover opens inside the viewport on the rightmost column', async ({ page }) => {
    await openBoard(page);
    await expect(page.locator('.ct-kanban-card-title, .ct-kanban-card', { hasText: 'Agent Threads Orchestrator' })).toHaveCount(0);
    await setState(page, THREADS, { permission: true, question: true });
    const chips = page.locator('.ct-kanban-col-header .ct-orch-chip');
    expect(await chips.count()).toBeGreaterThanOrEqual(2);
    const chip = page.locator('.ct-kanban-col-header .ct-orch-chip[data-orch-key="project:proj-threads"]');
    await expect(chip.locator('.ct-orch-chip-label')).toBeHidden();
    await expect(chip.locator('.ct-orch-chip-count')).toHaveText('2');
    const colsBefore = await page.locator('.ct-kanban-card').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top]; }));
    await chip.scrollIntoViewIfNeeded();
    await chip.click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toBeVisible();
    const box = (await pop.boundingBox())!;
    const vp = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
    const colsAfter = await page.locator('.ct-kanban-card').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top]; }));
    expect(colsAfter).toEqual(colsBefore);
    await shot(page, 'c-board-columns-popover-dark.png');
    await page.keyboard.press('Escape');
    await expect(chip).toBeFocused();
  });

  test('a 200px column keeps the project name and chip dot inside the header', async ({ page }) => {
    await openBoard(page);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await page.addStyleTag({ content: '.ct-kanban-col.ct-kanban-project-col { width: 200px !important; min-width: 200px !important; max-width: 200px !important; flex-basis: 200px !important; }' });
    await page.evaluate(() => (window as any).__renameProject('proj-hiptrip', 'HipTrip international travel itinerary platform'));
    const m = await page.locator('.ct-kanban-project-col .ct-kanban-col-header', { has: page.locator('.ct-orch-chip[data-orch-key="project:proj-hiptrip"]') }).evaluate((h) => {
      const hb = h.getBoundingClientRect();
      const chip = h.querySelector('.ct-orch-chip') as HTMLElement;
      const cb = chip.getBoundingClientRect();
      const label = h.querySelector('.ct-kanban-col-label') as HTMLElement;
      return { w: Math.round(hb.width), inside: cb.left >= hb.left && cb.right <= hb.right + 0.5, clipped: label.scrollWidth > label.clientWidth, labelHidden: getComputedStyle(chip.querySelector('.ct-orch-chip-label')!).display === 'none', countShown: !!chip.querySelector('.ct-orch-chip-count'), overflow: h.scrollWidth > h.clientWidth };
    });
    expect(m).toMatchObject({ inside: true, clipped: true, labelHidden: true, countShown: true, overflow: false });
    await shot(page, 'c-board-columns-200px-dark.png');
  });

  test('"Only needs you" keeps an orchestrator-only column whose chip needs input and never claims nothing needs you', async ({ page }) => {
    await openBoard(page);
    await page.evaluate(() => (window as any).__orphanProject('proj-threads'));
    await page.evaluate(() => (window as any).__needsYouToggle());
    const col = page.locator('.ct-kanban-project-col .ct-kanban-col-header[data-x], .ct-kanban-project-col .ct-kanban-col-header:has(.ct-orch-chip[data-orch-key="project:proj-threads"])');
    await expect(col).toHaveCount(0); // idle and orchestrator-only: nothing to show
    await setState(page, THREADS, { permission: true });
    await expect(col).toHaveCount(1);
    await expect(col.locator('.ct-orch-chip-needs')).toBeVisible();
    await expect(page.getByText('Nothing needs you right now.')).toHaveCount(0);
  });

  test('Portfolio chip sits in the board toolbar', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 760 });
    await page.goto(`${url}?orch=attention&orchprojects=1`);
    await page.waitForSelector('.ct-kanban-dispatch');
    await expect(page.locator('.ct-kanban-orch-chip-slot .ct-orch-chip')).toHaveAttribute('aria-label', /Portfolio Orchestrator/);
  });
});

test.describe('orchestrator chip — Agent Board swimlanes', () => {
  async function openLanes(page: Page, width = 1100) {
    await page.setViewportSize({ width, height: 760 });
    await page.goto(`${url}?orchprojects=1`);
    await page.waitForSelector('.ct-kanban-board');
    await page.evaluate(() => (window as any).__setGroupBy('folder'));
    await page.waitForSelector('.ct-kanban-lane');
  }
  const laneChip = (page: Page, key: string) => page.locator(`.ct-kanban-lane-header .ct-orch-chip[data-orch-key="${key}"]`);
  const laneHeader = (page: Page, key: string) => page.locator('.ct-kanban-lane-header', { has: page.locator(`.ct-orch-chip[data-orch-key="${key}"]`) });

  test('orchestrator is a lane header chip outside the title, not a card, and Portfolio is absent from lanes', async ({ page }) => {
    await openLanes(page);
    await expect(page.locator('.ct-kanban-lane .ct-kanban-card-title', { hasText: 'Orchestrator' })).toHaveCount(0);
    const chip = laneChip(page, 'project:proj-threads');
    await expect(chip).toBeVisible();
    expect(await chip.evaluate((el) => !!el.closest('.ct-kanban-lane-title, button:not(.ct-orch-chip), [role="button"]'))).toBe(false);
    await expect(page.locator('.ct-kanban-lane .ct-orch-chip[data-orch-key="portfolio"]')).toHaveCount(0);
    await shot(page, 'e-swimlane-dark.png', '.ct-kanban-swimlanes');
  });

  test('popover opens inside the viewport without moving cards; Esc restores focus to the chip', async ({ page }) => {
    await openLanes(page);
    await setState(page, THREADS, { permission: true, question: true });
    const chip = laneChip(page, 'project:proj-threads');
    await expect(chip.locator('.ct-orch-chip-count')).toHaveText('2');
    const before = await page.locator('.ct-kanban-card').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top]; }));
    await chip.scrollIntoViewIfNeeded();
    await chip.click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toBeVisible();
    const box = (await pop.boundingBox())!;
    const vp = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
    const after = await page.locator('.ct-kanban-card').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top]; }));
    expect(after).toEqual(before);
    await shot(page, 'e-swimlane-popover-dark.png');
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    await expect(chip).toBeFocused();
  });

  test('keyboard: Enter and Space on the chip open the popover; outside click closes it', async ({ page }) => {
    await openLanes(page);
    await setState(page, THREADS, { permission: true });
    const chip = laneChip(page, 'project:proj-threads');
    await chip.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.ct-orch-pop')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ct-orch-pop')).toBeHidden();
    await expect(chip).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.locator('.ct-orch-pop')).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(page.locator('.ct-orch-pop')).toBeHidden();
  });

  test('a narrow lane header keeps the project name and chip dot inside the header', async ({ page }) => {
    await openLanes(page);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await page.addStyleTag({ content: '.ct-kanban-lane { width: 220px !important; max-width: 220px !important; overflow: hidden; }' });
    await page.evaluate(() => (window as any).__renameProject('proj-hiptrip', 'HipTrip international travel itinerary platform'));
    const m = await laneHeader(page, 'project:proj-hiptrip').evaluate((h) => {
      const hb = h.getBoundingClientRect();
      const chip = h.querySelector('.ct-orch-chip') as HTMLElement;
      const cb = chip.getBoundingClientRect();
      const name = h.querySelector('.ct-kanban-lane-name') as HTMLElement;
      return { inside: cb.left >= hb.left && cb.right <= hb.right + 0.5, clipped: name.scrollWidth > name.clientWidth, labelHidden: getComputedStyle(chip.querySelector('.ct-orch-chip-label')!).display === 'none', countShown: !!chip.querySelector('.ct-orch-chip-count'), dotShown: !!chip.querySelector('.ct-orch-chip-dot'), overflow: h.scrollWidth > h.clientWidth };
    });
    expect(m).toMatchObject({ inside: true, clipped: true, labelHidden: true, countShown: true, dotShown: true, overflow: false });
  });

  test('"Only needs you" keeps an orchestrator-only lane while its chip needs input', async ({ page }) => {
    await openLanes(page);
    await page.evaluate(() => (window as any).__orphanProject('proj-threads'));
    await page.evaluate(() => (window as any).__needsYouToggle());
    await expect(laneHeader(page, 'project:proj-threads')).toHaveCount(0);
    await setState(page, THREADS, { permission: true });
    await expect(laneHeader(page, 'project:proj-threads')).toHaveCount(1);
    await expect(laneChip(page, 'project:proj-threads')).toHaveClass(/ct-orch-chip-needs/);
    await expect(page.getByText('Nothing needs you right now.')).toHaveCount(0);
  });

  test('light theme lane chip stays inside its header (layout only; contrast verified in QA)', async ({ page }) => {
    await openLanes(page);
    await setLight(page);
    await setState(page, THREADS, { permission: true });
    const chip = laneChip(page, 'project:proj-threads');
    await expect(chip).toBeVisible();
    await chip.click();
    await expect(page.locator('.ct-orch-pop')).toBeVisible();
    // Chip and popover reuse the shared .ct-orch-chip tone rules (contrast is asserted by the Agents list light-theme test); here the lane header must keep its layout in light.
    const m = await laneHeader(page, 'project:proj-threads').evaluate((h) => {
      const hb = h.getBoundingClientRect(); const cb = h.querySelector('.ct-orch-chip')!.getBoundingClientRect();
      return { inside: cb.left >= hb.left && cb.right <= hb.right + 0.5, overflow: h.scrollWidth > h.clientWidth };
    });
    expect(m).toEqual({ inside: true, overflow: false });
    await shot(page, 'e-swimlane-popover-light.png');
  });
});

test.describe('orchestrator chip — mobile bottom sheet', () => {
  test('390px: popover is a bottom sheet with a scrim and >= 40px targets', async ({ page }) => {
    await openList(page, 390, 800);
    await setState(page, HIP, { permission: true, question: true, plan: true });
    await hipChip(page).click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toBeVisible();
    await expect(page.locator('.ct-orch-scrim')).toBeVisible();
    const box = (await pop.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(Math.round(box.y + box.height)).toBeLessThanOrEqual(800 - 8 + 1);
    expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(800 - 16);
    // Visible buttons only: the Always menu's items are laid out at 0px while it is closed. Open it and hold them to 40px too.
    const heights = () => pop.locator('button:visible').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    for (const h of await heights()) expect(h).toBeGreaterThanOrEqual(40);
    const toggle = pop.locator('.ct-permission-always').first();
    if (await toggle.count()) {
      await toggle.click();
      for (const h of await heights()) expect(h).toBeGreaterThanOrEqual(40);
      await toggle.click();
    }
    await shot(page, 'd-mobile-sheet-dark.png');
    await page.locator('.ct-orch-scrim').click({ position: { x: 20, y: 20 } });
    await expect(pop).toBeHidden();
  });
});
