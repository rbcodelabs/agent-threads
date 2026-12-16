import { test, expect, type Page } from '@playwright/test';
import { openPage, setState, listChip, boardChip, portfolioChips, HIP, THREADS, PORTFOLIO } from './qa-helpers';

const POP = '.ct-orch-pop';
const counts = (page: Page) => page.evaluate(() => ({
  threadsLabel: document.querySelector('.ct-agents-count, .ct-agents-header-count, .ct-agents-thread-count')?.textContent ?? document.body.innerText.match(/\d+ threads?/)?.[0],
  listCounts: [...document.querySelectorAll('.ct-agents-project')].map((s) => [s.getAttribute('aria-label'), s.querySelector('.ct-agents-project-count')?.textContent]),
  listBadges: [...document.querySelectorAll('.ct-agents-project .ct-agents-group-badge')].map((b) => b.textContent),
  boardCounts: [...document.querySelectorAll('.ct-kanban-col')].map((c) => [c.querySelector('.ct-kanban-col-label')?.textContent, c.querySelector('.ct-kanban-col-count')?.textContent]),
  boardBadges: [...document.querySelectorAll('.ct-kanban-col .ct-agents-group-badge, .ct-kanban-col [class*=badge]')].map((b) => b.textContent),
}));

test.describe('counts and badges exclude orchestrators', () => {
  test('project counts, New badges and thread count are identical with and without orchestrators', async ({ page }) => {
    await openPage(page, { query: 'both=1&orch=idle' }); // portfolio only (project orchestrators absent)
    const without = await counts(page);
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    const withOrch = await counts(page);
    // Portfolio orchestrator in the 'without' run is also excluded, so compare everything.
    expect(withOrch).toEqual(without);
  });
  test('an orchestrator needing input / running does not change counts', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    const before = await counts(page);
    await setState(page, HIP, { perm: 2, question: true, running: true });
    await setState(page, THREADS, { error: 'boom' });
    await setState(page, PORTFOLIO, { plan: true });
    expect(await counts(page)).toEqual(before);
  });
  test('status-only grouping: a needs-input orchestrator row is the ONLY thing that changes the displayed thread count (+1)', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle', listMode: 'status' });
    const a = (await counts(page)).threadsLabel;
    await setState(page, HIP, { plan: true });
    const b = (await counts(page)).threadsLabel;
    console.log('status-only thread label idle->needs:', a, '->', b);
    expect(parseInt(b!)).toBe(parseInt(a!) + 1);
  });
});

test.describe('Only needs you filter (board)', () => {
  test('empty state when nothing needs you even though orchestrators are idle', async ({ page }) => {
    await openPage(page, { query: 'orchprojects=1&orch=idle' });
    await page.evaluate(() => (window as any).__needsYouToggle());
    // fixture may have other needs-you threads; make the claim relative: orchestrator columns must not appear while idle
    await expect(page.locator('.ct-kanban-col-header:has(.ct-orch-chip[data-orch-key="project:proj-hiptrip"])')).toHaveCount(0);
  });
  test('orchestrator needing input surfaces its column; failed too; working/idle do not', async ({ page }) => {
    await openPage(page, { query: 'orchprojects=1&orch=idle' });
    await page.evaluate(() => (window as any).__orphanProject('proj-threads'));
    await page.evaluate(() => (window as any).__needsYouToggle());
    const col = page.locator('.ct-kanban-col-header:has(.ct-orch-chip[data-orch-key="project:proj-threads"])');
    await expect(col).toHaveCount(0);
    for (const st of [{ perm: 1 }, { question: true }, { plan: true }, { reply: true }, { decisions: 1 }, { error: 'x' }]) {
      await setState(page, THREADS, st);
      await expect(col, JSON.stringify(st)).toHaveCount(1);
    }
    await setState(page, THREADS, { running: true });
    await expect(col).toHaveCount(0);
  });
  test('only the chip-needing project survives when every thread of the board is filtered out', async ({ page }) => {
    await openPage(page, { query: 'orchprojects=1&orch=idle' });
    await page.evaluate(() => { const m = (window as any).__manager; for (const t of m.getThreads()) { if (t.proposedReply || t.pendingDecisions?.length || t.pendingQuestions?.length) { delete t.proposedReply; delete t.pendingDecisions; delete t.pendingQuestions; } } });
    await page.evaluate(() => (window as any).__needsYouToggle());
    await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
    await setState(page, HIP, { perm: 1 });
    await expect(page.getByText('Nothing needs you right now.')).toHaveCount(0);
    await expect(boardChip(page, 'project:proj-hiptrip')).toBeVisible();
  });
});

test.describe('search, archived, stale ids, moves', () => {
  test('search finds orchestrators in list and board (as rows/cards)', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await page.evaluate(() => { (window as any).__list.searchQuery = 'orchestrator'; (window as any).__list.render(); const k = (window as any).__kanban; k.searchQuery = 'orchestrator'; k.render(); });
    await page.waitForTimeout(100);
    const list = await page.locator('.ct-agents-row-title-text').allInnerTexts();
    expect(list.join('|')).toContain('HipTrip Orchestrator');
    expect(list.join('|')).toContain('Agent Threads Orchestrator');
    const board = await page.locator('.ct-kanban-card').allInnerTexts();
    expect(board.join('|')).toMatch(/HipTrip Orchestrator/);
  });
  test('archived view renders with chips and does not throw', async ({ page }) => {
    const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await setState(page, HIP, { perm: 1 });
    await page.evaluate(async () => { const l = (window as any).__list; l.plugin.settings.agentsShowArchived = true; if (l.loadArchived) await l.loadArchived(); l.archivedThreads = await l.plugin.loadArchivedThreads(); l.render(); });
    await page.waitForTimeout(150);
    await expect(page.locator('.ct-agents-project-headrow:has(.ct-orch-chip-needs)')).toHaveCount(1);
    expect(await page.locator('.ct-agents-project').count()).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
  test('stale project.orchestratorThreadId (deleted thread) renders no chip and no error; thread still counted normally', async ({ page }) => {
    const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await page.evaluate(() => { const m = (window as any).__manager; m.getProject('proj-hiptrip').orchestratorThreadId = 'ghost-thread'; m.emit('', { type: 'projects_changed' }); });
    await page.waitForTimeout(100);
    await expect(listChip(page, 'project:proj-hiptrip')).toHaveCount(0);
    await expect(boardChip(page, 'project:proj-hiptrip')).toHaveCount(0);
    // the real orchestrator thread, no longer pinned, is just a normal thread again
    await expect(page.locator('.ct-agents-row-title-text', { hasText: 'HipTrip Orchestrator' })).toHaveCount(1);
    expect(errors).toEqual([]);
  });
  test('orchestrator thread archived (deleted) while its popover is open closes the popover', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await setState(page, HIP, { perm: 1 });
    await listChip(page, 'project:proj-hiptrip').click();
    await expect(page.locator(POP)).toBeVisible();
    await page.evaluate(() => (window as any).__manager.deleteThread('k-orch-hiptrip'));
    await expect(page.locator(POP)).toBeHidden();
  });
  test('orchestrator moved to a different project (thread.projectId changes) keeps its chip on the owning project', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await page.evaluate(() => { const m = (window as any).__manager; m.getThread('k-orch-hiptrip').projectId = 'proj-threads'; m.emit('k-orch-hiptrip', { type: 'project_changed' }); });
    await page.waitForTimeout(100);
    await expect(listChip(page, 'project:proj-hiptrip')).toHaveCount(1);
    await expect(page.locator('.ct-agents-row-title-text', { hasText: 'HipTrip Orchestrator' })).toHaveCount(0);
  });
  test('project re-pointed to another orchestrator thread while popover open: popover follows the new thread', async ({ page }) => {
    await openPage(page, { query: 'both=1&orchprojects=1&orch=idle' });
    await setState(page, HIP, { perm: 1 });
    await setState(page, THREADS, { plan: true });
    await listChip(page, 'project:proj-hiptrip').click();
    await expect(page.locator(`${POP} .ct-orch-pop-kind-permission`)).toBeVisible();
    await page.evaluate(() => { const m = (window as any).__manager; m.getProject('proj-hiptrip').orchestratorThreadId = 'k-orch-threads'; m.getProject('proj-threads').orchestratorThreadId = undefined; m.emit('', { type: 'projects_changed' }); });
    await page.waitForTimeout(150);
    const kinds = await page.locator(`${POP} .ct-orch-pop-kind span`).allInnerTexts();
    console.log('popover kinds after rebind:', kinds);
    expect(kinds.map((k) => k.toLowerCase())).toEqual(['plan']);
  });
});

test.describe('live updates in BOTH views while both are open', () => {
  const both = async (page: Page, cls: RegExp) => { await expect(listChip(page, 'project:proj-hiptrip')).toHaveClass(cls); await expect(boardChip(page, 'project:proj-hiptrip')).toHaveClass(cls); };
  test('permission arrives / resolves', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 1), HIP); await both(page, /needs/);
    await page.evaluate((id) => (window as any).__manager.resolvePermission(id, true), HIP); await both(page, /idle/);
  });
  test('plan ready / cleared', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.plan(id, true), HIP); await both(page, /needs/);
    await page.evaluate((id) => (window as any).__q.plan(id, false), HIP); await both(page, /idle/);
  });
  test('error then recovery', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.error(id, 'boom'), HIP); await both(page, /failed/);
    await page.evaluate((id) => (window as any).__q.run(id, true), HIP); await both(page, /working/);
    await page.evaluate((id) => { const t = (window as any).__manager.getThread(id); delete t.lastError; (window as any).__q.run(id, false); }, HIP); await both(page, /idle/);
  });
  test('running -> idle', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.run(id, true), HIP); await both(page, /working/);
    await page.evaluate((id) => (window as any).__q.run(id, false), HIP); await both(page, /idle/);
  });
  test('proposed reply staged / cleared (proposed_reply_changed)', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.reply(id, true), HIP); await both(page, /needs/);
    await page.evaluate((id) => (window as any).__q.reply(id, false), HIP); await both(page, /idle/);
  });
  test('orchestrator decision arrives / answered (pending_decisions_changed)', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.decisions(id, 1), HIP); await both(page, /needs/);
    await page.evaluate((id) => (window as any).__q.decisions(id, 0), HIP); await both(page, /idle/);
  });
  test('popover content follows a second item arriving while it is open', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 1), HIP);
    await listChip(page, 'project:proj-hiptrip').click();
    await expect(page.locator(`${POP} li`)).toHaveCount(1);
    await page.evaluate((id) => (window as any).__q.plan(id, true), HIP);
    await expect(page.locator(`${POP} li`)).toHaveCount(2);
    await expect(listChip(page, 'project:proj-hiptrip')).toHaveAttribute('aria-expanded', 'true');
    await page.evaluate((id) => (window as any).__manager.resolvePermission(id, true), HIP);
    await expect(page.locator(`${POP} li`)).toHaveCount(1);
    await page.evaluate((id) => (window as any).__q.plan(id, false), HIP);
    await expect(page.locator(POP)).toBeHidden();
  });
  test('list popover open, board re-renders: the list popover stays open', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 1), HIP);
    await listChip(page, 'project:proj-hiptrip').click();
    await page.evaluate(() => (window as any).__kanban.render());
    await page.waitForTimeout(100);
    await expect(page.locator(POP)).toBeVisible();
  });
});

test.describe('quick actions', () => {
  const open = async (page: Page, id = HIP, where: 'list' | 'board' = 'list') => { await (where === 'list' ? listChip(page, `project:${id === HIP ? 'proj-hiptrip' : 'proj-threads'}`) : boardChip(page, `project:${id === HIP ? 'proj-hiptrip' : 'proj-threads'}`)).click(); await expect(page.locator(POP)).toBeVisible(); };
  for (const [label, expected] of [['Deny', false], ['Allow', true], ['Always', true]] as const) {
    test(`${label} resolves exactly the pending request with allow=${expected}`, async ({ page }) => {
      await openPage(page);
      await page.evaluate((id) => (window as any).__q.perm(id, 1), HIP);
      await page.evaluate((id) => (window as any).__q.perm(id, 1), THREADS); // another orchestrator's prompt must stay untouched
      await open(page);
      await page.locator(`${POP} button`, { hasText: new RegExp(`^${label}`) }).first().click();
      // "Always" is the compact `Always ▾` control: opening it resolves nothing, the choice does.
      if (label === 'Always') await page.locator(`${POP} .ct-permission-choice`, { hasText: 'Every session' }).first().click();
      await expect(page.locator(POP)).toBeHidden();
      const res = await page.evaluate(() => (window as any).__resolutions);
      expect(res).toHaveLength(1);
      expect(res[0]).toMatchObject({ id: HIP, allow: expected });
      await expect(listChip(page, 'project:proj-threads')).toHaveClass(/needs/);
    });
  }
  test('double-click on Allow with two queued prompts approves only the first', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 2), HIP);
    await open(page);
    await expect(page.locator(`${POP} .ct-orch-pop-kind span`)).toHaveText(['Permission']);
    await page.locator(`${POP} button`, { hasText: /^Allow/ }).dblclick();
    await page.waitForTimeout(200);
    const res = await page.evaluate(() => (window as any).__resolutions);
    expect(res).toHaveLength(1);
    // the second prompt is now the pending one and is shown, with live buttons
    await expect(page.locator(POP)).toBeVisible();
    await expect(page.locator(`${POP} button`, { hasText: /^Allow/ })).toBeEnabled();
  });
  test('Allow clicked, popover re-renders with the NEXT queued prompt, a second click ~120ms later (slow double-click) must not approve the unseen prompt', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 2), HIP);
    await open(page);
    const allow = page.locator(`${POP} button`, { hasText: /^Allow/ });
    await allow.click();
    await page.waitForTimeout(120); // popover has been rebuilt for prompt #2 by now (real worker timing: render lands between the two clicks)
    // A user's click at this moment: Playwright's click() would wait for the button to become enabled (and so click only once the settle window is over), so fire the click directly.
    await page.locator(`${POP} button`, { hasText: /^Allow/ }).evaluate((b) => (b as HTMLButtonElement).click());
    const res = await page.evaluate(() => (window as any).__resolutions);
    console.log('slow double-click Allow, 2 queued prompts => resolutions:', res.length);
    expect(res, 'second click approved a different, just-appeared prompt').toHaveLength(1);
    // Once the user could have read prompt #2, it is answerable.
    await expect(page.locator(`${POP} button`, { hasText: /^Allow/ })).toBeEnabled({ timeout: 3000 });
  });
  test('stale click: card built for prompt #1, prompt #2 already pending => does nothing, refreshes', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.perm(id, 2), HIP);
    await open(page);
    const out = await page.evaluate(async (id) => {
      const m = (window as any).__manager;
      const allow = [...document.querySelectorAll('.ct-orch-pop button')].find((b) => /^Allow/.test(b.textContent || '')) as HTMLButtonElement;
      m.resolvePermission(id, false); // settles #1 out of band
      for (let i = 0; i < 10; i++) await Promise.resolve(); // #2 becomes pending, render (setTimeout 0) has NOT run yet
      allow.click();
      return (window as any).__resolutions.map((r: any) => ({ allow: r.allow }));
    }, HIP);
    expect(out).toEqual([{ allow: false }]); // only the out-of-band deny; the stale Allow did not approve #2
    await page.waitForTimeout(100);
    await expect(page.locator(POP)).toBeVisible();
  });
  test('over-long command: Allow/Always are withheld, Deny + Review in thread remain', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.permRaw(id, 'Bash', JSON.stringify({ command: 'x'.repeat(400) })), HIP);
    await open(page);
    await expect(page.locator(`${POP} .ct-permission-allow`)).toHaveCount(0);
    await expect(page.locator(`${POP} .ct-permission-always`)).toHaveCount(0);
    await expect(page.locator(`${POP} .ct-permission-deny`)).toHaveCount(1);
    await expect(page.locator(POP).getByText('Review in thread')).toHaveCount(1);
  });
  test('single-select question: option answers once (double click) with the option label', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => { void (window as any).__q.ask(id); }, HIP);
    await open(page);
    await page.locator(`${POP} button`, { hasText: /^Yes$/ }).dblclick();
    await page.waitForTimeout(150);
    const a = await page.evaluate(() => (window as any).__answers);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ id: HIP, a: { q1: 'Yes' } });
    await expect(page.locator(POP)).toBeHidden();
  });
  test('question settled elsewhere before the click: no answer is posted as a chat message', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => { void (window as any).__q.ask(id); }, HIP);
    await open(page);
    await page.evaluate((id) => { const m = (window as any).__manager; m.getPendingQuestionResolver(id)({ q1: 'No' }); }, HIP); // answered in the thread
    await page.evaluate(() => { (document.querySelectorAll('.ct-orch-pop button')[1] as HTMLButtonElement).click(); }); // same tick: stale popover
    const sent = await page.evaluate(() => (window as any).__sentMessages);
    expect(sent).toEqual([]);
  });
  test('restored question (no live resolver): option answer goes out as a user message once and clears the question', async ({ page }) => {
    await openPage(page);
    await page.evaluate((id) => (window as any).__q.restoredQuestion(id), HIP);
    await open(page);
    await page.locator(`${POP} button`, { hasText: /^Yes$/ }).dblclick();
    await page.waitForTimeout(150);
    const sent = await page.evaluate(() => (window as any).__sentMessages);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId: HIP, text: 'Restored: ship it?: Yes' });
    const gone = await page.evaluate((id) => !(window as any).__manager.getThread(id).pendingQuestions, HIP);
    expect(gone).toBe(true);
  });
  for (const [label, q] of [
    ['multi-select', { id: 'a', question: 'Pick some', header: 'h', multiSelect: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }],
    ['secret', { id: 'a', question: 'Token?', header: 'h', multiSelect: false, isSecret: true, options: [] }],
    ['5 options', { id: 'a', question: 'Pick one', header: 'h', multiSelect: false, options: ['1', '2', '3', '4', '5'].map((l) => ({ label: l, description: '' })) }],
    ['2 questions', null],
  ] as const) {
    test(`${label} question shows only Open (no inline answer buttons)`, async ({ page }) => {
      await openPage(page);
      const qs = label === '2 questions' ? [{ id: 'a', question: 'One', header: 'h', multiSelect: false, options: [{ label: 'X', description: '' }] }, { id: 'b', question: 'Two', header: 'h', multiSelect: false, options: [{ label: 'Y', description: '' }] }] : [q];
      await page.evaluate(([id, qq]) => { void (window as any).__q.ask(id, qq); }, [HIP, qs] as const);
      await open(page);
      const labels = await page.locator(`${POP} .ct-orch-pop-actions button`).allInnerTexts();
      expect(labels).toEqual(['Open']);
    });
  }
  test('Open and Open thread focus the right thread; footer says N pending', async ({ page }) => {
    await openPage(page);
    await setState(page, THREADS, { plan: true, reply: true });
    await open(page, THREADS, 'board');
    await expect(page.locator(`${POP} footer`)).toContainText('2 pending');
    await page.locator(`${POP} .ct-orch-pop-actions button`).first().click();
    await open(page, THREADS, 'list');
    await page.locator(`${POP} footer button`).click();
    expect(await page.evaluate(() => (window as any).__openedThreadIds)).toEqual([THREADS, THREADS]);
    await expect(page.locator(POP)).toBeHidden();
  });
  test('idle and working chips open the thread directly (no popover)', async ({ page }) => {
    await openPage(page);
    await listChip(page, 'project:proj-hiptrip').click();
    await setState(page, THREADS, { running: true });
    await boardChip(page, 'project:proj-threads').click();
    expect(await page.evaluate(() => (window as any).__openedThreadIds)).toEqual([HIP, THREADS]);
    await expect(page.locator(POP)).toHaveCount(0);
  });
});
