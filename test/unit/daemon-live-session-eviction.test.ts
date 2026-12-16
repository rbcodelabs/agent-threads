/**
 * At the `maxLiveSessions` cap a new session evicts the least-recently-used IDLE one instead of refusing, like
 * ThreadManager's LRU on the client. Eviction is a normal idle stop: the journal and native session survive and the
 * next send cold-resumes. A session with a running turn or a pending human request is never evicted.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createClaudeDriverFactory } from '../../daemon/claudeDriver';
import { ThreadHost } from '../../daemon/threadHost';
import { ScriptedHarness, scriptedFactory } from '../helpers/scriptedHarness';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const spec = () => ({ harness: 'claude', cwd: '/tmp', permissionMode: 'default', extraEnvRaw: '', model: 'haiku' }) as never;

function setup(cap: number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evict-'));
  dirs.push(dataDir);
  const clock = { t: 1_000 };
  const made: ScriptedHarness[] = [];
  const host = new ThreadHost({
    dataDir, epoch: 'e', now: () => clock.t, maxLiveSessions: cap, idleReapMs: 30 * 60_000,
    driverFactory: createClaudeDriverFactory({ createHarness: scriptedFactory(made), env: {} }),
  });
  const ready = async (n: number) => { for (let i = 0; i < 200 && !made[n]?.options; i++) await new Promise((r) => setTimeout(r, 2)); return made[n]; };
  const open = async (id: string, n: number) => { clock.t += 1_000; host.open(id, spec()); await ready(n); };
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const isOpen = (id: string) => host.list().find((t) => t.threadId === id)?.open;
  return { host, made, clock, open, isOpen, ready, tick };
}

describe('maxLiveSessions eviction', () => {
  it('evicts the least-recently-used idle session instead of refusing', async () => {
    const { host, made, open, isOpen } = setup(2);
    await open('t1', 0); await open('t2', 1);
    expect(() => host.open('t3', spec())).not.toThrow();
    expect(isOpen('t1')).toBe(false); // oldest activity
    expect(isOpen('t2')).toBe(true);
    expect(isOpen('t3')).toBe(true);
    expect(made[0].closed).toBe(true);
    host.shutdown?.();
  });

  it('recent activity protects a session: LRU follows last activity, not open order', async () => {
    const { host, made, clock, open, isOpen, ready, tick } = setup(2);
    await open('t1', 0); await open('t2', 1);
    clock.t += 5_000;
    host.send('t1', 'ping', 'u1'); await tick(); // t1 is now the most recently used
    await made[0].interrupt(); // its turn is over, so it is idle again
    host.open('t3', spec()); await ready(2);
    expect(isOpen('t2')).toBe(false);
    expect(isOpen('t1')).toBe(true);
    host.shutdown?.();
  });

  it('never evicts a session with a running turn, even the least recently used', async () => {
    const { host, made, open, isOpen, tick } = setup(2);
    await open('t1', 0); await open('t2', 1);
    host.send('t1', 'work', 'u1'); await tick(); // t1 running a turn
    expect(made[0].turnInFlight).toBe(true);
    host.open('t3', spec());
    expect(isOpen('t1')).toBe(true);
    expect(isOpen('t2')).toBe(false); // the idle one went instead
    host.shutdown?.();
  });

  it('never evicts a session waiting on a human, and refuses when nothing is evictable', async () => {
    const { host, made, open, isOpen, tick } = setup(2);
    await open('t1', 0); await open('t2', 1);
    host.send('t1', 'a', 'u1'); host.send('t2', 'b', 'u2'); await tick(); // both mid-turn
    expect(() => host.open('t3', spec())).toThrow(/maxLiveSessions/);
    expect(isOpen('t1')).toBe(true);
    expect(isOpen('t2')).toBe(true);
    expect(made.every((h) => !h.closed)).toBe(true);
    host.shutdown?.();
  });

  it('an evicted thread cold-resumes on its next send, evicting another idle one', async () => {
    const { host, made, open, ready, isOpen, tick } = setup(2);
    await open('t1', 0); await open('t2', 1);
    host.open('t3', spec()); await ready(2); // evicts t1
    expect(isOpen('t1')).toBe(false);
    host.send('t1', 'hello again', 'u9'); // evicts t2 (LRU idle), resumes t1
    const resumed = await ready(3); await tick();
    expect(resumed.sent.map((s) => s.text)).toEqual(['hello again']);
    expect(isOpen('t2')).toBe(false);
    host.shutdown?.();
  });

  it('does not evict anything while under the cap', async () => {
    const { host, made, open } = setup(3);
    await open('t1', 0); await open('t2', 1); await open('t3', 2);
    expect(made.every((h) => !h.closed)).toBe(true);
    host.shutdown?.();
  });
});
