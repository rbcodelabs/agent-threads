import { describe, it, expect, vi } from 'vitest';
import {
  KNOWN_PROGRESS_LABELS,
  appendDetailLine,
  buildStageRows,
  canOfferLocalDaemon,
  friendlyProgress,
  isLocalDaemonReady,
  priorityWithLocalDaemonFirst,
  runGuidedSetup,
  stageOfLabel,
  type GuidedSetupDeps,
} from '../../src/localDaemon/setupFlow';
import { ACTION_LABEL } from '../../src/localDaemon/controller';
import { LOCAL_DAEMON_ID } from '../../src/localDaemon/spec';
import type { RemoteDaemonConfig } from '../../src/types';
import type { LocalDaemonStatus } from '../../src/localDaemon/assess';

const handlers = { onProgress: () => undefined, onUrl: () => undefined, onCodePrompt: async () => null };
const daemon = (id: string): RemoteDaemonConfig => ({ id, name: id, url: 'ws://x', tokenSecretName: 't' }) as RemoteDaemonConfig;

describe('progress labels', () => {
  it('every controller action label maps to a stage', () => {
    for (const label of Object.values(ACTION_LABEL)) expect(stageOfLabel(label), label).not.toBeNull();
    expect([...KNOWN_PROGRESS_LABELS].sort()).toEqual([...new Set(Object.values(ACTION_LABEL))].sort());
  });
  it('formats a headline without raw output', () => {
    expect(friendlyProgress({ label: 'Downloading the daemon image', percent: 40 })).toBe('Downloading the daemon image (40%)');
    expect(friendlyProgress({ label: 'Starting the daemon' })).toBe('Starting the daemon');
  });
});

describe('buildStageRows', () => {
  const states = (s: LocalDaemonStatus | undefined, o = {}) => buildStageRows(s, o).map((r) => r.state);
  it('nothing done before set up', () => expect(states('not-set-up')).toEqual(['pending', 'pending', 'pending', 'pending']));
  it('marks the active stage', () => expect(states('not-set-up', { current: 'daemon' })).toEqual(['pending', 'active', 'pending', 'pending']));
  it('needs-sign-in leaves sign-in as the next step', () => expect(states('needs-sign-in')).toEqual(['done', 'done', 'pending', 'pending']));
  it('running is all done', () => expect(states('running')).toEqual(['done', 'done', 'done', 'done']));
});

describe('offer / ready', () => {
  it('does not offer on unsupported or conflicting machines', () => {
    expect(canOfferLocalDaemon('unsupported')).toBe(false);
    expect(canOfferLocalDaemon('conflict')).toBe(false);
    expect(canOfferLocalDaemon('not-set-up')).toBe(true);
    expect(canOfferLocalDaemon(undefined)).toBe(false);
    expect(isLocalDaemonReady('running')).toBe(true);
    expect(isLocalDaemonReady('needs-sign-in')).toBe(false);
  });
});

describe('appendDetailLine', () => {
  it('drops blanks and immediate repeats, and caps length', () => {
    expect(appendDetailLine(['a'], '  ')).toEqual(['a']);
    expect(appendDetailLine(['a'], 'a')).toEqual(['a']);
    expect(appendDetailLine(['a'], 'b')).toEqual(['a', 'b']);
    expect(appendDetailLine(['a', 'b'], 'c', 2)).toEqual(['b', 'c']);
  });
});

const fakeDeps = (statuses: LocalDaemonStatus[], signIn: GuidedSetupDeps['signIn'] = async () => ({ ok: true })): GuidedSetupDeps => {
  const queue = [...statuses];
  return {
    setUp: vi.fn(async () => undefined),
    signIn: vi.fn(signIn),
    snapshot: vi.fn(async () => ({ assessment: { status: queue.shift() ?? 'running' } }) as never),
  };
};

describe('runGuidedSetup', () => {
  it('skips sign-in when already signed in', async () => {
    const deps = fakeDeps(['running']);
    expect(await runGuidedSetup(deps, { signIn: handlers })).toEqual({ ok: true });
    expect(deps.signIn).not.toHaveBeenCalled();
  });
  it('signs in when needed, then verifies running', async () => {
    const deps = fakeDeps(['needs-sign-in', 'running']);
    expect(await runGuidedSetup(deps, { signIn: handlers })).toEqual({ ok: true });
    expect(deps.signIn).toHaveBeenCalledOnce();
  });
  it('reports a sign-in failure against the sign-in stage', async () => {
    const deps = fakeDeps(['needs-sign-in'], async () => ({ ok: false, error: 'denied' }));
    expect(await runGuidedSetup(deps, { signIn: handlers })).toEqual({ ok: false, error: 'denied', stage: 'sign-in' });
  });
  it('turns a thrown setup error into a result on the stage last reported', async () => {
    const deps = fakeDeps([]);
    deps.setUp = async (opts) => { opts.onProgress?.({ kind: 'setup', label: 'Starting the daemon' }); throw new Error('boom'); };
    expect(await runGuidedSetup(deps, { signIn: handlers })).toEqual({ ok: false, error: 'boom', stage: 'daemon' });
  });
  it('fails if the daemon still is not running after setup', async () => {
    const res = await runGuidedSetup(fakeDeps(['degraded']), { signIn: handlers });
    expect(res).toMatchObject({ ok: false, stage: 'daemon' });
  });
});

describe('priorityWithLocalDaemonFirst', () => {
  it('puts the local daemon first for a user who never chose', () => {
    expect(priorityWithLocalDaemonFirst(undefined, [daemon('other'), daemon(LOCAL_DAEMON_ID)], false)).toEqual([LOCAL_DAEMON_ID, ':local', 'other']);
  });
  it('leaves an explicit choice alone, even one that omits the daemon', () => {
    expect(priorityWithLocalDaemonFirst([':local'], [daemon(LOCAL_DAEMON_ID)], false)).toBeNull();
  });
  it('does nothing when the daemon is not registered', () => {
    expect(priorityWithLocalDaemonFirst(undefined, [daemon('other')], false)).toBeNull();
  });
});
