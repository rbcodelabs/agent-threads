import { test, expect } from '@playwright/test';
import { openPage, setState, listChip, HIP } from './qa-helpers';

/** The existing specs only assert the popover stays inside the viewport; nothing asserts it FLIPS above when the chip is near the bottom. */
test.describe('popover placement flips', () => {
  test('list: chip near the bottom edge opens the popover ABOVE it (popover bottom <= chip top)', async ({ page }) => {
    await openPage(page, { width: 1100, height: 700, query: 'dashboard=1&orchprojects=1&orch=idle', board: null });
    await setState(page, HIP, { perm: 1, question: true, plan: true, reply: true });
    const chip = listChip(page, 'project:proj-hiptrip');
    await chip.evaluate((el) => el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'end' }));
    const c = (await chip.boundingBox())!;
    expect(700 - (c.y + c.height), 'chip should sit near the bottom for this test to mean anything').toBeLessThan(160);
    await chip.click();
    const pop = page.locator('.ct-orch-pop');
    await expect(pop).toBeVisible();
    const p = (await pop.boundingBox())!;
    expect(p.y + p.height, 'popover must end above the chip').toBeLessThanOrEqual(c.y + 0.5);
    expect(p.y).toBeGreaterThanOrEqual(0);
  });
  test('list: chip near the top opens BELOW it (popover top >= chip bottom)', async ({ page }) => {
    await openPage(page, { width: 1100, height: 700, query: 'dashboard=1&orchprojects=1&orch=idle', board: null });
    await setState(page, HIP, { perm: 1, question: true, plan: true, reply: true });
    const chip = listChip(page, 'project:proj-hiptrip');
    await chip.evaluate((el) => el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'start' }));
    const c = (await chip.boundingBox())!;
    await chip.click();
    const p = (await page.locator('.ct-orch-pop').boundingBox())!;
    expect(p.y).toBeGreaterThanOrEqual(c.y + c.height - 0.5);
  });
  test('flip is re-evaluated on scroll while open (popover follows the chip from below to above)', async ({ page }) => {
    await openPage(page, { width: 1100, height: 700, query: 'dashboard=1&orchprojects=1&orch=idle', board: null });
    await setState(page, HIP, { perm: 1, question: true, plan: true, reply: true });
    const chip = listChip(page, 'project:proj-hiptrip');
    await chip.evaluate((el) => el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'start' }));
    await chip.click();
    await chip.evaluate((el) => el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'end' }));
    await page.waitForTimeout(100);
    const c = (await chip.boundingBox())!; const p = (await page.locator('.ct-orch-pop').boundingBox())!;
    expect(p.y + p.height).toBeLessThanOrEqual(c.y + 0.5);
  });
});
