/**
 * `limits.get` / `limits.set`: read and change the daemon's concurrent-turn cap over the wire, live, with persistence.
 * Real sockets against the scripted fake harness (`/hang` holds a turn open).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SPEC, TestClient, startTestDaemon, type TestDaemon } from '../helpers/daemonTestClient';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const track = async (opts?: Parameters<typeof startTestDaemon>[0]): Promise<TestDaemon> => {
  const td = await startTestDaemon(opts);
  cleanups.push(() => td.cleanup());
  return td;
};
const connect = async (td: TestDaemon, token = td.adminToken): Promise<TestClient> => {
  const c = await TestClient.connect(td.daemon.url, token);
  cleanups.push(() => c.close().catch(() => {}));
  return c;
};
const configFile = (td: TestDaemon): Record<string, unknown> => JSON.parse(readFileSync(join(td.dataDir, 'config.json'), 'utf8'));

describe('limits.get', () => {
  it('is advertised and answers a read-scope token with the cap, its source, the default and the live count', async () => {
    const td = await track({ config: { maxLiveSessions: 8 } });
    const reader = await connect(td, td.daemon.tokens.create('r', 'read').token);
    expect(reader.frames.find((f) => f.type === 'welcome')?.capabilities ?? []).toContain('limits.config');
    const r = await reader.cmd('limits.get');
    expect(r).toMatchObject({ type: 'ack', result: { maxConcurrentTurns: 3, source: 'default', default: 3, turnsInFlight: 0, maxLiveSessions: 8, min: 1, max: 64 } });
    expect(r.result).not.toHaveProperty('persistedButOverridden', true);
  });

  it('counts turns running right now', async () => {
    const td = await track();
    const c = await connect(td);
    await c.cmd('session.open', { threadId: 'a', spec: SPEC });
    await c.cmd('session.send', { threadId: 'a', text: '/hang', userMessageUuid: 'u1' });
    expect((await c.cmd('limits.get')).result).toMatchObject({ turnsInFlight: 1 });
  });
});

describe('limits.set', () => {
  it('raising the cap applies live (a refused send is admitted without a restart) and is saved to config.json', async () => {
    const td = await track({ config: { maxConcurrentTurns: 1 } });
    const c = await connect(td);
    await c.cmd('session.open', { threadId: 'a', spec: SPEC });
    await c.cmd('session.open', { threadId: 'b', spec: SPEC });
    expect((await c.cmd('session.send', { threadId: 'a', text: '/hang', userMessageUuid: 'u1' })).type).toBe('ack');
    expect(await c.cmd('session.send', { threadId: 'b', text: 'hi', userMessageUuid: 'u2' })).toMatchObject({ type: 'err', code: 'conflict', retryable: true });

    const set = await c.cmd('limits.set', { maxConcurrentTurns: 2 });
    expect(set).toMatchObject({ type: 'ack', result: { maxConcurrentTurns: 2, turnsInFlight: 1, source: 'flag' } });
    expect(set.result.persistedButOverridden).toBe(true); // this daemon was started with the cap as a flag
    expect(configFile(td).maxConcurrentTurns).toBe(2);

    expect((await c.cmd('session.send', { threadId: 'b', text: 'hi', userMessageUuid: 'u3' })).type).toBe('ack');
    expect((await c.cmd('limits.get')).result).toMatchObject({ maxConcurrentTurns: 2 });
  });

  it('with no flag or env override the reply says the file now supplies the value, and nothing is "overridden"', async () => {
    const td = await track();
    const c = await connect(td);
    const set = await c.cmd('limits.set', { maxConcurrentTurns: 5 });
    expect(set).toMatchObject({ type: 'ack', result: { maxConcurrentTurns: 5, source: 'file', default: 3 } });
    expect(set.result.persistedButOverridden).toBeFalsy();
    expect(configFile(td).maxConcurrentTurns).toBe(5);
    expect((await c.cmd('limits.get')).result).toMatchObject({ maxConcurrentTurns: 5, source: 'file' });
  });

  it('lowering below what is running never kills a turn: it only refuses new sends until they drain', async () => {
    const td = await track({ config: { maxConcurrentTurns: 3 } });
    const c = await connect(td);
    for (const id of ['a', 'b', 'c']) await c.cmd('session.open', { threadId: id, spec: SPEC });
    await c.cmd('attach', { ch: 't:a', afterSeq: 0 });
    for (const id of ['a', 'b']) expect((await c.cmd('session.send', { threadId: id, text: '/hang', userMessageUuid: `u-${id}` })).type).toBe('ack');
    expect((await c.cmd('limits.set', { maxConcurrentTurns: 1 })).result).toMatchObject({ maxConcurrentTurns: 1, turnsInFlight: 2 });
    // Both turns are still running; a third is refused (retryable), not queued.
    expect((await c.cmd('limits.get')).result).toMatchObject({ turnsInFlight: 2 });
    expect(await c.cmd('session.send', { threadId: 'c', text: 'hi', userMessageUuid: 'u-c' })).toMatchObject({ type: 'err', code: 'conflict', retryable: true });
    // Drained below the cap: admitted again.
    await c.cmd('session.interrupt', { threadId: 'a' });
    await c.cmd('session.interrupt', { threadId: 'b' });
    expect((await c.cmd('session.send', { threadId: 'c', text: 'hi', userMessageUuid: 'u-c2' })).type).toBe('ack');
  });

  it('is admin-only: read and control tokens are forbidden, and nothing changes', async () => {
    const td = await track();
    for (const scope of ['read', 'control'] as const) {
      const c = await connect(td, td.daemon.tokens.create(`low-${scope}`, scope).token);
      expect(await c.cmd('limits.set', { maxConcurrentTurns: 9 })).toMatchObject({ type: 'err', code: 'forbidden' });
    }
    const admin = await connect(td);
    expect((await admin.cmd('limits.get')).result).toMatchObject({ maxConcurrentTurns: 3 });
  });

  it('refuses a value outside 1..64 or not a whole number with bad_frame, changing nothing', async () => {
    const td = await track();
    const c = await connect(td);
    for (const bad of [0, -2, 65, 2.5, '3', null]) {
      expect(await c.cmd('limits.set', { maxConcurrentTurns: bad }), String(bad)).toMatchObject({ type: 'err', code: 'bad_frame' });
    }
    expect(await c.cmd('limits.set', {})).toMatchObject({ type: 'err', code: 'bad_frame' });
    expect((await c.cmd('limits.get')).result).toMatchObject({ maxConcurrentTurns: 3 });
    expect(configFile(td)).not.toHaveProperty('maxConcurrentTurns');
  });

  it('persists first: when config.json cannot be written the cap is NOT changed and the error says so', async () => {
    const td = await track();
    const c = await connect(td);
    // A directory where the file should be: reading or replacing it fails.
    rmSync(join(td.dataDir, 'config.json'));
    mkdirSync(join(td.dataDir, 'config.json'));
    const r = await c.cmd('limits.set', { maxConcurrentTurns: 6 });
    expect(r.type).toBe('err');
    expect(r.code).not.toBe('forbidden');
    expect(r.message).toMatch(/config\.json|not saved|saved/i);
    expect((await c.cmd('limits.get')).result).toMatchObject({ maxConcurrentTurns: 3 });
  });

  it('audits who changed it, from and to, and nothing else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'limits-audit-'));
    try {
      const td = await startTestDaemon({ dataDir: dir, audit: { flushMs: 10 } });
      const c = await TestClient.connect(td.daemon.url, td.adminToken);
      await c.cmd('limits.set', { maxConcurrentTurns: 4 });
      await c.close();
      await td.daemon.stop();
      const lines = readFileSync(join(dir, 'audit.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const rec = lines.find((l) => l.event === 'limits_set');
      expect(rec).toMatchObject({ event: 'limits_set', from: 3, to: 4 });
      expect(typeof rec.tokenId).toBe('string');
      expect(Object.keys(rec).sort()).toEqual(['event', 'from', 'to', 'tokenId', 'ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the new cap survives a restart (config.json is what the next process reads)', async () => {
    const td = await track();
    const c = await connect(td);
    await c.cmd('limits.set', { maxConcurrentTurns: 6 });
    const dataDir = td.dataDir;
    const { resolveConfig } = await import('../../daemon/config');
    expect(resolveConfig({ flags: { dataDir }, env: {} })).toMatchObject({ maxConcurrentTurns: 6, maxConcurrentTurnsSource: 'file' });
  });
});
