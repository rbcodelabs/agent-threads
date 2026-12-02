import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { openPage, setState, listChip, boardChip, OUT, HIP, THREADS, type Theme } from './qa-helpers';

const AXE = process.env.QA_AXE ?? '/tmp/qa-971/axe/node_modules/axe-core/axe.min.js';
const POP = '.ct-orch-pop';

async function axe(page: Page, label: string) {
  await page.addScriptTag({ path: AXE });
  const res = await page.evaluate(async () => {
    const r = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'] } });
    return r.violations.map((v: any) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n: any) => ({ target: n.target.join(' '), summary: (n.failureSummary || '').split('\n').slice(0, 3).join(' / ').slice(0, 300) })) }));
  });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `axe-${label}.json`), JSON.stringify(res, null, 2));
  return res as Array<{ id: string; impact: string; nodes: Array<{ target: string; summary: string }> }>;
}
const isChipRelated = (v: { nodes: Array<{ target: string }> }) => v.nodes.some((n) => /ct-orch|orch-key/.test(n.target));

for (const theme of ['dark', 'light'] as Theme[]) {
  test(`axe (${theme}): chips + open popover in list and board`, async ({ page }) => {
    await openPage(page, { theme });
    await setState(page, HIP, { perm: 1, question: true, plan: true });
    await setState(page, THREADS, { error: 'Claude process exited unexpectedly (code 1)' });
    await listChip(page, 'project:proj-hiptrip').click();
    await expect(page.locator(POP)).toBeVisible();
    const v = await axe(page, `${theme}-popover-open`);
    console.log(`AXE ${theme} (popover open): all violation ids =`, v.map((x) => `${x.id}[${x.impact}]x${x.nodes.length}`).join(', '));
    console.log(`AXE ${theme} chip-related:`, JSON.stringify(v.filter(isChipRelated).map((x) => ({ id: x.id, impact: x.impact, nodes: x.nodes.filter((n) => /ct-orch|orch-key/.test(n.target)).map((n) => n.target + ' :: ' + n.summary) })), null, 1));
    await page.keyboard.press('Escape');
    await setState(page, HIP, { running: true });
    const v2 = await axe(page, `${theme}-working`);
    console.log(`AXE ${theme} chip-related (working/failed):`, JSON.stringify(v2.filter(isChipRelated).map((x) => ({ id: x.id, nodes: x.nodes.filter((n) => /ct-orch|orch-key/.test(n.target)).map((n) => n.target + ' :: ' + n.summary) })), null, 1));
  });
}

test('keyboard: Tab order into the popover, out of it (forward / backward), Esc restores focus to the chip', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1, question: true, plan: true });
  const chip = listChip(page, 'project:proj-hiptrip');
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(POP)).toBeVisible();
  const first = await page.evaluate(() => document.activeElement?.textContent);
  console.log('focus after open on:', first);
  expect(await page.evaluate(() => !!document.activeElement?.closest('.ct-orch-pop'))).toBe(true);
  const order: string[] = [];
  for (let i = 0; i < 12; i++) {
    const inPop = await page.evaluate(() => !!document.activeElement?.closest('.ct-orch-pop'));
    if (!inPop) break;
    order.push(await page.evaluate(() => (document.activeElement as HTMLElement).textContent || ''));
    await page.keyboard.press('Tab');
  }
  console.log('tab order inside popover:', order);
  const after = await page.evaluate(() => { const a = document.activeElement as HTMLElement; return { tag: a?.tagName, cls: a?.className, text: (a?.textContent || '').slice(0, 40) }; });
  console.log('focus after tabbing past the last popover button:', after);
  await expect(page.locator(POP)).toBeHidden();
  // Shift+Tab from the first popover control returns to the chip
  await chip.focus(); await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await expect(chip).toBeFocused();
  await expect(page.locator(POP)).toBeVisible(); // Shift+Tab back onto the chip keeps the popover open
  await page.keyboard.press('Escape');
  // Esc
  await chip.focus(); await page.keyboard.press('Enter'); await expect(page.locator(POP)).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await expect(page.locator(POP)).toBeHidden();
  await expect(chip).toBeFocused();
});

test('keyboard: focus leaving the popover forward lands back in the page flow near the chip, not at document start', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { plan: true });
  const chip = listChip(page, 'project:proj-hiptrip');
  await chip.focus(); await page.keyboard.press('Enter');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab'); // Open, Open thread, then out
  const where = await page.evaluate(() => { const a = document.activeElement as HTMLElement; return a === document.body ? 'body' : (a.closest('.ct-agents-project-header') ? 'project-header' : a.className || a.tagName); });
  console.log('focus after leaving popover forward:', where);
  expect(where, 'focus should continue from the chip, not reset to <body>/top').not.toBe('body');
});

test('aria: chip + dialog attributes and accessible names', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1, question: true });
  const chip = listChip(page, 'project:proj-hiptrip');
  const a = await chip.evaluate((c) => ({ role: c.getAttribute('role'), label: c.getAttribute('aria-label'), haspopup: c.getAttribute('aria-haspopup'), expanded: c.getAttribute('aria-expanded'), controls: c.getAttribute('aria-controls'), parentRole: c.parentElement?.getAttribute('role'), parentTabindex: c.parentElement?.getAttribute('tabindex') }));
  console.log('chip aria:', a);
  expect(a.label).toMatch(/needs input, 2 pending items/);
  expect(a.haspopup).toBe('dialog'); expect(a.expanded).toBe('false'); expect(a.controls).toBe('ct-orch-pop');
  await chip.click();
  const d = await page.locator(POP).evaluate((p) => ({ role: p.getAttribute('role'), modal: p.getAttribute('aria-modal'), label: p.getAttribute('aria-label'), labelledby: p.getAttribute('aria-labelledby'), id: p.id }));
  console.log('dialog aria:', d);
  expect(d.role).toBe('dialog');
  expect(d.label || d.labelledby, 'role=dialog needs an accessible name').toBeTruthy();
});

test('prefers-reduced-motion stops the working dot pulse; default animates', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { running: true });
  const dot = listChip(page, 'project:proj-hiptrip').locator('.ct-orch-chip-dot');
  expect(await dot.evaluate((e) => getComputedStyle(e).animationName)).not.toBe('none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await dot.evaluate((e) => getComputedStyle(e).animationName)).toBe('none');
});

function lum(rgb: number[]) { const f = rgb.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; }
for (const theme of ['dark', 'light'] as Theme[]) {
  test(`contrast >= 4.5 (${theme}): chip label per state, count badge, popover kind/ago/footer text`, async ({ page }) => {
    await openPage(page, { theme });
    const results: string[] = []; const bad: string[] = [];
    const measure = async (name: string, sel: string, bgSel?: string) => {
      const r = await page.evaluate(([s, b]) => {
        const el = document.querySelector(s) as HTMLElement; if (!el) return null;
        const parse = (c: string) => (c.match(/[\d.]+/g) || []).map(Number);
        const color = parse(getComputedStyle(el).color);
        // resolve effective background by walking up and compositing
        let bg = [0, 0, 0], layers: number[][] = []; let n: HTMLElement | null = (b ? document.querySelector(b) : el) as HTMLElement;
        while (n) { const c = parse(getComputedStyle(n).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) > 0) layers.push(c); if ((c[3] ?? 1) === 1) break; n = n.parentElement; }
        for (const l of layers.reverse()) { const a = l[3] ?? 1; bg = bg.map((v, i) => v * (1 - a) + l[i] * a); }
        return { color, bg };
      }, [sel, bgSel ?? null] as const);
      if (!r) { results.push(`${name}: not found`); return; }
      const L1 = lum(r.color.slice(0, 3)), L2 = lum(r.bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      results.push(`${name}: ${ratio.toFixed(2)}`); if (ratio < 4.5) bad.push(`${name}: ${ratio.toFixed(2)}`);
    };
    for (const [name, st] of [['idle', {}], ['working', { running: true }], ['needs', { perm: 1, question: true }], ['failed', { error: 'x' }]] as const) {
      await setState(page, HIP, st as any);
      await measure(`chip-label ${name}`, '.ct-agents-project-header .ct-orch-chip[data-orch-key="project:proj-hiptrip"] .ct-orch-chip-label');
      if (name === 'needs') await measure('chip-count badge', '.ct-agents-project-header .ct-orch-chip[data-orch-key="project:proj-hiptrip"] .ct-orch-chip-count');
    }
    await setState(page, HIP, { perm: 1, error: undefined, plan: true });
    await listChip(page, 'project:proj-hiptrip').click();
    await measure('popover kind (needs)', '.ct-orch-pop-kind span');
    await measure('popover age', '.ct-orch-pop-kind i');
    await measure('popover header small', '.ct-orch-pop-header small');
    await measure('popover footer pending', '.ct-orch-pop-pending');
    await measure('popover primary btn', '.ct-orch-pop-primary');
    await measure('popover Deny btn', '.ct-orch-pop .ct-permission-deny');
    await measure('popover Allow btn', '.ct-orch-pop .ct-permission-allow');
    await page.keyboard.press('Escape');
    await setState(page, HIP, { error: 'x' });
    await listChip(page, 'project:proj-hiptrip').click();
    await measure('popover kind (failed)', '.ct-orch-pop-kind-failed span');
    console.log(`CONTRAST ${theme}:\n  ` + results.join('\n  '));
    expect(bad, `contrast < 4.5 in ${theme}: ${bad.join('; ')}`).toEqual([]);
  });
}
