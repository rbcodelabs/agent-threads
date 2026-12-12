import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Settings → MCP in the REAL Geode app with the REAL plugin build. Test connection really spawns a tiny stdio MCP server
// (below) through the plugin's own client, so the whole path runs. Screenshots land in test-results/ (uploaded by CI).
// Run: npm run build && npm run test:real-app -- mcp-settings
const GEODE = process.env.GEODE_REPO;
test.skip(!GEODE, 'set GEODE_REPO (npm run test:real-app does this via scripts/geode-harness.mts)');

const FAKE_SERVER = `
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'alpha', description: 'A' }, { name: 'beta', description: 'B' }, { name: 'gamma', description: 'C' }] } });
  }
});`;

test('the unified MCP list, expanding, confirm and the Add form with a real Test connection', async () => {
  const { launchApp } = await import(pathToFileURL(path.join(GEODE!, 'packages/plugin-test/src/index.ts')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-real-'));
  const fake = path.join(dir, 'fake-mcp.js');
  fs.writeFileSync(fake, FAKE_SERVER);
  const shot = async (page: any, name: string) => { await page.screenshot({ path: test.info().outputPath(name) }); };

  const h = await launchApp({
    plugins: [{ id: 'claude-threads', dir: path.resolve(__dirname, '../../dist') }],
    viewport: { width: 1200, height: 900 },
    pluginData: {
      'claude-threads': {
        mcpServers: {
          files: { type: 'stdio', command: 'node', args: [fake] },
          github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GH_TOKEN_NOT_SET}' } },
        },
      },
    },
  });
  try {
    await h.page.evaluate(() => (window as any).app.setting.open());
    await h.page.getByText('MCP', { exact: true }).first().click();
    await h.page.waitForSelector('.ct-mcp-row');
    await shot(h.page, '1-list.png');

    // One list, the skipped server first with its reason and a way to fix it.
    const names = await h.page.locator('.ct-mcp-row').evaluateAll((els: Element[]) => els.map((e) => (e as HTMLElement).dataset.server));
    expect(names[0]).toBe('github');
    await expect(h.page.locator('.ct-mcp-row[data-server="github"] .ct-mcp-chip')).toHaveText('Skipped');
    await expect(h.page.locator('.ct-mcp-row[data-server="files"] .ct-mcp-chip')).toHaveText('Ready');
    await expect(h.page.locator('.ct-mcp-health')).toContainText('1 need');

    await h.page.locator('.ct-mcp-row[data-server="github"] .ct-mcp-row-toggle').click();
    await expect(h.page.locator('.ct-mcp-row[data-server="github"] .ct-mcp-alert')).toContainText('GH_TOKEN_NOT_SET');
    await shot(h.page, '2-expanded.png');

    // The ⋯ menu is a real Geode menu.
    await h.page.getByLabel('Actions for files').click();
    await expect(h.page.locator('.menu .menu-item')).toContainText(['Edit', 'Remove…']);
    await shot(h.page, '3-menu.png');
    // Escape would close the whole Settings dialog; click a neutral spot to dismiss the menu instead.
    await h.page.getByText('MCP Servers', { exact: true }).click();
    await expect(h.page.locator('.menu')).toHaveCount(0);

    // Add form: validation, then a real Test connection against the fake stdio server.
    await h.page.getByRole('button', { name: '+ Add server' }).click();
    await h.page.locator('.modal').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(h.page.locator('#ct-mcp-name-err')).toHaveText('Name is required.');
    await h.page.getByLabel('Name', { exact: true }).fill('fake');
    await h.page.getByLabel('Command', { exact: true }).fill('node');
    await h.page.getByLabel('Arguments').fill(fake);
    await h.page.getByRole('button', { name: '▶ Test connection' }).click();
    await expect(h.page.locator('.ct-mcp-test-result')).toContainText('3 tools found', { timeout: 20_000 });
    await shot(h.page, '4-form-test-ok.png');
    await h.page.getByLabel('Command', { exact: true }).fill('definitely-not-a-real-command');
    await h.page.getByRole('button', { name: '▶ Test connection' }).click();
    await expect(h.page.locator('.ct-mcp-test-result.is-bad')).toBeVisible({ timeout: 20_000 });
    await shot(h.page, '5-form-test-bad.png');
    await h.page.getByLabel('Command', { exact: true }).fill('node');
    await h.page.locator('.modal').getByRole('button', { name: 'Add', exact: true }).click();
    await expect(h.page.locator('.ct-mcp-row[data-server="fake"]')).toHaveCount(1);
    await shot(h.page, '6-added.png');
    // TEMPORARY: fail on purpose so CI uploads the screenshots (the job only uploads on failure). Removed in the next commit.
    expect('keep screenshots').toBe('TEMP');
  } finally { await h.close(); }
});
