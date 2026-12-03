import { describe, expect, it, vi } from 'vitest';
import { DaemonCommandError } from '../../src/remote/DaemonClient';
import type { RemoteDaemonResolver } from '../../src/remote/DaemonRegistry';
import { createRemoteLimitsSource, describeLimitsReadOnly, type LimitsClient } from '../../src/remote/limits';
import { concurrentTurnsNote, concurrentTurnsWarning, describeRunning, parseConcurrentTurns } from '../../src/remote/daemonConfig';

const REPLY = { maxConcurrentTurns: 3, source: 'default', default: 3, turnsInFlight: 1, maxLiveSessions: 8, min: 1, max: 64 };
const CAPS = ['repos', 'limits.config'];

function everyday(opts: { reply?: unknown; error?: unknown; caps?: string[] | undefined } = {}) {
  const command = vi.fn(async (_type: string, _args: object) => {
    if (opts.error) throw opts.error;
    return (opts.reply ?? REPLY) as Record<string, unknown>;
  });
  const resolver = {
    clientFor: (id: string) => (id === 'gone' ? undefined : ({ command } as unknown as ReturnType<RemoteDaemonResolver['clientFor']>)),
    nameOf: (id: string) => id,
    capabilitiesOf: () => ('caps' in opts ? opts.caps : CAPS),
  } as RemoteDaemonResolver;
  return { resolver, command };
}

function adminClient(opts: { reply?: unknown; error?: unknown; caps?: string[] | null } = {}) {
  const command = vi.fn(async (_type: string, _args: object) => {
    if (opts.error) throw opts.error;
    return (opts.reply ?? { ...REPLY, maxConcurrentTurns: 6, source: 'file' }) as Record<string, unknown>;
  });
  const dispose = vi.fn();
  const client = { command, dispose, daemonInfo: opts.caps === null ? undefined : { capabilities: opts.caps ?? CAPS } } as unknown as LimitsClient;
  return { client, command, dispose };
}

describe('createRemoteLimitsSource.get', () => {
  it('asks limits.get on the everyday connection and returns the reply', async () => {
    const e = everyday();
    const r = await createRemoteLimitsSource(e.resolver).get('d');
    expect(r).toEqual({ ok: true, value: REPLY });
    expect(e.command).toHaveBeenCalledWith('limits.get', {}, expect.anything());
  });

  it('is "unsupported" without a call when the daemon does not advertise limits.config', async () => {
    const e = everyday({ caps: ['repos'] });
    const r = await createRemoteLimitsSource(e.resolver).get('d');
    expect(r).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(e.command).not.toHaveBeenCalled();
  });

  it('is "unsupported" when capabilities are not known yet and the daemon answers unknown_command', async () => {
    const e = everyday({ caps: undefined, error: new DaemonCommandError('unknown_command', 'limits.get is not supported') });
    expect(await createRemoteLimitsSource(e.resolver).get('d')).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('reports other failures as values, and an unknown daemon', async () => {
    expect(await createRemoteLimitsSource(everyday({ error: new DaemonCommandError('timeout', 'timed out') }).resolver).get('d')).toMatchObject({ ok: false, reason: 'error', detail: 'timed out' });
    expect(await createRemoteLimitsSource(everyday({ error: new Error('boom') }).resolver).get('d')).toMatchObject({ ok: false, reason: 'error', detail: 'boom' });
    expect(await createRemoteLimitsSource(everyday().resolver).get('gone')).toMatchObject({ ok: false, reason: 'error' });
  });

  it('rejects a malformed reply instead of showing garbage', async () => {
    const e = everyday({ reply: { maxConcurrentTurns: 'many' } });
    expect(await createRemoteLimitsSource(e.resolver).get('d')).toMatchObject({ ok: false, reason: 'error' });
  });
});

describe('createRemoteLimitsSource.set', () => {
  const setup = (admin: ReturnType<typeof adminClient>, token: string | null = 'atd_admin') => {
    const e = everyday();
    const createClient = vi.fn(() => admin.client);
    const source = createRemoteLimitsSource(e.resolver, { adminToken: () => token ?? undefined, createClient, warm: async () => {} });
    return { source, e, createClient };
  };

  it('uses a short-lived admin client, sends limits.set, and always disposes it', async () => {
    const admin = adminClient();
    const { source, e, createClient } = setup(admin);
    const r = await source.set('d', 6);
    expect(r).toMatchObject({ ok: true, value: { maxConcurrentTurns: 6, source: 'file' } });
    expect(createClient).toHaveBeenCalledWith('d', 'atd_admin');
    expect(admin.command).toHaveBeenCalledWith('limits.set', { maxConcurrentTurns: 6 }, expect.anything());
    expect(admin.dispose).toHaveBeenCalledTimes(1);
    expect(e.command).not.toHaveBeenCalled(); // never the everyday control connection
  });

  it('with no admin token stored: a clear message, no connection made, nothing sent', async () => {
    const admin = adminClient();
    const { source, createClient } = setup(admin, null);
    expect(source.canSet('d')).toBe(false);
    const r = await source.set('d', 6);
    expect(r).toMatchObject({ ok: false, reason: 'no-admin-token' });
    expect((r as { detail: string }).detail).toMatch(/admin token/i);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('reports canSet true when an admin token exists', () => {
    expect(setup(adminClient()).source.canSet('d')).toBe(true);
  });

  it('refuses an out-of-range value before connecting', async () => {
    const admin = adminClient();
    const { source, createClient } = setup(admin);
    for (const n of [0, 65, 2.5]) expect(await source.set('d', n)).toMatchObject({ ok: false, reason: 'error' });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('too-old daemon (no capability): unsupported, nothing written, client disposed', async () => {
    const admin = adminClient({ caps: ['repos'] });
    const { source } = setup(admin);
    expect(await source.set('d', 6)).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(admin.command).not.toHaveBeenCalled();
    expect(admin.dispose).toHaveBeenCalled();
  });

  it('daemon unreachable (no info after warm-up): an error value, client disposed', async () => {
    const admin = adminClient({ caps: null });
    const { source } = setup(admin);
    expect(await source.set('d', 6)).toMatchObject({ ok: false, reason: 'error' });
    expect(admin.dispose).toHaveBeenCalled();
  });

  it('forbidden (token is not really admin) and daemon-side failures become values', async () => {
    const forbidden = adminClient({ error: new DaemonCommandError('forbidden', 'needs admin') });
    expect(await setup(forbidden).source.set('d', 6)).toMatchObject({ ok: false, reason: 'forbidden' });
    expect(forbidden.dispose).toHaveBeenCalled();
    const failed = adminClient({ error: new DaemonCommandError('internal', 'config.json could not be saved') });
    expect(await setup(failed).source.set('d', 6)).toMatchObject({ ok: false, reason: 'error', detail: 'config.json could not be saved' });
  });

  it('a source built without admin dependencies cannot set', async () => {
    const source = createRemoteLimitsSource(everyday().resolver);
    expect(source.canSet('d')).toBe(false);
    expect(await source.set('d', 4)).toMatchObject({ ok: false, reason: 'no-admin-token' });
  });
});

describe('parseConcurrentTurns', () => {
  it('accepts whole numbers 1..64, trimmed', () => {
    expect(parseConcurrentTurns(' 5 ')).toEqual({ ok: true, value: 5 });
    expect(parseConcurrentTurns('1')).toEqual({ ok: true, value: 1 });
    expect(parseConcurrentTurns('64')).toEqual({ ok: true, value: 64 });
  });
  it('rejects empty, zero, fractions, negatives, too large and junk, with a message', () => {
    for (const bad of ['', '  ', '0', '65', '-1', '2.5', 'abc', '1e1', '3x']) {
      const r = parseConcurrentTurns(bad);
      expect(r, bad).toMatchObject({ ok: false });
      expect((r as { reason: string }).reason).toMatch(/1.*64/);
    }
  });
});

describe('concurrentTurnsWarning', () => {
  it('warns only when the value exceeds the live-session limit, naming both numbers', () => {
    expect(concurrentTurnsWarning(8, 8)).toBeUndefined();
    expect(concurrentTurnsWarning(3, 8)).toBeUndefined();
    const w = concurrentTurnsWarning(12, 8)!;
    expect(w).toMatch(/12/);
    expect(w).toMatch(/8/);
    expect(w).toMatch(/live sessions/i);
  });
  it('says nothing when the live-session limit is unknown', () => {
    expect(concurrentTurnsWarning(50, undefined)).toBeUndefined();
  });
});

describe('concurrentTurnsNote', () => {
  it('is empty for default and file sources', () => {
    expect(concurrentTurnsNote({ source: 'default' })).toBeUndefined();
    expect(concurrentTurnsNote({ source: 'file' })).toBeUndefined();
  });
  it('explains that a restart reverts when a flag or env var supplies the value', () => {
    expect(concurrentTurnsNote({ source: 'flag' })).toMatch(/--max-turns.*restart/i);
    expect(concurrentTurnsNote({ source: 'env' })).toMatch(/AGENT_THREADS_MAX_CONCURRENT_TURNS.*restart/);
  });
});

describe('describeRunning', () => {
  it('says how many are running now', () => {
    expect(describeRunning(0)).toBe('0 running now');
    expect(describeRunning(2)).toBe('2 running now');
  });
});

describe('describeLimitsReadOnly (the managed local daemon, where the admin token never leaves the container)', () => {
  it('shows the value, its source and the live count, and says where it is changed', () => {
    const text = describeLimitsReadOnly({ ok: true, value: { ...REPLY, turnsInFlight: 2 } as never });
    expect(text).toMatch(/^3 concurrent turns/);
    expect(text).toMatch(/2 running now/);
    expect(text).toMatch(/default/);
    expect(text).toMatch(/inside the container/i);
  });
  it('names a flag/env source', () => {
    expect(describeLimitsReadOnly({ ok: true, value: { ...REPLY, source: 'env' } as never })).toMatch(/environment/i);
  });
  it('says it is unavailable (not an error dump) when the daemon cannot be asked or is too old', () => {
    expect(describeLimitsReadOnly({ ok: false, reason: 'error', detail: 'boom' })).toMatch(/not available/i);
    expect(describeLimitsReadOnly({ ok: false, reason: 'unsupported', detail: 'x' })).toMatch(/too old/i);
  });
});
