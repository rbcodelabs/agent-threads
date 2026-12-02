/**
 * Coordination plane, Phase 1, against a real daemon (fake harness): the five journal conditions, adoption fencing,
 * retention of homed journals, and an orchestrator that spawns workers with no client attached. Everything is behind
 * `coordination.enabled`; the first block pins that the default-off daemon is untouched.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { updateConfigFile } from '../../daemon/config';
import { SPEC, TestClient, sleep, startTestDaemon, type TestDaemon } from '../helpers/daemonTestClient';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const GRANT = { orchestrators: ['orch'], maxDepth: 1, maxLiveChildren: 3, maxSpawnsPerMinute: 20 };

async function track(coordination?: unknown, extra: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon> {
  const dataDir = extra.dataDir ?? mkdtempSync(join(tmpdir(), 'agent-threads-coord-'));
  if (coordination !== undefined) updateConfigFile(dataDir, { coordination });
  const td = await startTestDaemon({ ...extra, dataDir });
  cleanups.push(async () => { await td.cleanup(); if (!extra.dataDir) rmSync(dataDir, { recursive: true, force: true }); });
  return td;
}

async function turn(c: TestClient, threadId: string, text: string, uuid: string): Promise<string> {
  const before = c.events().filter((e) => e.ch === `t:${threadId}`).length;
  const r = await c.cmd('session.send', { threadId, text, userMessageUuid: uuid });
  expect(r.type, JSON.stringify(r)).toBe('ack');
  const done = await c.waitFor((f) => f.type === 'event' && f.ch === `t:${threadId}` && f.name === 'onDone' && c.events().filter((e) => e.ch === `t:${threadId}`).length > before, 10_000, `done of ${uuid}`);
  const msgs = c.events().filter((e) => e.ch === `t:${threadId}` && e.name === 'onMessage' && e.seq < done.seq);
  return String(msgs[msgs.length - 1].args[0]);
}

const mcp = (c: TestClient, threadId: string, tool: string, args: object, uuid: string) => turn(c, threadId, `/mcp claude_threads ${tool} ${JSON.stringify(args)}`, uuid);
const parseMcp = (text: string): any => JSON.parse(text.replace(/^mcp (ok|error): /, ''));

describe('coordination disabled (the default)', () => {
  it('journals nothing new, offers no coordination tools or commands, and creates no state', async () => {
    const td = await track();
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    const welcome = c.frames.find((f) => f.type === 'welcome')!;
    expect(welcome.capabilities).not.toContain('coordination.v1');
    await c.cmd('session.open', { threadId: 'orch', spec: SPEC });
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    const text = await turn(c, 'orch', '/mcp-list claude_threads', 'u1');
    expect(text).not.toContain('threads_create');
    expect(text).toContain('enter_worktree');
    const names = new Set(c.events().map((e) => e.name));
    for (const n of ['user_message', 'notice', 'thread.meta', 'thread.adopted']) expect(names.has(n), n).toBe(false);
    expect(c.events().some((e) => 'messageId' in e)).toBe(false);
    expect((await c.cmd('thread.adopt', { threadId: 'orch', homeEpoch: 1, seed: { updatedAt: 1 } })).code).toBe('unknown_command');
    expect((await c.cmd('thread.meta', { threadId: 'orch', field: 'goal', value: 'g' })).code).toBe('unknown_command');
    expect((await c.cmd('coordination.state')).code).toBe('unknown_command');
    expect(existsSync(join(td.dataDir, 'coordination'))).toBe(false);
    expect(td.daemon.coordination).toBeUndefined();
    await c.close();
  });

  it('config with enabled:false behaves as absent', async () => {
    const td = await track({ enabled: false, grant: GRANT });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    await c.cmd('session.open', { threadId: 'orch', spec: SPEC });
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    expect(await turn(c, 'orch', '/mcp-list claude_threads', 'u1')).not.toContain('threads_create');
    expect(existsSync(join(td.dataDir, 'coordination'))).toBe(false);
    await c.close();
  });
});

describe('journal conditions (coordination enabled)', () => {
  it('1. journals user_message on accept with the send key, mints message ids, and survives a replay and a restart', async () => {
    const td = await track({ enabled: true, grant: GRANT });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    await c.cmd('session.open', { threadId: 't1', spec: SPEC });
    await c.cmd('attach', { ch: 't:t1', afterSeq: 0 });
    await turn(c, 't1', 'hello there', 'send-1');
    const ev = c.events().filter((e) => e.ch === 't:t1');
    const um = ev.find((e) => e.name === 'user_message')!;
    expect(um.args).toEqual({ messageId: 'send-1', text: 'hello there' });
    // The user message precedes everything the turn produced.
    expect(ev.findIndex((e) => e.name === 'user_message')).toBeLessThan(ev.findIndex((e) => e.name === 'onToken'));
    const am = ev.find((e) => e.name === 'onMessage')!;
    expect(am.messageId).toMatch(/^[0-9a-f-]{36}$/);
    // The same send again (a client retry under a new cmdId) is acknowledged but neither journaled nor run twice.
    const before = ev.length;
    expect((await c.cmd('session.send', { threadId: 't1', text: 'hello there', userMessageUuid: 'send-1' })).type).toBe('ack');
    await sleep(100);
    expect(c.events().filter((e) => e.ch === 't:t1')).toHaveLength(before);
    await c.close();

    // Durable across a restart: the key is rebuilt from the journal, so a replayed send still does not run.
    await td.daemon.stop();
    const td2 = await track({ enabled: true, grant: GRANT }, { dataDir: td.dataDir });
    const c2 = await TestClient.connect(td2.daemon.url, td2.adminToken);
    const attach = await c2.cmd('attach', { ch: 't:t1', afterSeq: 0 });
    await sleep(100);
    const replayed = c2.events().filter((e) => e.ch === 't:t1');
    expect(replayed.filter((e) => e.name === 'user_message')).toHaveLength(1);
    const seqBefore = attach.result.lastSeq;
    expect((await c2.cmd('session.send', { threadId: 't1', text: 'hello there', userMessageUuid: 'send-1' })).type).toBe('ack');
    await sleep(150);
    expect(td2.daemon.threads.journalFor('t1')!.lastSeq).toBe(seqBefore);
    await c2.close();
  }, 30_000);

  it('2. journals a notice (one per turn) instead of leaving the row to whichever client is attached', async () => {
    const td = await track({ enabled: true, grant: GRANT }, { hostToolGraceMs: 30, hostToolTimeoutMs: 500 });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    const tool = { name: 'read', description: 'read a doc', inputSchema: { type: 'object' }, requiresApproval: false, server: 'google-docs' };
    await c.cmd('session.open', { threadId: 'n1', spec: { ...SPEC, hostTools: [tool] } });
    await c.close(); // nobody holds the thread's seat: a host tool cannot be served
    const journal = td.daemon.threads.journalFor('n1')!;
    td.daemon.threads.send('n1', '/mcp google-docs read {}', 'a1');
    const entries = async () => (journal.replay(0) as { entries: Array<{ event: any }> }).entries.map((e) => e.event);
    for (let i = 0; i < 100 && !(await entries()).some((e) => e.name === 'onDone'); i++) await sleep(30);
    const ev = await entries();
    const unavailable = ev.filter((e) => e.name === 'tool.unavailable');
    const notices = ev.filter((e) => e.name === 'notice');
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0].args.noticed).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0].args).toMatchObject({ status: 'failed', text: expect.stringContaining('Host tools unavailable: google-docs/read') });
    expect(notices[0].args.messageId).toMatch(/^[0-9a-f-]{36}$/);
    // Next turn gets its own notice.
    td.daemon.threads.send('n1', '/mcp google-docs read {}', 'a2');
    for (let i = 0; i < 100 && (await entries()).filter((e) => e.name === 'onDone').length < 2; i++) await sleep(30);
    expect((await entries()).filter((e) => e.name === 'notice')).toHaveLength(2);
  }, 20_000);

  it('3. journals thread.meta; the daemon (not the client) decides which writes bump the review cursor', async () => {
    const td = await track({ enabled: true, grant: GRANT });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    await c.cmd('session.open', { threadId: 'm1', spec: SPEC });
    await c.cmd('attach', { ch: 't:m1', afterSeq: 0 });
    expect((await c.cmd('session.setModel', { threadId: 'm1', model: 'opus' })).type).toBe('ack');
    expect((await c.cmd('session.setPermissionMode', { threadId: 'm1', mode: 'acceptEdits' })).type).toBe('ack');
    expect((await c.cmd('thread.meta', { threadId: 'm1', field: 'goal', value: 'ship' })).type).toBe('ack');
    expect((await c.cmd('thread.meta', { threadId: 'm1', field: 'title', value: 'Renamed' })).type).toBe('ack');
    expect((await c.cmd('thread.meta', { threadId: 'm1', field: 'autoTitle', value: 'Auto' })).type).toBe('ack');
    expect((await c.cmd('thread.meta', { threadId: 'm1', field: 'autoSummary', value: 'Sum' })).type).toBe('ack');
    expect((await c.cmd('thread.meta', { threadId: 'm1', field: 'bogus', value: 1 })).type).toBe('err');
    await sleep(100);
    const metas = c.events().filter((e) => e.name === 'thread.meta').map((e) => [e.args.field, e.args.bumpsCursor]);
    expect(metas).toEqual([['model', true], ['permissionMode', true], ['goal', true], ['title', true], ['autoTitle', false], ['autoSummary', false]]);
    await c.close();
  });

  it('4. adopt fences on homeEpoch, seeds updatedAt, and the resync snapshot is projected from the whole journal', async () => {
    const td = await track({ enabled: true, grant: GRANT });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    const seedAt = Date.now() + 10_000_000;
    const a = await c.cmd('thread.adopt', { threadId: 'ad1', homeEpoch: 2, seed: { updatedAt: seedAt, projectId: 'p1', title: 'Adopted' } });
    expect(a.type).toBe('ack');
    expect(a.result).toMatchObject({ adopted: true, homeEpoch: 2 });
    expect((await c.cmd('thread.adopt', { threadId: 'ad1', homeEpoch: 2, seed: { updatedAt: 1 } })).result).toMatchObject({ adopted: false, homeEpoch: 2 });
    const stale = await c.cmd('thread.adopt', { threadId: 'ad1', homeEpoch: 1, seed: { updatedAt: 1 } });
    expect(stale).toMatchObject({ type: 'err', code: 'conflict' });
    const state = await c.cmd('coordination.state');
    expect(state.result.threads.find((t: any) => t.threadId === 'ad1')).toMatchObject({ homed: true, homeEpoch: 2, projectId: 'p1' });

    await c.cmd('session.open', { threadId: 'ad1', spec: SPEC });
    await c.cmd('attach', { ch: 't:ad1', afterSeq: 0 });
    await turn(c, 'ad1', 'hi', 'u1');
    // A client far behind (cursor ahead of the journal = it must rebuild) gets the projected snapshot with the resync.
    const late = await TestClient.connect(td.daemon.url, td.adminToken, {}, {});
    await late.cmd('attach', { ch: 't:ad1', afterSeq: 9_999, observe: true });
    const resync = await late.waitFor((f) => f.type === 'resync', 3000, 'resync');
    expect(resync.snapshot).toBeDefined();
    expect(resync.snapshot.updatedAt).toBe(seedAt);
    expect(resync.snapshot.homeEpoch).toBe(2);
    expect(resync.snapshot.messages.map((m: any) => [m.role, m.content])).toEqual([['user', 'hi'], ['assistant', 'echo: hi']]);
    expect(resync.snapshot.messages[0].id).toBe('u1');
    await Promise.all([c.close(), late.close()]);
  }, 30_000);

  it('5. never prunes the journal of a homed thread; others still age out', async () => {
    const td = await track({ enabled: true, grant: GRANT }, { journalLimits: { maxAgeMs: 150 } });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    await c.cmd('thread.adopt', { threadId: 'homed', homeEpoch: 1, seed: { updatedAt: 1 } });
    await c.cmd('session.open', { threadId: 'homed', spec: SPEC });
    await c.cmd('session.open', { threadId: 'plain', spec: SPEC });
    for (const id of ['homed', 'plain']) {
      await c.cmd('attach', { ch: `t:${id}`, afterSeq: 0 });
      await turn(c, id, 'old news', `u-${id}`);
    }
    await sleep(400);
    td.daemon.threads.compactAll();
    expect(td.daemon.threads.journalFor('homed')!.lowWater).toBe(0);
    expect(td.daemon.threads.journalFor('homed')!.pinned).toBe(true);
    expect(td.daemon.threads.journalFor('plain')!.lowWater).toBeGreaterThan(0);
    await c.close();
  }, 30_000);
});

describe('orchestrator with no client attached', () => {
  it('spawns workers through the daemon-local claude_threads server, within the grant', async () => {
    const td = await track({ enabled: true, grant: { ...GRANT, maxLiveChildren: 2 } });
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    await c.cmd('session.open', { threadId: 'orch', spec: SPEC });
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    expect(await turn(c, 'orch', '/mcp-list claude_threads', 'l1')).toMatch(/threads_create.*threads_get.*threads_list.*threads_send_message.*threads_wait/);
    // A client without the grant sees no tools at all.
    await c.cmd('session.open', { threadId: 'plain', spec: SPEC });
    await c.cmd('attach', { ch: 't:plain', afterSeq: 0 });
    expect(await turn(c, 'plain', '/mcp-list claude_threads', 'l2')).not.toContain('threads_create');
    await c.close(); // no client attached from here on

    const spawned = parseMcp(await (async () => {
      const k = await TestClient.connect(td.daemon.url, td.adminToken);
      await k.cmd('attach', { ch: 't:orch', afterSeq: td.daemon.threads.journalFor('orch')!.lastSeq });
      const t = await mcp(k, 'orch', 'threads_create', { prompt: 'worker task one', title: 'W1' }, 's1');
      await k.close();
      return t;
    })());
    expect(spawned.threadId).toMatch(/^w-/);
    const reg = td.daemon.coordination!.snapshot().threads;
    expect(reg.find((t) => t.threadId === spawned.threadId)).toMatchObject({ parentId: 'orch', depth: 1, role: 'worker', homed: true });
    // The worker ran to completion with nobody attached.
    for (let i = 0; i < 100 && td.daemon.coordination!.record(spawned.threadId)?.state === 'running'; i++) await sleep(50);
    expect(td.daemon.coordination!.record(spawned.threadId)).toMatchObject({ state: 'done', result: { status: 'done', text: 'echo: worker task one' } });
    expect(td.daemon.coordination!.record('orch')!.children).toEqual([spawned.threadId]);

    // A worker cannot spawn (depth), and the refusal is parked for a human.
    const w = td.daemon.coordination!;
    await expect(w.spawn(spawned.threadId, { prompt: 'nope' })).rejects.toThrow(/not an orchestrator/);
    expect(w.inbox().some((i) => i.threadId === spawned.threadId && i.kind === 'spawn_denied')).toBe(true);
    expect(readFileSync(join(td.dataDir, 'coordination', 'wal.ndjson'), 'utf8')).toContain(spawned.threadId);
    expect(readdirSync(join(td.dataDir, 'journal')).some((f) => f.startsWith(spawned.threadId))).toBe(true);
  }, 30_000);
});
