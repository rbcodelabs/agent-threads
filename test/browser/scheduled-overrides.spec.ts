import { expect, test, type Page } from '@playwright/test';
import path from 'path';

/**
 * Functional spec for the per-item Harness / Run on / Model controls on
 * Settings → Scheduled cards. Set QA_SHOT_DIR to also save labelled screenshots.
 */
const settingsUrl = 'file://' + path.resolve('test/harness/settings.html') + '?mcpSync=1';

async function openCard(page: Page, name: string) {
  await page.setViewportSize({ width: 420, height: 1300 }); // tall enough that the whole card fits in the capture
  await page.goto(settingsUrl);
  await page.waitForSelector('.ct-settings-shell');
  await page.getByLabel('Settings section').selectOption('scheduled');
  const card = page.locator('.ct-scheduled-card', { hasText: name });
  await card.locator('summary').click();
  return card;
}

const itemOf = (page: Page, id: string) =>
  page.evaluate((i) => {
    const it = (window as any).__settings.scheduledItems.find((s: any) => s.id === i);
    return { agentHarness: it.agentHarness, runOn: it.runOn, model: it.model };
  }, id);

// The settings pane scrolls inside its own container, so capture the card element rather than the page.
const shot = async (page: Page, name: string) => {
  if (!process.env.QA_SHOT_DIR) return;
  await page.locator('.ct-scheduled-card', { hasText: 'Project pulse' }).screenshot({ path: path.join(process.env.QA_SHOT_DIR, name) });
};

test.describe('Scheduled card launch overrides', () => {
  test('defaults to "Default" and lists This computer plus configured daemons', async ({ page }) => {
    const card = await openCard(page, 'Project pulse');
    const harness = card.locator('.setting-item', { hasText: 'Harness' }).locator('select');
    const runOn = card.locator('.setting-item', { hasText: 'Run on' }).locator('select');
    await expect(harness).toHaveValue('');
    await expect(runOn).toHaveValue('');
    await expect(runOn.locator('option')).toContainText(['Default', 'This computer', 'Homelab', 'Old box', 'Plain box']);
    await shot(page, 'scheduled-card-defaults.png');
  });

  test('picking values persists them on the item and "Default" clears them', async ({ page }) => {
    const card = await openCard(page, 'Project pulse');
    const harness = card.locator('.setting-item', { hasText: 'Harness' }).locator('select');
    await harness.selectOption('codex');
    await expect.poll(() => itemOf(page, 'sched-3')).toMatchObject({ agentHarness: 'codex' });
    // The card stays expanded after the list re-renders.
    const card3 = page.locator('.ct-scheduled-card', { hasText: 'Project pulse' });
    await expect(card3).toHaveJSProperty('open', true);
    await card3.locator('.setting-item', { hasText: 'Run on' }).locator('select').selectOption('homelab');
    await expect.poll(() => itemOf(page, 'sched-3')).toMatchObject({ agentHarness: 'codex', runOn: 'homelab' });
    await expect(card3).toHaveJSProperty('open', true);
    const model = card3.locator('.setting-item', { hasText: 'Model' }).locator('input');
    await model.fill('gpt-5.6-codex');
    await model.press('Enter');
    await expect.poll(() => itemOf(page, 'sched-3')).toMatchObject({ model: 'gpt-5.6-codex' });
    await expect(card3.locator('.ct-scheduled-execution')).toHaveText('New thread · Codex · gpt-5.6-codex · Homelab');
    await shot(page, 'scheduled-card-overrides-set.png');
    if (process.env.QA_SHOT_DIR) {
      // The harness pane clips the tall card, so capture the Model row on its own.
      await model.scrollIntoViewIfNeeded();
      await card3.locator('.setting-item', { hasText: 'Model' }).screenshot({ path: path.join(process.env.QA_SHOT_DIR, 'scheduled-card-model-field.png') });
    }

    await model.fill('  ');
    await expect.poll(() => itemOf(page, 'sched-3')).toMatchObject({ model: undefined });
    await card3.locator('.setting-item', { hasText: 'Harness' }).locator('select').selectOption('');
    await expect.poll(() => itemOf(page, 'sched-3')).toMatchObject({ agentHarness: undefined, runOn: 'homelab' });
    await card3.locator('.setting-item', { hasText: 'Run on' }).locator('select').selectOption('');
    await expect.poll(() => itemOf(page, 'sched-3')).toEqual({ agentHarness: undefined, runOn: undefined, model: undefined });
  });

  test('a run-on target that is no longer configured is shown, not dropped', async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 1300 });
    await page.goto(settingsUrl);
    await page.waitForSelector('.ct-settings-shell');
    await page.evaluate(() => { (window as any).__settings.scheduledItems.find((s: any) => s.id === 'sched-3').runOn = 'gone-box'; });
    await page.getByLabel('Settings section').selectOption('scheduled');
    const card = page.locator('.ct-scheduled-card', { hasText: 'Project pulse' });
    await card.locator('summary').click();
    const runOn = card.locator('.setting-item', { hasText: 'Run on' }).locator('select');
    await expect(runOn).toHaveValue('gone-box');
    await expect(runOn.locator('option:checked')).toHaveText('gone-box (not configured)');
    await expect(card.locator('.ct-scheduled-execution')).toHaveText(/· gone-box$/);
    await shot(page, 'scheduled-card-missing-daemon.png');
  });
});
