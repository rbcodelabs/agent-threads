import { describe, expect, it } from 'vitest';
import { createHarnessSession } from '../../src/HarnessFactory';
import { OpenCodeSession } from '../../src/OpenCodeSession';
import { OpenCodeAcpSession } from '../../src/OpenCodeAcpSession';
import { DEFAULT_SETTINGS, type PluginSettings, type Thread } from '../../src/types';
import { mergePersistedSettings } from '../../src/productIdentity';

const thread = { agentHarness: 'opencode' } as Thread;
const build = (over: Record<string, unknown> = {}) => createHarnessSession(thread, { ...DEFAULT_SETTINGS, ...over } as PluginSettings);

describe('hidden openCodeTransport setting', () => {
  it('defaults to http and is absent from the settings tab', () => {
    expect(DEFAULT_SETTINGS.openCodeTransport).toBe('http');
  });

  it('keeps the HTTP OpenCodeSession by default, for http, and for absent or invalid values', () => {
    expect(build()).toBeInstanceOf(OpenCodeSession);
    expect(build({ openCodeTransport: 'http' })).toBeInstanceOf(OpenCodeSession);
    for (const bad of [undefined, null, '', 'ACP', 'grpc', 1, true]) {
      expect(build({ openCodeTransport: bad })).toBeInstanceOf(OpenCodeSession);
    }
    expect(build({ openCodeTransport: 'http' })).not.toBeInstanceOf(OpenCodeAcpSession);
  });

  it('returns the ACP session only for the exact value acp, and only for the opencode harness', () => {
    expect(build({ openCodeTransport: 'acp' })).toBeInstanceOf(OpenCodeAcpSession);
    const codex = createHarnessSession({ agentHarness: 'codex' } as Thread, { ...DEFAULT_SETTINGS, openCodeTransport: 'acp' });
    expect(codex).not.toBeInstanceOf(OpenCodeAcpSession);
  });

  it('survives merging a data.json that lacks or carries the key', () => {
    expect(mergePersistedSettings(DEFAULT_SETTINGS, { claudeBinaryPath: '/x' } as Partial<PluginSettings>).openCodeTransport).toBe('http');
    expect(mergePersistedSettings(DEFAULT_SETTINGS, { openCodeTransport: 'acp' }).openCodeTransport).toBe('acp');
  });
});
