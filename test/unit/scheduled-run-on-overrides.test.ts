/**
 * `createScheduledThread()` honours per-item `runOn` / `agentHarness` / `model`
 * overrides, and otherwise falls back to the global Run-on priority list.
 * Built with Object.create(prototype) like save-settings-race.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import ClaudeThreadsPlugin from '../../src/main';

function makePlugin(settings: Record<string, unknown>) {
  const plugin = Object.create(ClaudeThreadsPlugin.prototype) as any;
  const thread = { id: 't1' } as any;
  const manager = {
    createThread: vi.fn(() => thread),
    createRemoteThread: vi.fn(() => thread),
    setThreadModel: vi.fn(),
    getProject: vi.fn(() => undefined),
  };
  plugin.manager = manager;
  plugin.settings = { permissionMode: 'acceptEdits', ...settings };
  plugin.remoteForDaemon = vi.fn((d: any) => ({ daemonId: d.id, cwd: '/remote/cwd' }));
  plugin.resolveDefaultRunOnRemote = vi.fn(() => undefined);
  return { plugin, manager };
}

const item = (extra: Record<string, unknown>) => ({
  id: 'i1', name: 'Job', prompt: 'p', enabled: true, schedule: { type: 'interval' }, ...extra,
});

describe('createScheduledThread overrides', () => {
  it('creates a local thread with harness and model overrides', () => {
    const { plugin, manager } = makePlugin({ scheduledItems: [item({ agentHarness: 'codex', model: 'm1', runOn: ':local' })] });
    plugin.createScheduledThread('T', '/cwd', undefined, 'i1');
    expect(manager.createThread).toHaveBeenCalledWith('T', '/cwd', undefined, 'codex');
    expect(manager.createRemoteThread).not.toHaveBeenCalled();
    expect(manager.setThreadModel).toHaveBeenCalledWith('t1', 'm1');
  });

  it('creates a remote thread for a configured daemon id', () => {
    const { plugin, manager } = makePlugin({
      remoteDaemons: [{ id: 'd1', name: 'Box' }],
      remoteClientId: 'c',
      scheduledItems: [item({ runOn: 'd1' })],
    });
    plugin.createScheduledThread('T', '/cwd', undefined, 'i1');
    expect(manager.createRemoteThread).toHaveBeenCalledWith(
      'T', { daemonId: 'd1', remoteCwd: '/remote/cwd', clientId: 'c', agentHarness: 'claude' }, undefined,
    );
    expect(manager.createThread).not.toHaveBeenCalled();
  });

  it('throws for an unknown daemon id without creating a thread', () => {
    const { plugin, manager } = makePlugin({ remoteDaemons: [], scheduledItems: [item({ runOn: 'gone' })] });
    expect(() => plugin.createScheduledThread('T', '/cwd', undefined, 'i1')).toThrow(/Unknown run-on target "gone"/);
    expect(manager.createThread).not.toHaveBeenCalled();
    expect(manager.createRemoteThread).not.toHaveBeenCalled();
  });

  it('throws when the daemon has no usable cwd', () => {
    const { plugin } = makePlugin({ remoteDaemons: [{ id: 'd1', name: 'Box' }], scheduledItems: [item({ runOn: 'd1' })] });
    plugin.remoteForDaemon = vi.fn(() => undefined);
    expect(() => plugin.createScheduledThread('T', '/cwd', undefined, 'i1')).toThrow(/No usable working directory/);
  });

  it('follows the Run-on priority list when no override is set', () => {
    const { plugin, manager } = makePlugin({ runOnPriority: [':local'], scheduledItems: [item({})] });
    plugin.resolveDefaultRunOnRemote = vi.fn(() => ({ daemonId: 'd2', cwd: '/r' }));
    plugin.createScheduledThread('T', '/cwd', undefined, 'i1');
    expect(plugin.resolveDefaultRunOnRemote).toHaveBeenCalled();
    expect(manager.createRemoteThread).toHaveBeenCalled();
  });

  it('falls back to local when the priority list resolves nothing', () => {
    const { plugin, manager } = makePlugin({ runOnPriority: [':local'], scheduledItems: [item({})] });
    plugin.createScheduledThread('T', '/cwd', undefined, 'i1');
    expect(manager.createThread).toHaveBeenCalled();
    expect(manager.setThreadModel).not.toHaveBeenCalled();
  });

  it('an explicit :local override skips the priority list', () => {
    const { plugin } = makePlugin({ runOnPriority: ['d2'], scheduledItems: [item({ runOn: ':local' })] });
    plugin.createScheduledThread('T', '/cwd', undefined, 'i1');
    expect(plugin.resolveDefaultRunOnRemote).not.toHaveBeenCalled();
  });
});
