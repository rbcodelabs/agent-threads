import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoordinationService, type CoordHostPort } from '../../daemon/coordination/service';
import { CoordinationStore } from '../../daemon/coordination/store';
import { parseCoordinationConfig, type CoordinationConfig, type RemoteSessionSpec } from '../../src/protocol';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'coord-svc-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const SPEC: RemoteSessionSpec = { harness: 'claude', cwd: '/w', permissionMode: 'default', extraEnvRaw: '', hostTools: [], resume: 'sess' };

function fakeHost() {
  const opened = new Map<string, RemoteSessionSpec>();
  const sent: Array<{ id: string; text: string }> = [];
  const running = new Set<string>();
  const port: CoordHostPort = {
    specOf: (id) => opened.get(id),
    open: (id, spec) => { opened.set(id, spec); },
    send: (id, text) => { sent.push({ id, text }); running.add(id); },
    isRunning: (id) => running.has(id),
    journalFor: () => null,
  };
  return { port, opened, sent, running };
}

function make(config: CoordinationConfig, t = { now: 1_000_000 }) {
  const host = fakeHost();
  const dir = tmp();
  const store = new CoordinationStore(dir);
  const svc = new CoordinationService({ store, config, host: host.port, now: () => t.now });
  return { svc, host, store, dir, t, reopen: () => new CoordinationService({ store: new CoordinationStore(dir), config, host: host.port, now: () => t.now }) };
}

const GRANT = (over: Record<string, unknown> = {}): CoordinationConfig =>
  parseCoordinationConfig({ enabled: true, grant: { orchestrators: ['orch'], maxDepth: 1, maxLiveChildren: 2, maxSpawnsPerMinute: 5, ...over } });

describe('role derivation', () => {
  it('only a root listed in the human-set grant is an orchestrator; the daemon, not the client, decides', () => {
    const { svc } = make(GRANT());
    svc.registerRoot('orch', SPEC);
    svc.registerRoot('plain', SPEC);
    expect(svc.roleOf('orch')).toBe('orchestrator');
    expect(svc.roleOf('plain')).toBe('thread');
    expect(svc.roleOf('unknown')).toBe('thread');
  });

  it('no grant means no agent authority, even for a thread that was an orchestrator before the grant was removed', () => {
    const a = make(GRANT());
    a.svc.registerRoot('orch', SPEC);
    const b = new CoordinationService({ store: new CoordinationStore(a.dir), config: { enabled: true }, host: a.host.port, now: () => 1 });
    expect(b.roleOf('orch')).toBe('thread');
    expect(b.toolsAllowed('orch')).toBe(false);
  });

  it('children are workers at maxDepth and orchestrators below it', async () => {
    const { svc } = make(GRANT({ maxDepth: 2 }));
    svc.registerRoot('orch', SPEC);
    const c = await svc.spawn('orch', { prompt: 'a' });
    expect(svc.roleOf(c.threadId)).toBe('orchestrator');
    const g = await svc.spawn(c.threadId, { prompt: 'b' });
    expect(svc.roleOf(g.threadId)).toBe('worker');
    await expect(svc.spawn(g.threadId, { prompt: 'c' })).rejects.toThrow(/not an orchestrator/);
  });
});

describe('spawn', () => {
  it('registers the child under its parent, inherits project and spec, drops the client-only parts, and sends the prompt', async () => {
    const { svc, host, store } = make(GRANT());
    svc.registerRoot('orch', SPEC, 'p1');
    const out = await svc.spawn('orch', { prompt: 'do it', title: 'W' });
    expect(store.state.threads.orch.children).toEqual([out.threadId]);
    expect(store.state.threads[out.threadId]).toMatchObject({ parentId: 'orch', depth: 1, projectId: 'p1', homed: true, state: 'running', title: 'W' });
    const spec = host.opened.get(out.threadId)!;
    expect(spec).toMatchObject({ harness: 'claude', cwd: '/w', permissionMode: 'default' });
    expect(spec.hostTools).toBeUndefined();
    expect(spec.resume).toBeUndefined();
    expect(host.sent).toEqual([{ id: out.threadId, text: 'do it' }]);
  });

  it('denies a spawn by a thread that is not an orchestrator, and parks it in the inbox', async () => {
    const { svc, store } = make(GRANT());
    svc.registerRoot('plain', SPEC);
    await expect(svc.spawn('plain', { prompt: 'x' })).rejects.toThrow(/not an orchestrator/);
    expect(store.state.inbox).toHaveLength(1);
    expect(store.state.inbox[0]).toMatchObject({ threadId: 'plain', kind: 'spawn_denied' });
  });

  it('denies a cross-project spawn', async () => {
    const { svc, store, host } = make(GRANT());
    svc.registerRoot('orch', SPEC, 'p1');
    await expect(svc.spawn('orch', { prompt: 'x', projectId: 'p2' })).rejects.toThrow(/cross-project/);
    await expect(svc.spawn('orch', { prompt: 'x', projectId: null })).rejects.toThrow(/cross-project/);
    expect(host.sent).toHaveLength(0);
    expect(store.state.inbox.map((i) => i.reason)).toEqual(['cross_project', 'cross_project']);
    await expect(svc.spawn('orch', { prompt: 'x', projectId: 'p1' })).resolves.toBeTruthy();
  });

  it('enforces depth', async () => {
    const { svc } = make(GRANT({ maxDepth: 1 }));
    svc.registerRoot('orch', SPEC);
    const c = await svc.spawn('orch', { prompt: 'a' });
    await expect(svc.spawn(c.threadId, { prompt: 'b' })).rejects.toThrow(/not an orchestrator/);
    const zero = make(GRANT({ maxDepth: 0 }));
    zero.svc.registerRoot('orch', SPEC);
    await expect(zero.svc.spawn('orch', { prompt: 'a' })).rejects.toThrow(/depth/);
  });

  it('enforces live children and frees a slot when a child finishes', async () => {
    const { svc } = make(GRANT({ maxLiveChildren: 2 }));
    svc.registerRoot('orch', SPEC);
    const a = await svc.spawn('orch', { prompt: 'a' });
    await svc.spawn('orch', { prompt: 'b' });
    await expect(svc.spawn('orch', { prompt: 'c' })).rejects.toThrow(/live children/);
    svc.observe(a.threadId, { name: 'onMessage', args: ['result A', []] });
    svc.observe(a.threadId, { name: 'onDone', args: ['s', 0, 1] });
    await expect(svc.spawn('orch', { prompt: 'c' })).resolves.toBeTruthy();
  });

  it('enforces the spawn rate over a sliding minute', async () => {
    const t = { now: 1_000_000 };
    const { svc } = make(GRANT({ maxSpawnsPerMinute: 2, maxLiveChildren: 99 }), t);
    svc.registerRoot('orch', SPEC);
    await svc.spawn('orch', { prompt: 'a' });
    await svc.spawn('orch', { prompt: 'b' });
    await expect(svc.spawn('orch', { prompt: 'c' })).rejects.toThrow(/rate/);
    t.now += 61_000;
    await expect(svc.spawn('orch', { prompt: 'c' })).resolves.toBeTruthy();
  });

  it('with no grant every spawn is denied (and parked)', async () => {
    const { svc, store } = make({ enabled: true });
    svc.registerRoot('orch', SPEC);
    await expect(svc.spawn('orch', { prompt: 'x' })).rejects.toThrow(/no grant/);
    expect(store.state.inbox[0].reason).toBe('no_grant');
  });

  it('with the plane disabled nothing is registered or spawned', async () => {
    const { svc, store } = make({ enabled: false });
    svc.registerRoot('orch', SPEC);
    expect(store.state.threads).toEqual({});
    await expect(svc.spawn('orch', { prompt: 'x' })).rejects.toThrow(/disabled/);
  });

  it('marks the child failed when the host cannot start it, and still reports the error', async () => {
    const { svc, host, store } = make(GRANT());
    svc.registerRoot('orch', SPEC);
    host.port.send = () => { throw new Error('boom'); };
    await expect(svc.spawn('orch', { prompt: 'x' })).rejects.toThrow(/boom/);
    const child = Object.values(store.state.threads).find((t) => t.parentId === 'orch')!;
    expect(child.state).toBe('failed');
    expect(child.result?.text).toMatch(/boom/);
  });
});

describe('observing turns and recovery', () => {
  it('records the last assistant text as the result and the end state', async () => {
    const { svc, store } = make(GRANT());
    svc.registerRoot('orch', SPEC);
    const a = await svc.spawn('orch', { prompt: 'a' });
    const b = await svc.spawn('orch', { prompt: 'b' });
    svc.observe(a.threadId, { name: 'onMessage', args: ['the answer', []] });
    svc.observe(a.threadId, { name: 'onDone', args: ['s', 0, 1] });
    svc.observe(b.threadId, { name: 'onError', args: [{ name: 'Error', message: 'bad' }] });
    expect(store.state.threads[a.threadId]).toMatchObject({ state: 'done', result: { status: 'done', text: 'the answer' } });
    expect(store.state.threads[b.threadId]).toMatchObject({ state: 'failed', result: { status: 'failed', text: 'bad' } });
  });

  it('a queued follow-up turn does not end the child', async () => {
    const { svc, store } = make(GRANT());
    svc.registerRoot('orch', SPEC);
    const a = await svc.spawn('orch', { prompt: 'a' });
    svc.observe(a.threadId, { name: 'onDone', args: ['s', 0, 1, { queuedTurnCount: 1 }] });
    expect(store.state.threads[a.threadId].state).toBe('running');
  });

  it('after a restart nothing is running: stale running children become interrupted, results and links survive', async () => {
    const m = make(GRANT());
    m.svc.registerRoot('orch', SPEC);
    const a = await m.svc.spawn('orch', { prompt: 'a' });
    const b = await m.svc.spawn('orch', { prompt: 'b' });
    m.svc.observe(a.threadId, { name: 'onMessage', args: ['kept', []] });
    m.svc.observe(a.threadId, { name: 'onDone', args: ['s', 0, 1] });
    const again = m.reopen();
    again.reconcileAfterRestart();
    const st = again.snapshot();
    expect(st.threads.find((t) => t.threadId === 'orch')!.children).toEqual([a.threadId, b.threadId]);
    expect(st.threads.find((t) => t.threadId === a.threadId)).toMatchObject({ state: 'done', result: { text: 'kept' } });
    expect(st.threads.find((t) => t.threadId === b.threadId)).toMatchObject({ state: 'interrupted', result: { status: 'interrupted' } });
  });
});

describe('adoption', () => {
  it('fences on homeEpoch: higher wins, equal is idempotent, lower is refused', () => {
    const { svc, store } = make(GRANT());
    expect(svc.adopt('t1', 2, { updatedAt: 50, projectId: 'p', title: 'T' })).toEqual({ adopted: true, homeEpoch: 2 });
    expect(svc.adopt('t1', 2, { updatedAt: 50 })).toEqual({ adopted: false, homeEpoch: 2 });
    expect(() => svc.adopt('t1', 1, { updatedAt: 9 })).toThrow(/homeEpoch/);
    expect(svc.adopt('t1', 3, { updatedAt: 60 })).toEqual({ adopted: true, homeEpoch: 3 });
    expect(store.state.threads.t1).toMatchObject({ homed: true, homeEpoch: 3, projectId: 'p', title: 'T' });
  });

  it('an adopted thread is homed, so its journal is retained', () => {
    const { svc } = make(GRANT());
    svc.adopt('t1', 1, { updatedAt: 1 });
    expect(svc.isHomed('t1')).toBe(true);
    expect(svc.isHomed('nobody')).toBe(false);
  });
});
