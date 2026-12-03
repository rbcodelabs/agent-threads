import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateDaemonId, resolveConfig, updateConfigFile } from '../../daemon/config';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cfg-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('session host settings', () => {
  it('defaults: Claude host, /srv/workspaces only, bypass off, 3 concurrent turns, 30 min idle reap', () => {
    const c = resolveConfig({ env: { DATA_DIR: tmp() } });
    expect(c).toMatchObject({ harness: 'claude', workspaces: ['/srv/workspaces'], allowBypass: false, maxConcurrentTurns: 3, idleReapMinutes: 30 });
    expect(c.claudeBinaryPath).toBeUndefined();
  });

  it('reads config.json, expands ~ in workspaces, and lets env and flags override', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ workspaces: ['/srv/workspaces', '~/projects', '~/vault'], allowBypass: true, maxConcurrentTurns: 5, idleReapMinutes: 0, claudeBinaryPath: '/opt/claude' }));
    const c = resolveConfig({ env: { DATA_DIR: dir } });
    expect(c.workspaces).toEqual(['/srv/workspaces', join(homedir(), 'projects'), join(homedir(), 'vault')]);
    expect(c).toMatchObject({ allowBypass: true, maxConcurrentTurns: 5, idleReapMinutes: 0, claudeBinaryPath: '/opt/claude' });
    const env = { DATA_DIR: dir, AGENT_THREADS_WORKSPACES: '/a:/b', AGENT_THREADS_MAX_CONCURRENT_TURNS: '2' };
    expect(resolveConfig({ env })).toMatchObject({ workspaces: ['/a', '/b'], maxConcurrentTurns: 2 });
    expect(resolveConfig({ env, flags: { workspaces: ['/c'], maxConcurrentTurns: 9, harness: 'fake', allowBypass: false } })).toMatchObject({ workspaces: ['/c'], maxConcurrentTurns: 9, harness: 'fake', allowBypass: false });
  });

  it('read-only workspaces: none by default; config.json, env and flag, ~ expanded, absolute only', () => {
    const dir = tmp();
    expect(resolveConfig({ env: { DATA_DIR: dir } }).readOnlyWorkspaces).toEqual([]);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ readOnlyWorkspaces: ['~/vault'] }));
    expect(resolveConfig({ env: { DATA_DIR: dir } }).readOnlyWorkspaces).toEqual([join(homedir(), 'vault')]);
    expect(resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_READONLY_WORKSPACES: '/a:/b' } }).readOnlyWorkspaces).toEqual(['/a', '/b']);
    expect(resolveConfig({ env: { DATA_DIR: dir }, flags: { readOnlyWorkspaces: ['/c/'] } }).readOnlyWorkspaces).toEqual(['/c']);
    expect(() => resolveConfig({ env: { DATA_DIR: dir }, flags: { readOnlyWorkspaces: ['rel'] } })).toThrow(/read-only workspace.*absolute/);
  });

  it('rejects relative workspaces, a zero turn cap and an unknown harness', () => {
    const dir = tmp();
    expect(() => resolveConfig({ env: { DATA_DIR: dir }, flags: { workspaces: ['rel/path'] } })).toThrow(/absolute/);
    expect(() => resolveConfig({ env: { DATA_DIR: dir }, flags: { maxConcurrentTurns: 0 } })).toThrow(/maxConcurrentTurns/);
    expect(() => resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_HARNESS: 'gpt' } })).toThrow(/harness/);
  });
});

describe('resolveConfig', () => {
  it('defaults to loopback:7433 and takes DATA_DIR from the environment', () => {
    const dir = tmp();
    const c = resolveConfig({ env: { DATA_DIR: dir } });
    expect(c).toMatchObject({ dataDir: dir, listen: '127.0.0.1', port: 7433, allowedOrigins: [] });
  });

  it('flag beats env beats config.json', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 1111, listen: '127.0.0.2', allowedOrigins: ['app://file'] }));
    expect(resolveConfig({ env: { DATA_DIR: dir } })).toMatchObject({ port: 1111, listen: '127.0.0.2', allowedOrigins: ['app://file'] });
    expect(resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_PORT: '2222' } }).port).toBe(2222);
    expect(resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_PORT: '2222' }, flags: { port: 3333 } }).port).toBe(3333);
    expect(resolveConfig({ flags: { dataDir: dir }, env: { DATA_DIR: '/nonexistent' } }).dataDir).toBe(dir);
  });

  it('requires an explicit acknowledgement to bind a wildcard address', () => {
    const dir = tmp();
    expect(() => resolveConfig({ env: { DATA_DIR: dir }, flags: { listen: '0.0.0.0' } })).toThrow(/i-know-this-is-open/);
    expect(resolveConfig({ env: { DATA_DIR: dir }, flags: { listen: '0.0.0.0', acknowledgeOpen: true } }).listen).toBe('0.0.0.0');
    // A specific (e.g. tailnet) address needs no acknowledgement.
    expect(resolveConfig({ env: { DATA_DIR: dir }, flags: { listen: '100.64.0.5' } }).listen).toBe('100.64.0.5');
  });

  it('persists a stable daemonId', () => {
    const dir = tmp();
    const id = loadOrCreateDaemonId(dir);
    expect(loadOrCreateDaemonId(dir)).toBe(id);
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).daemonId).toBe(id);
  });

  it('rejects an invalid port', () => {
    expect(() => resolveConfig({ env: { DATA_DIR: tmp() }, flags: { port: 70000 } })).toThrow(/invalid port/);
  });
});

describe('host tool settings', () => {
  it('defaults to a 60 s grace and a 300 s answer timeout, no worktree root override', () => {
    const c = resolveConfig({ env: { DATA_DIR: tmp() } });
    expect(c.hostToolGraceSec).toBe(60);
    expect(c.hostToolTimeoutSec).toBe(300);
    expect(c.worktreeRoot).toBeUndefined();
  });
  it('reads config.json, then the environment, and rejects nonsense', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ hostToolGraceSec: 5, hostToolTimeoutSec: 20, worktreeRoot: '/srv/wt' }));
    const c = resolveConfig({ env: { DATA_DIR: dir } });
    expect([c.hostToolGraceSec, c.hostToolTimeoutSec, c.worktreeRoot]).toEqual([5, 20, '/srv/wt']);
    const e = resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_HOST_TOOL_GRACE_SEC: '0', AGENT_THREADS_WORKTREE_ROOT: '/other' } });
    expect([e.hostToolGraceSec, e.worktreeRoot]).toEqual([0, '/other']);
    expect(() => resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_HOST_TOOL_GRACE_SEC: '-1' } })).toThrow(/hostToolGraceSec/);
    expect(() => resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_HOST_TOOL_TIMEOUT_SEC: '0' } })).toThrow(/hostToolTimeoutSec/);
  });
});

describe('maxConcurrentTurnsSource (where the effective cap came from)', () => {
  it('is default with nothing set, file from config.json, env over file, flag over env', () => {
    const dir = tmp();
    expect(resolveConfig({ env: { DATA_DIR: dir } })).toMatchObject({ maxConcurrentTurns: 3, maxConcurrentTurnsSource: 'default' });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxConcurrentTurns: 5 }));
    expect(resolveConfig({ env: { DATA_DIR: dir } })).toMatchObject({ maxConcurrentTurns: 5, maxConcurrentTurnsSource: 'file' });
    const env = { DATA_DIR: dir, AGENT_THREADS_MAX_CONCURRENT_TURNS: '2' };
    expect(resolveConfig({ env })).toMatchObject({ maxConcurrentTurns: 2, maxConcurrentTurnsSource: 'env' });
    expect(resolveConfig({ env, flags: { maxConcurrentTurns: 9 } })).toMatchObject({ maxConcurrentTurns: 9, maxConcurrentTurnsSource: 'flag' });
  });

  it('an empty env var is "not set", so the file still wins', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxConcurrentTurns: 4 }));
    expect(resolveConfig({ env: { DATA_DIR: dir, AGENT_THREADS_MAX_CONCURRENT_TURNS: '' } })).toMatchObject({ maxConcurrentTurns: 4, maxConcurrentTurnsSource: 'file' });
  });

  it('updateConfigFile({maxConcurrentTurns}) is what a restart then reads, leaving other keys alone', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ allowBypass: true }));
    updateConfigFile(dir, { maxConcurrentTurns: 7 });
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))).toEqual({ allowBypass: true, maxConcurrentTurns: 7 });
    expect(resolveConfig({ env: { DATA_DIR: dir } })).toMatchObject({ maxConcurrentTurns: 7, maxConcurrentTurnsSource: 'file' });
  });
});
