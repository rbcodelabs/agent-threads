import { expect, test, type Locator, type Page } from '@playwright/test';
import path from 'path';

/**
 * Daemon editor: "Concurrent turns" block (src/SettingsTab.ts renderLimits; logic in src/remote/limits.ts and daemonConfig.ts).
 * The harness stands in for the daemon (`__openRemoteDaemonModal({ limits })`) and records every set call in `__limitsSetCalls`.
 */
const settingsUrl = 'file://' + path.resolve('test/harness/settings.html');

type LimitsScenario = 'loaded' | 'loading' | 'too-old' | 'no-admin' | 'error' | 'flag' | 'env' | 'set-fails' | 'recovers';

async function openModal(page: Page, limits: LimitsScenario | undefined, viewport = { width: 760, height: 1700 }) {
  await page.setViewportSize(viewport);
  await page.goto(settingsUrl);
  await page.waitForSelector('.vertical-tab-content');
  await page.evaluate((l) => { (window as any).__limitsSetCalls = []; (window as any).__openRemoteDaemonModal({ limits: l }); }, limits);
  await page.waitForSelector('.modal-container');
}
const block = (page: Page) => page.locator('.modal-container .ct-remote-limits');
const input = (page: Page) => block(page).getByLabel('Concurrent turns', { exact: true });
const btn = (page: Page, name: RegExp | string) => block(page).getByRole('button', { name });
const message = (page: Page) => block(page).locator('.ct-remote-limits-message');
const setCalls = (page: Page): Promise<number[]> => page.evaluate(() => (window as any).__limitsSetCalls);
// The harness modal scrolls inside a short viewport; DOM clicks avoid needing the control on screen.
const click = (l: Locator) => l.evaluate((b: HTMLElement) => b.click());

test.describe('Daemon editor: concurrent turns', () => {
  test('loaded: shows the current value and the live count; Save waits for a change', async ({ page }) => {
    await openModal(page, 'loaded');
    await expect(block(page).getByRole('heading', { name: 'Concurrent turns' })).toBeVisible();
    await expect(input(page)).toHaveValue('3');
    await expect(block(page)).toContainText('1 running now');
    await expect(btn(page, 'Save')).toBeDisabled();
    await expect(btn(page, /Reset to default \(3\)/)).toBeDisabled(); // already the default
  });

  test('typing a new value and saving sends exactly that number and confirms it', async ({ page }) => {
    await openModal(page, 'loaded');
    await input(page).fill('6');
    await expect(btn(page, 'Save')).toBeEnabled();
    await click(btn(page, 'Save'));
    await expect(message(page)).toContainText('Saved');
    await expect(message(page)).toContainText('applies now');
    expect(await setCalls(page)).toEqual([6]);
    await expect(input(page)).toHaveValue('6');
    await expect(btn(page, 'Save')).toBeDisabled();
    await expect(btn(page, /Reset to default \(3\)/)).toBeEnabled();
  });

  test('Reset to default sends the default (3)', async ({ page }) => {
    await openModal(page, 'loaded');
    await input(page).fill('9');
    await click(btn(page, 'Save'));
    await expect(btn(page, /Reset to default/)).toBeEnabled();
    await click(btn(page, /Reset to default/));
    await expect(input(page)).toHaveValue('3');
    expect(await setCalls(page)).toEqual([9, 3]);
  });

  // A number input will not take letters at all, so "1e1" stands in for junk that a browser does let through.
  for (const bad of ['0', '65', '2.5', '1e1', '-1', '']) {
    test(`validation: ${JSON.stringify(bad)} is refused inline and never sent`, async ({ page }) => {
      await openModal(page, 'loaded');
      await input(page).fill(bad);
      await expect(btn(page, 'Save')).toBeDisabled();
      await expect(message(page)).toContainText(/1.*64/);
      expect(await setCalls(page)).toEqual([]);
    });
  }

  test('warns when the value is above the daemon live-session limit, and still allows saving', async ({ page }) => {
    await openModal(page, 'loaded'); // maxLiveSessions 8
    await expect(block(page).locator('.ct-remote-limits-warning')).toHaveCount(0);
    await input(page).fill('12');
    const w = block(page).locator('.ct-remote-limits-warning');
    await expect(w).toBeVisible();
    await expect(w).toContainText('12');
    await expect(w).toContainText('8');
    await expect(btn(page, 'Save')).toBeEnabled();
    await input(page).fill('8');
    await expect(w).toHaveCount(0);
  });

  test('loading: no editable control until the daemon answers', async ({ page }) => {
    await openModal(page, 'loading');
    await expect(block(page)).toContainText(/loading/i);
    await expect(input(page)).toHaveCount(0);
  });

  test('too old: says so, hides the value and offers no way to write', async ({ page }) => {
    await openModal(page, 'too-old');
    await expect(message(page)).toContainText('too old to change limits here');
    await expect(message(page)).toContainText('config.json');
    await expect(input(page)).toHaveCount(0);
    await expect(btn(page, 'Save')).toHaveCount(0);
    expect(await setCalls(page)).toEqual([]);
  });

  test('no admin token: shows the value read-only with the hint, controls disabled', async ({ page }) => {
    await openModal(page, 'no-admin');
    await expect(input(page)).toHaveValue('3');
    await expect(input(page)).toBeDisabled();
    await expect(btn(page, 'Save')).toBeDisabled();
    await expect(message(page)).toContainText(/admin token/i);
    await expect(block(page)).toContainText('1 running now');
  });

  test('error: shows the reason with a Refresh that recovers', async ({ page }) => {
    await openModal(page, 'error');
    await expect(message(page)).toContainText('connection refused');
    await expect(input(page)).toHaveCount(0);
    await page.evaluate(() => { (window as any).__limitsFailNext = false; });
    await click(btn(page, 'Refresh'));
    await expect(input(page)).toHaveValue('3');
  });

  test('a failed save keeps the old value, says why, and does not claim success', async ({ page }) => {
    await openModal(page, 'set-fails');
    await input(page).fill('5');
    await click(btn(page, 'Save'));
    await expect(message(page)).toContainText('config.json is read-only');
    await expect(message(page)).not.toContainText('Saved');
    await expect(message(page)).toHaveClass(/mod-warning/);
  });

  test('flag or env override: says a restart reverts it', async ({ page }) => {
    await openModal(page, 'flag');
    await expect(block(page).locator('.ct-remote-limits-note')).toContainText(/restart/i);
    await input(page).fill('4');
    await click(btn(page, 'Save'));
    await expect(message(page)).toContainText(/restart/i);
    await openModal(page, 'env');
    await expect(block(page).locator('.ct-remote-limits-note')).toContainText('AGENT_THREADS_MAX_CONCURRENT_TURNS');
  });

  test('no limits source (plugin without a connection layer): the block is absent', async ({ page }) => {
    await openModal(page, undefined);
    await expect(block(page)).toHaveCount(0);
  });

  for (const vp of [{ width: 390, height: 844 }, { width: 375, height: 667 }]) {
    test(`${vp.width}px wide: no horizontal overflow, 44px tap targets, in every state`, async ({ page }) => {
      for (const state of ['loaded', 'no-admin', 'too-old', 'flag'] as const) {
        await openModal(page, state, vp);
        if (state === 'loaded') await input(page).fill('12'); // longest copy: the warning
        const m = await block(page).evaluate((el) => {
          const r = el.getBoundingClientRect();
          const modal = el.closest('.modal-container')!.getBoundingClientRect();
          const small = [...el.querySelectorAll('button, input')].filter((c) => (c as HTMLElement).offsetParent && c.getBoundingClientRect().height < 44).map((c) => c.getAttribute('aria-label') ?? c.textContent);
          return { overflow: el.scrollWidth > el.clientWidth + 1, rightEdge: r.right, modalRight: modal.right, viewport: window.innerWidth, small };
        });
        expect(m.overflow, state).toBe(false);
        expect(m.rightEdge, state).toBeLessThanOrEqual(m.viewport);
        expect(m.small, state).toEqual([]);
      }
    });
  }

  test('problems are drawn as errors, not as grey help text: validation, "Not saved" and the live-session warning', async ({ page }) => {
    await openModal(page, 'set-fails');
    const help = block(page).locator(':scope > .setting-item-description').first();
    const colour = (l: Locator) => l.evaluate((e) => getComputedStyle(e).color);
    const helpColour = await colour(help);
    const isRed = (c: string) => { const [r, g, b] = c.match(/\d+(\.\d+)?/g)!.map(Number); return r > g + 40 && r > b + 40; };

    await input(page).fill('0');
    await expect(message(page)).toHaveClass(/mod-warning/);
    expect(await colour(message(page))).not.toBe(helpColour);
    expect(isRed(await colour(message(page)))).toBe(true);

    await input(page).fill('12');
    const w = block(page).locator('.ct-remote-limits-warning');
    await expect(w).toBeVisible();
    expect(await colour(w)).not.toBe(helpColour);
    expect(isRed(await colour(w))).toBe(true);

    await input(page).fill('5');
    await click(btn(page, 'Save'));
    await expect(message(page)).toContainText('Not saved');
    expect(isRed(await colour(message(page)))).toBe(true);
  });

  test('a non-error message (Saved) keeps the help-text colour', async ({ page }) => {
    await openModal(page, 'loaded');
    const help = block(page).locator(':scope > .setting-item-description').first();
    await input(page).fill('6');
    await click(btn(page, 'Save'));
    await expect(message(page)).toContainText('Saved');
    const [a, b] = await Promise.all([help, message(page)].map((l) => l.evaluate((e) => getComputedStyle(e).color)));
    expect(b).toBe(a);
  });
});
