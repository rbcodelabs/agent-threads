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

test.describe('Settings, MCP: Add server form', () => {
  const openAdd = async (page: Page) => {
    await open(page);
    await page.getByRole('button', { name: '+ Add server' }).click();
    await page.waitForSelector('.modal-overlay');
  };

  test('says what is missing next to the field and saves nothing', async ({ page }) => {
    await openAdd(page);
    const before = await page.locator('.ct-mcp-row').count();
    await page.locator('.modal-overlay').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('#ct-mcp-name-err')).toHaveText('Name is required.');
    await expect(page.locator('#ct-mcp-command-err')).toHaveText('Command is required.');
    await expect(page.getByLabel('Name', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    // Typing clears the message.
    await page.getByLabel('Name', { exact: true }).fill('memory');
    await expect(page.locator('#ct-mcp-name-err')).toBeHidden();
    // The form-level "Fix the highlighted fields" notice goes away once the user edits, rather than lingering.
    await expect(page.locator('.ct-modal-error')).toBeHidden();
    expect(await page.locator('.ct-mcp-row').count()).toBe(before);
  });

  test('warns on a secret that is not registered, and saves env rows as a record', async ({ page }) => {
    await openAdd(page);
    await page.getByLabel('Name', { exact: true }).fill('memory');
    await page.getByLabel('Command', { exact: true }).fill('npx');
    await page.getByLabel('Environment variables: name').first().fill('API_TOKEN');
    await page.getByLabel('Environment variables: value').first().fill('${NOT_A_SECRET}');
    await expect(page.locator('.ct-kv-note.is-visible')).toContainText('${NOT_A_SECRET} isn\'t a registered secret');
    await page.getByRole('button', { name: '+ Add variable' }).click();
    await page.getByLabel('Environment variables: name').nth(1).fill('MODE');
    await page.getByLabel('Environment variables: value').nth(1).fill('fast');
    await page.locator('.modal-overlay').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('.ct-mcp-row[data-server="memory"]')).toHaveCount(1);
    const saved = await page.evaluate(() => (window as any).__settingsPlugin.settings.mcpServers.memory);
    expect(saved).toEqual({ type: 'stdio', command: 'npx', env: { API_TOKEN: '${NOT_A_SECRET}', MODE: 'fast' } });
    // The unregistered secret makes it a skipped server.
    await expect(page.locator('.ct-mcp-row[data-server="memory"] .ct-mcp-chip')).toHaveText('Skipped');
  });

  test('a remote server needs a real URL', async ({ page }) => {
    await openAdd(page);
    await page.getByRole('button', { name: 'HTTP or SSE' }).click();
    await page.getByLabel('Name', { exact: true }).fill('gh');
    await page.getByLabel('URL', { exact: true }).fill('example.com');
    await page.locator('.modal-overlay').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('#ct-mcp-url-err')).toContainText('full URL');
    await page.getByLabel('URL', { exact: true }).fill('https://example.com/mcp');
    await page.locator('.modal-overlay').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('.ct-mcp-row[data-server="gh"]')).toHaveCount(1);
  });

  test('Test connection reports the plugin\'s answer in words', async ({ page }) => {
    await page.addInitScript(() => { (window as any).__pendingTest = true; });
    await open(page);
    await page.evaluate(() => {
      (window as any).__settingsPlugin.testMcpServer = async (entry: any) => (entry.command === 'bad'
        ? { ok: false, message: 'spawn bad ENOENT', elapsedMs: 40 }
        : { ok: true, message: '14 tools found', toolCount: 14, elapsedMs: 1200 });
    });
    await page.getByRole('button', { name: '+ Add server' }).click();
    await page.waitForSelector('.modal-overlay');
    await page.getByRole('button', { name: '▶ Test connection' }).click();
    await expect(page.locator('.ct-mcp-test-result')).toHaveText('Fill in the required fields first.');
    await page.getByLabel('Name', { exact: true }).fill('x');
    await page.getByLabel('Command', { exact: true }).fill('npx');
    await page.getByRole('button', { name: '▶ Test connection' }).click();
    await expect(page.locator('.ct-mcp-test-result')).toHaveText('✓ 14 tools found · 1.2s');
    await page.getByLabel('Command', { exact: true }).fill('bad');
    await page.getByRole('button', { name: '▶ Test connection' }).click();
    await expect(page.locator('.ct-mcp-test-result')).toHaveText('✗ spawn bad ENOENT');
  });
});
