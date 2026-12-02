import { describe, expect, it } from 'vitest';
import type { RemoteDaemonConfig } from '../../src/types';
import type { ConnectionStatus } from '../../src/remote/DaemonClient';
import {
  RUN_ON_LOCAL_TARGET,
  connectionStatusToRemoteConnection,
  excludeRunOnPriority,
  includeRunOnPriority,
  moveRunOnPriority,
  normalizeRunOnPriority,
  pruneRunOnPriority,
  resolveDefaultRunOn,
} from '../../src/remote/runOn';

const DAEMON_A: RemoteDaemonConfig = {
  id: 'box-a',
  name: 'Homelab',
  url: 'wss://box-a.ts.net',
  tokenSecretName: 'tok-a',
  defaultCwdRoot: '/srv/a',
};

const DAEMON_B: RemoteDaemonConfig = {
  id: 'box-b',
  name: 'Cloud',
  url: 'wss://box-b.ts.net',
  tokenSecretName: 'tok-b',
  defaultCwdRoot: '/srv/b',
};

describe('connectionStatusToRemoteConnection', () => {
  it('maps connected, unreachable/error states, and pending states', () => {
    expect(connectionStatusToRemoteConnection('connected')).toBe('connected');
    for (const s of ['unreachable', 'unauthorized', 'incompatible', 'closed'] as ConnectionStatus[]) {
      expect(connectionStatusToRemoteConnection(s)).toBe('unreachable');
    }
    for (const s of [undefined, 'idle', 'connecting', 'reconnecting'] as Array<ConnectionStatus | undefined>) {
      expect(connectionStatusToRemoteConnection(s)).toBe('pending');
    }
  });
});

describe('normalizeRunOnPriority', () => {
  it('returns default universe with no exclusions when priority is undefined', () => {
    expect(normalizeRunOnPriority(undefined, [DAEMON_A, DAEMON_B], false)).toEqual({
      active: [RUN_ON_LOCAL_TARGET, 'box-a', 'box-b'],
      excluded: [],
    });
    expect(normalizeRunOnPriority(undefined, [DAEMON_A, DAEMON_B], true)).toEqual({
      active: ['box-a', 'box-b'],
      excluded: [],
    });
  });

  it('preserves order, deduplicates, drops unknown targets, and collects excluded targets', () => {
    expect(normalizeRunOnPriority(['box-b', 'stale', 'box-b', RUN_ON_LOCAL_TARGET], [DAEMON_A, DAEMON_B], false)).toEqual({
      active: ['box-b', RUN_ON_LOCAL_TARGET],
      excluded: ['box-a'],
    });
  });

  it('drops :local on mobile even when present in configured priority', () => {
    expect(normalizeRunOnPriority([RUN_ON_LOCAL_TARGET, 'box-a'], [DAEMON_A, DAEMON_B], true)).toEqual({
      active: ['box-a'],
      excluded: ['box-b'],
    });
  });
});

describe('priority list mutation helpers', () => {
  it('moves entries up and down without mutating input and ignores out-of-bounds moves', () => {
    const start = ['box-a', RUN_ON_LOCAL_TARGET, 'box-b'];
    expect(moveRunOnPriority(start, 1, -1)).toEqual([RUN_ON_LOCAL_TARGET, 'box-a', 'box-b']);
    expect(moveRunOnPriority(start, 1, 1)).toEqual(['box-a', 'box-b', RUN_ON_LOCAL_TARGET]);
    expect(moveRunOnPriority(start, 0, -1)).toEqual(start);
    expect(moveRunOnPriority(start, 2, 1)).toEqual(start);
    expect(moveRunOnPriority(start, -1, 1)).toEqual(start);
    expect(start).toEqual(['box-a', RUN_ON_LOCAL_TARGET, 'box-b']);
  });

  it('excludes targets while keeping at least one active target', () => {
    expect(excludeRunOnPriority(['box-a', RUN_ON_LOCAL_TARGET], RUN_ON_LOCAL_TARGET)).toEqual(['box-a']);
    expect(excludeRunOnPriority(['box-a'], 'box-a')).toEqual(['box-a']);
    expect(excludeRunOnPriority(['box-a', 'box-b'], 'missing')).toEqual(['box-a', 'box-b']);
  });

  it('includes targets once without duplicating', () => {
    expect(includeRunOnPriority(['box-a'], RUN_ON_LOCAL_TARGET)).toEqual(['box-a', RUN_ON_LOCAL_TARGET]);
    expect(includeRunOnPriority(['box-a'], 'box-a')).toEqual(['box-a']);
  });

  it('prunes removed daemon ids while preserving undefined', () => {
    expect(pruneRunOnPriority(undefined, 'box-a')).toBeUndefined();
    expect(pruneRunOnPriority(['box-a', RUN_ON_LOCAL_TARGET, 'box-b'], 'box-a')).toEqual([RUN_ON_LOCAL_TARGET, 'box-b']);
  });
});

describe('resolveDefaultRunOn', () => {
  const daemons = [DAEMON_A, DAEMON_B];

  it('returns local with no pending daemons when priority is undefined', () => {
    expect(resolveDefaultRunOn({
      priority: undefined,
      daemons,
      getStatus: () => 'connected',
    })).toEqual({ daemonId: undefined, pendingDaemonIds: [] });
  });

  it('returns local immediately when :local is first in priority', () => {
    expect(resolveDefaultRunOn({
      priority: [RUN_ON_LOCAL_TARGET, 'box-a'],
      daemons,
      getStatus: () => 'connected',
    })).toEqual({ daemonId: undefined, pendingDaemonIds: [] });
  });

  it('picks the first connected daemon in priority order', () => {
    const statuses: Record<string, ConnectionStatus> = { 'box-a': 'unreachable', 'box-b': 'connected' };
    expect(resolveDefaultRunOn({
      priority: ['box-a', 'box-b', RUN_ON_LOCAL_TARGET],
      daemons,
      getStatus: (id) => statuses[id],
    })).toEqual({ daemonId: 'box-b', pendingDaemonIds: [] });
  });

  it('optimistically selects warming daemons (undefined, idle, connecting) and records them as pending', () => {
    for (const status of [undefined, 'idle', 'connecting'] as Array<ConnectionStatus | undefined>) {
      expect(resolveDefaultRunOn({
        priority: ['box-a', RUN_ON_LOCAL_TARGET],
        daemons,
        getStatus: () => status,
      })).toEqual({ daemonId: 'box-a', pendingDaemonIds: ['box-a'] });
    }
  });

  it('skips reconnecting, unreachable, unauthorized, incompatible, and closed daemons and falls back to :local', () => {
    for (const status of ['reconnecting', 'unreachable', 'unauthorized', 'incompatible', 'closed'] as ConnectionStatus[]) {
      expect(resolveDefaultRunOn({
        priority: ['box-a', RUN_ON_LOCAL_TARGET],
        daemons,
        getStatus: () => status,
      })).toEqual({ daemonId: undefined, pendingDaemonIds: [] });
    }
  });

  it('never silently falls back to :local when :local was excluded and all daemons are unreachable', () => {
    expect(resolveDefaultRunOn({
      priority: ['box-a', 'box-b'],
      daemons,
      getStatus: () => 'unreachable',
    })).toEqual({ daemonId: 'box-a', pendingDaemonIds: [] });
  });

  it('respects isAllowed and skips disallowed targets', () => {
    expect(resolveDefaultRunOn({
      priority: ['box-a', 'box-b', RUN_ON_LOCAL_TARGET],
      daemons,
      getStatus: () => 'connected',
      isAllowed: (daemonId) => daemonId !== 'box-a',
    })).toEqual({ daemonId: 'box-b', pendingDaemonIds: [] });
  });

  it('ignores :local on mobile', () => {
    expect(resolveDefaultRunOn({
      priority: [RUN_ON_LOCAL_TARGET, 'box-a'],
      daemons,
      getStatus: () => 'connected',
      isMobile: true,
    })).toEqual({ daemonId: 'box-a', pendingDaemonIds: [] });
  });

  it('returns local when all priority entries are invalid or disallowed', () => {
    expect(resolveDefaultRunOn({
      priority: ['missing'],
      daemons,
      getStatus: () => 'connected',
    })).toEqual({ daemonId: undefined, pendingDaemonIds: [] });
  });
});
