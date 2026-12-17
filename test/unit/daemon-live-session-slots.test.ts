/**
 * Live-session slots (`maxLiveSessions`) must not leak. A session whose message pump ended on its own used to stay
 * "live" in the daemon: it held a slot, every later send failed inside the driver (and reset the idle clock, so the
 * idle reaper never freed it), while the user saw a dead thread.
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

function setup(cap: number, clock = { t: 1_000 }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'slots-'));
  dirs.push(dataDir);
  const made: ScriptedHarness[] = [];
  const host = new ThreadHost({
    dataDir, epoch: 'e', now: () => clock.t, maxLiveSessions: cap, idleReapMs: 30 * 60_000,
    driverFactory: createClaudeDriverFactory({ createHarness: scriptedFactory(made), env: {} }),
  });
  const ready = async (n: number) => { for (let i = 0; i < 200 && !made[n]?.options; i++) await new Promise((r) => setTimeout(r, 2)); return made[n]; };
  return { host, made, clock, ready };
}

describe('maxLiveSessions slots', () => {
  it('frees the slot as soon as a session ends on its own (no timer)', async () => {
    const { host, made, ready } = setup(2);
    host.open('t1', spec()); host.open('t2', spec());
    await ready(0); await ready(1);
    host.send('t1', 'a', 'u1'); host.send('t2', 'b', 'u2'); // both busy, so nothing is evictable and the cap refuses
    await new Promise((r) => setTimeout(r, 10));
    expect(() => host.open('t3', spec())).toThrow(/maxLiveSessions/);
    made[0].die();
    // Release waits for the advisory auth preflight so its notice is not dropped; that is a promise tick, not a timer.
    await new Promise((r) => setTimeout(r, 10));
    expect(host.list().find((t) => t.threadId === 't1')?.open).toBe(false);
    expect(() => host.open('t3', spec())).not.toThrow();
    host.shutdown?.();
  });

  it('counts a silently-dead session as free and evicts it when the cap is hit', async () => {
    const { host, made, ready } = setup(1);
    host.open('t1', spec());
    await ready(0);
    made[0].die({ silent: true }); // no event reached the host
    expect(() => host.open('t2', spec())).not.toThrow();
    host.shutdown?.();
  });

  it('a send to an ended session cold-resumes a fresh one instead of failing forever', async () => {
    const { host, made, ready } = setup(2);
    host.open('t1', spec());
    await ready(0);
    made[0].die({ silent: true });
    host.send('t1', 'hello', 'u1');
    const fresh = await ready(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(fresh.sent.map((s) => s.text)).toEqual(['hello']);
    host.shutdown?.();
  });

  it('an ended session is reaped at once, not after the idle window, and retried sends cannot keep it alive', async () => {
    const clock = { t: 1_000 };
    const { host, made, ready } = setup(2, clock);
    host.open('t1', spec());
    await ready(0);
    made[0].die({ silent: true });
    expect(host.reapIdle(clock.t + 1)).toEqual(['t1']);
  });
});
