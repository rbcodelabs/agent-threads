import { describe, expect, it } from 'vitest';
import { createHarnessSession } from '../../src/HarnessFactory';
import { CodexSession } from '../../src/CodexSession';
import { CodexAcpSession, CODEX_ACP_DEFAULT_BINARY } from '../../src/CodexAcpSession';
import { AcpSession } from '../../src/AcpSession';
import { AntigravitySession } from '../../src/AntigravitySession';
import { OpenCodeSession } from '../../src/OpenCodeSession';
import { ThreadSession } from '../../src/ThreadSession';
import { RemoteHarnessSession } from '../../src/remote/RemoteHarnessSession';
import { DEFAULT_SETTINGS, type PluginSettings, type Thread } from '../../src/types';

const thread = (agentHarness?: Thread['agentHarness'], extra: Partial<Thread> = {}) => ({ id: 't', agentHarness, ...extra }) as Thread;
const settings = (over: Partial<PluginSettings> = {}): PluginSettings => ({ ...DEFAULT_SETTINGS, ...over });
const create = (t: Thread, s: PluginSettings) => createHarnessSession(t, s, undefined, undefined, {});
const binaryOf = (session: unknown) => (session as { binaryPath: string }).binaryPath;

describe('codexTransport hidden flag (HarnessFactory)', () => {
  it('defaults to the app-server transport with no ACP flag set', () => {
    expect(DEFAULT_SETTINGS.codexTransport).toBe('app-server');
    expect(DEFAULT_SETTINGS.codexAcpBinaryPath).toBe('');
    expect(create(thread('codex'), DEFAULT_SETTINGS)).toBeInstanceOf(CodexSession);
  });

  it('keeps the app-server for an explicit app-server value, an unset value (old saved settings) and an unknown value', () => {
    expect(create(thread('codex'), settings({ codexTransport: 'app-server' }))).toBeInstanceOf(CodexSession);
    expect(create(thread('codex'), settings({ codexTransport: undefined }))).toBeInstanceOf(CodexSession);
    expect(create(thread('codex'), settings({ codexTransport: 'bogus' as never }))).toBeInstanceOf(CodexSession);
  });

  it("selects CodexAcpSession for 'acp' and it is a generic AcpSession", () => {
    const session = create(thread('codex'), settings({ codexTransport: 'acp' }));
    expect(session).toBeInstanceOf(CodexAcpSession);
    expect(session).toBeInstanceOf(AcpSession);
    expect(session).not.toBeInstanceOf(CodexSession);
  });

  it('uses the user-supplied codex-acp path, else plain codex-acp on PATH, and never the codex binary path', () => {
    expect(binaryOf(create(thread('codex'), settings({ codexTransport: 'acp', codexAcpBinaryPath: '/opt/x/codex-acp', codexBinaryPath: '/opt/homebrew/bin/codex' })))).toBe('/opt/x/codex-acp');
    expect(binaryOf(create(thread('codex'), settings({ codexTransport: 'acp', codexAcpBinaryPath: '' })))).toBe(CODEX_ACP_DEFAULT_BINARY);
    expect(CODEX_ACP_DEFAULT_BINARY).toBe('codex-acp');
  });

  it('does not change any other harness', () => {
    const acp = settings({ codexTransport: 'acp' });
    expect(create(thread('claude'), acp)).toBeInstanceOf(ThreadSession);
    expect(create(thread(undefined), acp)).toBeInstanceOf(ThreadSession);
    expect(create(thread('opencode'), acp)).toBeInstanceOf(OpenCodeSession);
    expect(create(thread('antigravity'), acp)).toBeInstanceOf(AntigravitySession);
  });

  it('leaves remote threads on the daemon whatever the transport flag says', () => {
    const resolver = { clientFor: () => ({}), nameOf: (id: string) => id } as never;
    const remote = thread('codex', { remote: { daemonId: 'd1' } as never });
    expect(createHarnessSession(remote, settings({ codexTransport: 'acp' }), resolver, undefined, {})).toBeInstanceOf(RemoteHarnessSession);
    expect(createHarnessSession(remote, settings({ codexTransport: 'app-server' }), resolver, undefined, {})).toBeInstanceOf(RemoteHarnessSession);
  });

  it('keeps the thread harness tag untouched (no thread migration)', () => {
    const t = thread('codex');
    create(t, settings({ codexTransport: 'acp' }));
    expect(t.agentHarness).toBe('codex');
  });
});

describe('CodexAcpSession spawn failure', () => {
  it('names the missing binary and says how to install codex-acp', async () => {
    const session = new CodexAcpSession('/nonexistent/definitely-not-codex-acp', undefined, 5_000);
    const callbacks = { onRawEvent: () => undefined } as never;
    await expect(session.start({ cwd: '/tmp', permissionMode: 'default', extraEnvRaw: '', callbacks })).rejects.toThrow(/Codex \(ACP\).*definitely-not-codex-acp.*@agentclientprotocol\/codex-acp/s);
  });
});
