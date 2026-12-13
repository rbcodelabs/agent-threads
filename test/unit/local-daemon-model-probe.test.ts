import { describe, expect, it, vi } from 'vitest';
import { containerExecArgs, containerProbeDeps } from '../../src/localDaemon/modelProbe';
import { probeHarnessModels } from '../../src/harnessModelProbe';
import { DEFAULT_SETTINGS } from '../../src/types';
import { ANTIGRAVITY_BINARY_IN_IMAGE, CLAUDE_BINARY_IN_IMAGE, DAEMON_UID } from '../../src/localDaemon/spec';

describe('local daemon container model probe', () => {
  it('builds exec args that run the image binary as the daemon user', () => {
    expect(containerExecArgs('c1', CLAUDE_BINARY_IN_IMAGE, ['--x'])).toEqual(
      ['exec', '-i', '--user', String(DAEMON_UID), 'c1', CLAUDE_BINARY_IN_IMAGE, '--x'],
    );
    expect(containerExecArgs('c1', ANTIGRAVITY_BINARY_IN_IMAGE, ['acp'])[5]).toBe(ANTIGRAVITY_BINARY_IN_IMAGE);
  });

  it('hands the Claude probe a container spawner and does not pass a host binary path', async () => {
    const claudeQuery = vi.fn().mockImplementation(({ options }) => {
      expect(typeof options.spawnClaudeCodeProcess).toBe('function');
      expect(options.pathToClaudeCodeExecutable).toBeUndefined();
      return { supportedModels: async () => [{ value: 'claude-opus-5-5', displayName: 'Opus', description: '' }], close: vi.fn() };
    });
    const deps = containerProbeDeps('c1', {}, 'container');
    const models = await probeHarnessModels('claude', { ...DEFAULT_SETTINGS, claudeBinaryPath: '/host/claude' }, '/tmp', { ...deps, claudeQuery: claudeQuery as any });
    expect(models).toEqual([{ value: 'claude-opus-5-5', displayName: 'Opus' }]);
  });

  it('exposes an Antigravity launcher', () => {
    expect(typeof containerProbeDeps('c1', {}, 'container').antigravityLauncher).toBe('function');
  });
});
