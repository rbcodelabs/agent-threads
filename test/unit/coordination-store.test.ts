import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoordinationStore, emptyCoordState } from '../../daemon/coordination/store';
import type { CoordinationThread } from '../../src/protocol';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'coord-store-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const thread = (threadId: string, over: Partial<CoordinationThread> = {}): CoordinationThread => ({
  threadId, role: 'thread', parentId: null, depth: 0, projectId: null, homed: false, homeEpoch: 0, createdAt: 1, state: 'idle', children: [], ...over,
});

describe('CoordinationStore', () => {
  it('starts empty', () => {
    expect(new CoordinationStore(tmp()).state).toEqual(emptyCoordState());
  });

  it('survives a reopen from the WAL alone (no clean shutdown)', () => {
    const dir = tmp();
    const a = new CoordinationStore(dir);
    a.apply({ t: 'thread.put', thread: thread('root', { role: 'orchestrator', homed: true }) });
    a.apply({ t: 'thread.put', thread: thread('w1', { role: 'worker', parentId: 'root', depth: 1, state: 'running' }) });
    a.apply({ t: 'thread.patch', threadId: 'w1', patch: { state: 'done', result: { status: 'done', text: 'ok', at: 5 } } });
    // no close(): simulate kill -9
    const b = new CoordinationStore(dir);
    expect(b.state.threads.root.children).toEqual(['w1']);
    expect(b.state.threads.w1).toMatchObject({ parentId: 'root', state: 'done', result: { text: 'ok' } });
  });

  it('snapshots every N ops, truncates the WAL, and reopens from snapshot + tail', () => {
    const dir = tmp();
    const a = new CoordinationStore(dir, { snapshotEvery: 3 });
    for (let i = 0; i < 7; i++) a.apply({ t: 'thread.put', thread: thread(`t${i}`) });
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(true);
    expect(readFileSync(join(dir, 'wal.ndjson'), 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(1);
    const b = new CoordinationStore(dir, { snapshotEvery: 3 });
    expect(Object.keys(b.state.threads).sort()).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6']);
  });

  it('a crash between the snapshot write and the WAL truncate does not double-apply', () => {
    const dir = tmp();
    const a = new CoordinationStore(dir, { snapshotEvery: 1000 });
    a.apply({ t: 'thread.put', thread: thread('p') });
    a.apply({ t: 'thread.put', thread: thread('c', { parentId: 'p', depth: 1 }) });
    a.snapshotNow();
    const wal = readFileSync(join(dir, 'wal.ndjson'), 'utf8');
    // restore the pre-truncate WAL: the snapshot already covers it
    writeFileSync(join(dir, 'wal.ndjson'), wal || `${JSON.stringify({ n: 1, op: { t: 'thread.put', thread: thread('p') } })}\n`);
    const b = new CoordinationStore(dir);
    expect(b.state.threads.p.children).toEqual(['c']);
  });

  it('drops a torn final WAL line and keeps what came before', () => {
    const dir = tmp();
    const a = new CoordinationStore(dir);
    a.apply({ t: 'thread.put', thread: thread('ok') });
    appendFileSync(join(dir, 'wal.ndjson'), '{"n":2,"op":{"t":"thread.put","thread":{"threadId":"to');
    const b = new CoordinationStore(dir);
    expect(Object.keys(b.state.threads)).toEqual(['ok']);
    b.apply({ t: 'thread.put', thread: thread('after') });
    expect(Object.keys(new CoordinationStore(dir).state.threads).sort()).toEqual(['after', 'ok']);
  });

  it('records inbox items and spawn stamps, and prunes old stamps', () => {
    const dir = tmp();
    const a = new CoordinationStore(dir);
    a.apply({ t: 'spawn', parentId: 'root', at: 1_000 });
    a.apply({ t: 'spawn', parentId: 'root', at: 1_000 + 2 * 3_600_000 });
    a.apply({ t: 'inbox.add', item: { id: 'i1', at: 5, threadId: 'root', kind: 'spawn_denied', reason: 'depth', detail: {} } });
    const b = new CoordinationStore(dir);
    expect(b.state.spawns.map((s) => s.at)).toEqual([1_000 + 2 * 3_600_000]);
    expect(b.state.inbox).toHaveLength(1);
    b.apply({ t: 'inbox.resolve', id: 'i1' });
    expect(new CoordinationStore(dir).state.inbox[0].resolved).toBe(true);
  });

  it('refuses to apply an op to a thread that is not registered', () => {
    const a = new CoordinationStore(tmp());
    expect(() => a.apply({ t: 'thread.patch', threadId: 'ghost', patch: { state: 'done' } })).toThrow(/ghost/);
  });
});
