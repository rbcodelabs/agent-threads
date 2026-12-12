import { describe, expect, it, vi } from 'vitest';
import { kvRowsToRecord, secretRefs, missingSecretRefs, validateKvName, validateRemoteUrl, validateStdioForm, validateRemoteForm } from '../../src/mcpFormModel';
import { testMcpServer, scrubSecrets, type McpTestPool } from '../../src/mcpConnectionTest';

describe('kvRowsToRecord', () => {
  it('keeps filled rows, ignores blank ones, reports orphan values and repeats', () => {
    expect(kvRowsToRecord([{ name: 'A', value: '1' }, { name: '', value: '' }, { name: ' B ', value: '${X}' }]).record).toEqual({ A: '1', B: '${X}' });
    expect(kvRowsToRecord([{ name: '', value: 'x' }]).errors).toEqual(['A value needs a name.']);
    expect(kvRowsToRecord([{ name: 'A', value: '1' }, { name: 'A', value: '2' }]).errors).toEqual(['"A" appears twice.']);
  });
});

describe('secret references', () => {
  it('finds placeholders once each and flags the unregistered ones', () => {
    expect(secretRefs('Bearer ${T} ${T} ${U}')).toEqual(['T', 'U']);
    expect(missingSecretRefs('${T}${U}', { T: 'set' })).toEqual(['U']);
    expect(missingSecretRefs('plain', {})).toEqual([]);
  });
});

describe('field validation', () => {
  it('checks env and header names', () => {
    expect(validateKvName('API_KEY', 'env')).toBeUndefined();
    expect(validateKvName('1BAD', 'env')).toBeDefined();
    expect(validateKvName('X-Api-Key', 'header')).toBeUndefined();
    expect(validateKvName('bad name', 'header')).toBeDefined();
    expect(validateKvName('', 'env')).toBeUndefined();
  });
  it('checks the URL', () => {
    expect(validateRemoteUrl('')).toBe('URL is required.');
    expect(validateRemoteUrl('example.com')).toContain('full URL');
    expect(validateRemoteUrl('ftp://x.example.com')).toContain('http');
    expect(validateRemoteUrl('https://user:pw@x.example.com')).toContain('header');
    expect(validateRemoteUrl('https://x.example.com/mcp')).toBeUndefined();
  });
  it('requires the basics per type', () => {
    expect(validateStdioForm({ name: '', command: ' ' })).toEqual({ name: 'Name is required.', command: 'Command is required.' });
    expect(validateStdioForm({ name: 'a', command: 'npx' })).toEqual({});
    expect(validateRemoteForm({ name: 'a', url: '' })).toEqual({ url: 'URL is required.' });
  });
});

describe('testMcpServer', () => {
  const pool = (listTools: McpTestPool['listTools']): McpTestPool & { close: ReturnType<typeof vi.fn> } => ({ listTools, close: vi.fn() });
  const entry = { name: 'fs', type: 'stdio' as const, command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: '${TOK}' } };

  it('reports the tool count and closes the pool', async () => {
    const p = pool(async () => [{ name: 'a' }, { name: 'b' }]);
    const make = vi.fn(() => p);
    const r = await testMcpServer(entry, ['TOK'], { env: { TOK: 'secret-value' }, makePool: make });
    expect(r).toMatchObject({ ok: true, toolCount: 2, message: '2 tools found' });
    expect(make.mock.calls[0]![0]).toEqual({ fs: { type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: 'secret-value' } } });
    expect(p.close).toHaveBeenCalled();
  });

  it('says so, without starting anything, when a secret is not registered', async () => {
    const make = vi.fn();
    const r = await testMcpServer(entry, [], { env: {}, makePool: make });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('${TOK} is not registered');
    expect(make).not.toHaveBeenCalled();
  });

  it('scrubs secret values out of a failure message', async () => {
    const p = pool(async () => { throw new Error('auth failed for secret-value-123'); });
    const r = await testMcpServer(entry, ['TOK'], { env: { TOK: 'secret-value-123' }, makePool: () => p });
    expect(r).toMatchObject({ ok: false, message: 'auth failed for ***' });
    expect(p.close).toHaveBeenCalled();
  });

  it('gives up after the timeout', async () => {
    vi.useFakeTimers();
    const p = pool(() => new Promise(() => undefined));
    const pending = testMcpServer(entry, ['TOK'], { env: { TOK: 'x-secret' }, timeoutMs: 1000, makePool: () => p });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await pending).toMatchObject({ ok: false, message: 'No answer after 1s.' });
    vi.useRealTimers();
  });

  it('resolves URL and headers for a remote server', async () => {
    const make = vi.fn(() => pool(async () => [{ name: 'a' }]));
    await testMcpServer({ name: 'gh', type: 'http', url: 'https://x.example.com/${P}', headers: { Authorization: 'Bearer ${T}' } }, ['T', 'P'], { env: { T: 'tt', P: 'mcp' }, makePool: make });
    expect(make.mock.calls[0]![0]).toEqual({ gh: { type: 'http', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer tt' } } });
  });

  it('scrubSecrets ignores short values', () => {
    expect(scrubSecrets('abc 1234 abc', { A: 'abc', B: '1234' }, ['A', 'B'])).toBe('abc *** abc');
  });
});

describe('placeholder scanning is linear on hostile input', () => {
  it('handles a long run of unterminated openers quickly', async () => {
    const { findUnresolvedPlaceholders } = await import('../../src/mcpServerStore');
    const hostile = '${{|'.repeat(20000);
    const start = Date.now();
    expect(findUnresolvedPlaceholders({ type: 'http', url: hostile }, {})).toEqual([]);
    expect(Date.now() - start).toBeLessThan(500);
    expect(findUnresolvedPlaceholders({ type: 'http', url: 'https://x/${A_B}' }, {})).toEqual(['A_B']);
  });
});
