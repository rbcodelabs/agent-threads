import { test, expect } from '@playwright/test';
import { openPage, setState, listChip, HIP, THREADS } from './qa-helpers';

/** Press / focus regressions found by the #971 re-test (R1-R4, D9): real mouse and keyboard in the harness. */
const POP = '.ct-orch-pop';
const KEY = 'project:proj-hiptrip';

test('R1: Enter right after an aborted mouse press still opens the popover', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await page.waitForTimeout(150);
  const b = (await listChip(page, KEY).boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 400, b.y + 300);
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await expect(page.locator(POP)).toBeHidden();
  await listChip(page, KEY).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(POP)).toBeVisible();
});

test('R2: after a mouse open, focus is inside the dialog so Tab reaches its buttons', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await page.waitForTimeout(150);
  await listChip(page, KEY).click();
  await expect(page.locator(POP)).toBeVisible();
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => !!document.activeElement?.closest('.ct-orch-pop'))).toBe(true);
});

test('R3: after a keyboard answer focus stays in the dialog and Shift+Tab goes back to the chip', async ({ page }) => {
  await openPage(page);
  await page.evaluate((id) => (window as any).__q.perm(id, 2), HIP);
  await page.waitForTimeout(150);
  await listChip(page, KEY).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(POP)).toBeVisible();
  await page.locator(`${POP} .ct-permission-allow`).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator(POP)).toBeVisible();
  await expect(listChip(page, KEY)).toBeFocused();
});

test('R4: a press that lands on a stale idle chip opens the popover (state read at press time)', async ({ page }) => {
  await openPage(page);
  const b = (await listChip(page, KEY).boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  // Needs input arrives; the coalesced re-render has not replaced the chip yet when the press lands.
  await page.evaluate((id) => { (window as any).__q.perm(id, 1); (window as any).__manager.getThread(id); }, HIP);
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.locator(POP)).toBeVisible();
  expect(await page.evaluate(() => (window as any).__openedThreadIds)).toEqual([]);
});

test('D9: mousedown, a render, then mouseup still opens the popover', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await page.waitForTimeout(150);
  const b = (await listChip(page, KEY).boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.evaluate((id) => (window as any).__q.perm(id, 1), THREADS);
  await page.waitForTimeout(100);
  await page.mouse.up();
  await expect(page.locator(POP)).toBeVisible();
});
