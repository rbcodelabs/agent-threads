import { expect, test } from '@playwright/test';
import path from 'path';

/**
 * Settings -> Remote -> "Local daemon: concurrent turns": the description is filled in after the daemon answers, and the
 * (i) help icon beside the title (made when the row held "Loading…") must carry the new text, not the stale one.
 */
const settingsUrl = 'file://' + path.resolve('test/harness/settings.html');
const NAME = 'Local daemon: concurrent turns';

test('the help icon follows the row description after it loads', async ({ page }) => {
  // Hosted mode (?section=remote) is the one that collapses descriptions behind (i) icons (applyHelpTextMode).
  await page.goto(settingsUrl + '?section=remote');
  await page.waitForSelector('.ct-settings-tab-body.is-hosted');
  const row = page.locator('.setting-item', { hasText: NAME });
  await expect(row.locator('.setting-item-description')).toContainText('3 concurrent turns', { timeout: 5000 });
  const icon = row.locator('.ct-help-icon');
  await expect(icon).toHaveCount(1);
  const desc = (await row.locator('.setting-item-description').textContent())!.trim();
  await expect(icon).toHaveAttribute('title', desc);
  await expect(icon).toHaveAttribute('aria-label', `Help: ${desc}`);
  expect(await icon.getAttribute('title')).not.toMatch(/Loading/);
});
