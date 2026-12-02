import { test, expect, type Page } from '@playwright/test';
import { openPage, setState, shot, listChip, boardChip, noPageOverflow, HIP, THREADS, finding } from './qa-helpers';

const POP = '.ct-orch-pop';
const NAMES: Array<[string, string]> = [
  ['very-long-no-spaces', 'Supercalifragilistic'.repeat(12)],
  ['very-long-words', 'International travel itinerary platform and everything around it '.repeat(5)],
  ['emoji', '🚀🔥 Launch 🧑‍🚀 Pad 🇯🇵'],
  ['rtl', 'مشروع الرحلات العربية'],
  ['mixed-rtl', 'HipTrip ‏مشروع‎ 2026'],
];
for (const [label, name] of NAMES) {
  test(`project name ${label}: no header/page overflow, chip + count visible, popover title inside popover`, async ({ page }) => {
    await openPage(page, { width: 1100, height: 760 });
    await page.evaluate((n) => { (window as any).__renameProject('proj-hiptrip', n); (window as any).__list.render(); }, name);
    await setState(page, HIP, { perm: 1, question: true });
    await noPageOverflow(page);
    for (const [where, chip, header] of [['list', listChip(page, 'project:proj-hiptrip'), '.ct-agents-project-headrow'], ['board', boardChip(page, 'project:proj-hiptrip'), '.ct-kanban-col-header']] as const) {
      const m = await chip.evaluate((c, sel) => { const h = c.closest(sel) as HTMLElement; const hb = h.getBoundingClientRect(), cb = c.getBoundingClientRect(); const cnt = h.querySelector('.ct-agents-project-count, .ct-kanban-col-count')?.getBoundingClientRect(); return { chipInside: cb.left >= hb.left - 0.5 && cb.right <= hb.right + 0.5, countInside: !cnt || cnt.right <= hb.right + 0.5, hOverflow: h.scrollWidth > h.clientWidth + 1, chipW: cb.width }; }, header);
      expect(m, `${where}`).toMatchObject({ chipInside: true, countInside: true, hOverflow: false });
      await chip.click();
      const pb = (await page.locator(POP).boundingBox())!; const ps = await page.locator(`${POP} header strong`).evaluate((e) => ({ sw: e.scrollWidth, cw: (e.parentElement as HTMLElement).clientWidth }));
      expect(pb.x + pb.width).toBeLessThanOrEqual(1100);
      if (ps.sw > ps.cw) finding(`name ${label}: popover title wider than popover (${ps.sw} > ${ps.cw}) in ${where}`);
      await shot(page, 'dark', `bughunt-name-${label}-${where}`);
      await page.keyboard.press('Escape');
    }
  });
}

test('50 projects each with an orchestrator needing input: renders, perf, popover on the last one', async ({ page }) => {
  await openPage(page, { width: 1400, height: 800 });
  const t = await page.evaluate(() => {
    const m = (window as any).__manager; const ts: any[] = []; const projs: any[] = [...m.getProjects()];
    for (let i = 0; i < 50; i++) {
      projs.push({ id: `bulk-${i}`, name: `Bulk project ${i}`, vaultFolder: `B/${i}`, orchestratorThreadId: `bulk-o-${i}`, orchestratorEnabled: true, createdAt: 1 });
      ts.push({ id: `bulk-o-${i}`, title: `Bulk orchestrator ${i}`, cwd: '/x', projectId: `bulk-${i}`, messages: [], createdAt: 1, updatedAt: 1, reviewed: true });
      ts.push({ id: `bulk-t-${i}`, title: `Bulk thread ${i}`, cwd: '/x', projectId: `bulk-${i}`, messages: [], createdAt: 1, updatedAt: 1, reviewed: true });
    }
    m.loadProjects(projs); m.loadThreads(ts, true);
    for (let i = 0; i < 50; i++) (window as any).__q.perm(`bulk-o-${i}`, 1);
    const s = performance.now(); (window as any).__list.render(); (window as any).__kanban.render(); return performance.now() - s;
  });
  console.log('render list+board with 52 projects / 50 chips needing input (ms):', Math.round(t));
  await page.waitForTimeout(300);
  expect(await page.locator('.ct-orch-chip-needs').count()).toBeGreaterThanOrEqual(100);
  const last = listChip(page, 'project:bulk-49');
  await last.scrollIntoViewIfNeeded(); await last.click();
  await expect(page.locator(POP)).toBeVisible();
  const pb = (await page.locator(POP).boundingBox())!; expect(pb.y + pb.height).toBeLessThanOrEqual(800);
  await shot(page, 'dark', 'bughunt-50-projects');
  expect(t, 'full re-render of both views with 50 chips').toBeLessThan(1500);
});

test('100 pending items: 100 queued permissions, 100 decisions, huge error / reply / option lists stay bounded', async ({ page }) => {
  await openPage(page, { width: 1100, height: 700 });
  await setState(page, HIP, { perm: 100 });
  await listChip(page, 'project:proj-hiptrip').click();
  await expect(page.locator(`${POP} li`)).toHaveCount(1);
  await expect(page.locator(`${POP} footer`)).toContainText('1 pending');
  await page.keyboard.press('Escape');
  await setState(page, HIP, { decisions: 100, reply: true, plan: true });
  await page.evaluate((id) => { (window as any).__q.ask(id, [{ id: 'a', question: 'Q?'.repeat(2000), header: 'h', multiSelect: false, options: Array.from({ length: 100 }, (_, i) => ({ label: `opt ${i}`, description: '' })) }]); }, HIP);
  await listChip(page, 'project:proj-hiptrip').click();
  const m = await page.locator(POP).evaluate((p) => { const r = p.getBoundingClientRect(); const l = p.querySelector('.ct-orch-pop-items') as HTMLElement; return { top: r.top, bottom: r.bottom, h: r.height, listScrolls: l.scrollHeight > l.clientHeight, wOverflow: p.scrollWidth > p.clientWidth }; });
  expect(m.top).toBeGreaterThanOrEqual(0); expect(m.bottom).toBeLessThanOrEqual(700); expect(m.wOverflow).toBe(false);
  await shot(page, 'dark', 'bughunt-100-pending');
  await page.keyboard.press('Escape');
  await setState(page, HIP, { error: 'E'.repeat(20000) });
  await listChip(page, 'project:proj-hiptrip').click();
  const e = await page.locator(POP).evaluate((p) => { const r = p.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, wOverflow: p.scrollWidth > p.clientWidth, textLen: (p.querySelector('.ct-orch-pop-text') as HTMLElement).textContent!.length }; });
  console.log('20k-char lastError in popover text node length:', e.textLen);
  expect(e.bottom).toBeLessThanOrEqual(700); expect(e.wOverflow).toBe(false);
  if (e.textLen > 2000) finding(`failed item renders the whole lastError (${e.textLen} chars) into the popover; no truncation (reply is sliced to 160)`);
});

test('rapid open/close x40 leaves exactly one popover, consistent aria-expanded, no stuck scrim', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  const chip = listChip(page, 'project:proj-hiptrip');
  for (let i = 0; i < 40; i++) await chip.dispatchEvent('click');
  await page.waitForTimeout(100);
  expect(await page.locator('#ct-orch-pop').count()).toBe(1);
  expect(await page.locator('.ct-orch-scrim').count()).toBe(1);
  const vis = await page.locator(POP).isVisible();
  await expect(chip).toHaveAttribute('aria-expanded', String(vis));
  for (let i = 0; i < 20; i++) { await listChip(page, 'project:proj-hiptrip').dispatchEvent('click'); await boardChip(page, 'project:proj-hiptrip').dispatchEvent('click'); }
  await page.waitForTimeout(100);
  expect(await page.locator('[aria-expanded="true"].ct-orch-chip').count()).toBeLessThanOrEqual(1);
});

test('window resize while open: popover re-clamps; crossing the 480px breakpoint toggles sheet + scrim consistently', async ({ page }) => {
  await openPage(page, { width: 1100, height: 760 });
  await setState(page, HIP, { perm: 1, question: true, plan: true });
  await page.waitForTimeout(150); // let the state render settle before pressing the chip
  await boardChip(page, 'project:proj-hiptrip').click();
  await expect(page.locator(POP)).toBeVisible();
  for (const w of [900, 700, 600]) { await page.setViewportSize({ width: w, height: 760 }); await page.waitForTimeout(80); const b = (await page.locator(POP).boundingBox())!; expect(b.x + b.width, `w=${w}`).toBeLessThanOrEqual(w + 0.5); expect(b.x).toBeGreaterThanOrEqual(-0.5); }
  // desktop -> mobile while open
  await page.setViewportSize({ width: 400, height: 760 }); await page.waitForTimeout(150);
  const scrimMobile = await page.locator('.ct-orch-scrim').isVisible();
  const popMobile = (await page.locator(POP).boundingBox());
  console.log('desktop->mobile resize: popover visible', !!popMobile, 'scrim visible', scrimMobile);
  if (!scrimMobile) finding('Resizing from >480px to <=480px with the popover open turns it into a bottom sheet WITHOUT the scrim (scrim only decided at open time)');
  await shot(page, 'dark', 'bughunt-resize-desktop-to-mobile');
  await page.keyboard.press('Escape');
  // mobile -> desktop while open
  await openPage(page, { width: 400, height: 760, query: 'orchprojects=1&orch=idle&narrow=1', board: 'project' });
  await setState(page, HIP, { perm: 1, question: true });
  const bc = page.locator('.ct-kanban-col-header .ct-orch-chip[data-orch-key="project:proj-hiptrip"]');
  await page.waitForTimeout(150); // let the state render settle: a chip rebuilt mid-action is "not stable" for Playwright
  await bc.scrollIntoViewIfNeeded(); await bc.click();
  await expect(page.locator('.ct-orch-scrim')).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 760 }); await page.waitForTimeout(150);
  const scrimDesktop = await page.locator('.ct-orch-scrim').isVisible();
  console.log('mobile->desktop resize: scrim still visible', scrimDesktop);
  await shot(page, 'dark', 'bughunt-resize-mobile-to-desktop');
  if (scrimDesktop) finding('Resizing from <=480px to >480px with the popover open leaves the 45% black scrim over the desktop UI (scrim.hidden not re-evaluated; the scrim CSS is not media-gated)');
  expect(scrimDesktop, 'scrim must not linger on desktop width').toBe(false);
});

test('scrolling the list while open keeps the popover attached to the chip; chip scrolled out of view', async ({ page }) => {
  await openPage(page, { width: 1100, height: 700, query: 'dashboard=1&orchprojects=1&orch=idle', board: null });
  await setState(page, HIP, { perm: 1 });
  const chip = listChip(page, 'project:proj-hiptrip');
  await chip.evaluate((el) => el.closest('.ct-agents-project-headrow')!.scrollIntoView({ block: 'center' }));
  await chip.click();
  await page.locator('.ct-agents-list').evaluate((l) => { l.scrollTop += 60; });
  await page.waitForTimeout(100);
  const c = (await chip.boundingBox())!, p = (await page.locator(POP).boundingBox())!;
  expect(Math.abs((p.y - (c.y + c.height)) - 6) < 3 || Math.abs((c.y - (p.y + p.height)) - 6) < 3, `popover detached: chip ${JSON.stringify(c)} pop ${JSON.stringify(p)}`).toBe(true);
  // scroll chip completely off-screen
  await page.locator('.ct-agents-list').evaluate((l) => { l.scrollTop = l.scrollHeight; });
  await page.waitForTimeout(100);
  const visible = await page.locator(POP).isVisible(); const pb = await page.locator(POP).boundingBox(); const cb = await chip.boundingBox();
  console.log('chip scrolled off: popover visible', visible, 'pop', pb, 'chip', cb);
  await shot(page, 'dark', 'bughunt-chip-scrolled-offscreen');
  if (visible && cb && (cb.y + cb.height < 0 || cb.y > 700)) finding('Popover stays on screen, detached from its chip, when the list is scrolled until the chip is off-screen');
});

test('theme switch while open: popover re-themes (CSS vars) without closing', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await listChip(page, 'project:proj-hiptrip').click();
  const before = await page.locator(POP).evaluate((p) => getComputedStyle(p).backgroundColor);
  await page.evaluate(() => { document.documentElement.style.setProperty('--background-primary', '#ffffff'); document.documentElement.style.setProperty('--text-normal', '#111'); document.body.classList.replace('theme-dark', 'theme-light'); });
  await expect(page.locator(POP)).toBeVisible();
  expect(await page.locator(POP).evaluate((p) => getComputedStyle(p).backgroundColor)).not.toBe(before);
});

test('view closed while its popover is open closes it; the OTHER view closing does not', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await listChip(page, 'project:proj-hiptrip').click();
  await page.evaluate(() => (window as any).__kanban.onClose());
  await expect(page.locator(POP)).toBeVisible(); // board closing must not touch the list's popover
  await page.evaluate(() => (window as any).__list.onClose());
  await expect(page.locator(POP)).toBeHidden();
  await expect(page.locator('.ct-orch-scrim')).toBeHidden();
});

test('plugin reload with popover open (view closed + re-opened): no orphan popover, chip works again', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await listChip(page, 'project:proj-hiptrip').click();
  await page.evaluate(async () => { const l = (window as any).__list; await l.onClose(); await l.onOpen(); });
  await page.waitForTimeout(100);
  await expect(page.locator(POP)).toBeHidden();
  await listChip(page, 'project:proj-hiptrip').click();
  await expect(page.locator(POP)).toBeVisible();
  expect(await page.locator('#ct-orch-pop').count()).toBe(1);
});

test('mousedown on a chip, a state event re-renders the view, mouseup: the click is not swallowed', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  const chip = listChip(page, 'project:proj-hiptrip');
  const b = (await chip.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.evaluate((id) => (window as any).__q.perm(id, 1), THREADS); // any state event => both views rebuild all chips
  await page.waitForTimeout(100);
  await page.mouse.up();
  await page.waitForTimeout(100);
  const opened = await page.locator(POP).isVisible();
  console.log('click survived a re-render between mousedown and mouseup:', opened);
  if (!opened) finding('A re-render between mousedown and mouseup (chips are rebuilt on every state event) swallows the click: popover does not open');
  expect(opened).toBe(true);
});

test('click inside the popover body (non-button) keeps it open; click elsewhere closes without side effects', async ({ page }) => {
  await openPage(page);
  await setState(page, HIP, { perm: 1 });
  await listChip(page, 'project:proj-hiptrip').click();
  await page.locator(`${POP} header`).click();
  await expect(page.locator(POP)).toBeVisible();
  await page.locator('.ct-agents-list').first().click({ position: { x: 5, y: 5 } });
  await expect(page.locator(POP)).toBeHidden();
});
