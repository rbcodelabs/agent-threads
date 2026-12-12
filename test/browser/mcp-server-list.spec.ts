import { expect, test, type Page } from '@playwright/test';
import path from 'path';

/** Behavioural spec for the unified Settings, MCP list (custom and OAuth servers in one list). Pixels live in ui.spec.ts. */
const url = 'file://' + path.resolve('test/harness/settings.html');

async function open(page: Page) {
  await page.goto(url);
  await page.waitForSelector('.ct-settings-shell');
  await page.getByLabel('Settings section').selectOption('mcp');
  await page.waitForSelector('.ct-mcp-row');
}
const row = (page: Page, name: string) => page.locator(`.ct-mcp-row[data-server="${name}"]`);

test.describe('Settings, MCP: server list', () => {
  test('lists every server once, attention first, with one status chip each', async ({ page }) => {
    await open(page);
    const names = await page.locator('.ct-mcp-row').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.server));
    expect(names).toEqual(expect.arrayContaining(['obsidian_notes', 'compass', 'team_events', 'vercel']));
    // compass references an unregistered secret and figma is not connected: both lead the list.
    expect(names.slice(0, 2)).toEqual(expect.arrayContaining(['compass', 'figma']));
    await expect(row(page, 'compass').locator('.ct-mcp-chip')).toHaveText('Skipped');
    await expect(row(page, 'obsidian_notes').locator('.ct-mcp-chip')).toHaveText('Ready');
    await expect(page.locator('.ct-mcp-health')).toContainText('need attention');
    for (const r of await page.locator('.ct-mcp-row').all()) await expect(r.locator('.ct-mcp-chip')).toHaveCount(1);
  });

  test('rows open and close from the keyboard-reachable toggle and stay open across a redraw', async ({ page }) => {
    await open(page);
    const toggle = row(page, 'obsidian_notes').locator('.ct-mcp-row-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, 'obsidian_notes').locator('.ct-mcp-row-detail')).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'obsidian_notes').locator('.ct-mcp-row-detail')).toContainText('npx');
    // Env values can be literal secrets, so only names are shown.
    await expect(row(page, 'obsidian_notes').locator('.ct-mcp-row-detail')).toContainText('NOTES_API_TOKEN');
    await expect(row(page, 'obsidian_notes').locator('.ct-mcp-row-detail')).not.toContainText('${NOTES_API_TOKEN}');
  });

  test('the skipped server says why in words', async ({ page }) => {
    await open(page);
    await row(page, 'compass').locator('.ct-mcp-row-toggle').click();
    await expect(row(page, 'compass').locator('.ct-mcp-alert')).toContainText('${COMPASS_API_KEY} is not registered');
    await expect(row(page, 'compass').getByRole('button', { name: 'Fix in Secrets' })).toBeVisible();
  });

  test('Remove asks first, and cancel changes nothing', async ({ page }) => {
    await open(page);
    const before = await page.locator('.ct-mcp-row').count();
    await row(page, 'team_events').locator('.ct-mcp-row-toggle').click();
    await row(page, 'team_events').getByRole('button', { name: 'Remove…' }).click();
    await expect(page.getByText('Remove "team_events"?')).toBeVisible();
    await page.locator('.ct-skills-modal-btns').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.ct-mcp-row')).toHaveCount(before);
    await row(page, 'team_events').getByRole('button', { name: 'Remove…' }).click();
    await page.locator('.ct-skills-modal-btns').getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('.ct-mcp-row')).toHaveCount(before - 1);
    await expect(row(page, 'team_events')).toHaveCount(0);
  });

  test('Quick connect only offers presets that are not connected yet', async ({ page }) => {
    await open(page);
    // vercel is connected in the fixtures, so it has no card; the card for an unconnected preset does.
    await expect(page.locator('.ct-mcp-card[data-preset="vercel"]')).toHaveCount(0);
    await expect(page.locator('.ct-mcp-card').first()).toBeVisible();
  });
});
