/**
 * session-allow.test.ts
 *
 * "Always for this session": in-memory, per-thread approval that also covers host_exec.
 */
import { describe, it, expect } from 'vitest';
import { SessionAllowStore, canAllowForSession, sessionAllowLabel } from '../../src/sessionAllow';
import { ThreadManager } from '../../src/ThreadManager';
import { DEFAULT_SETTINGS } from '../../src/types';

const flush = () => new Promise((r) => setTimeout(r, 0));

function manager(policy?: unknown) {
  const m = new ThreadManager({ ...DEFAULT_SETTINGS });
  m.permissionHandler = (id) => new Promise<boolean>((resolve) => { m.registerPermissionResolver(id, resolve); });
  if (policy !== undefined) m.managedPolicy = { read: async () => policy, peek: () => policy } as never;
  return m;
}

describe('SessionAllowStore', () => {
  it('is per thread and never leaks', () => {
    const s = new SessionAllowStore();
    expect(s.add('a', 'Edit')).toBe(true);
    expect(s.add('a', 'Edit')).toBe(false);
    expect(s.has('a', 'Edit')).toBe(true);
    expect(s.has('b', 'Edit')).toBe(false);
    s.clear('a');
    expect(s.has('a', 'Edit')).toBe(false);
  });

  it('allows host_exec (either name) but never sync_resolve_conflict', () => {
    const s = new SessionAllowStore();
    expect(s.add('a', 'mcp__claude_threads__host_exec')).toBe(true);
    expect(s.has('a', 'mcp__claude_threads__host_exec')).toBe(true);
    expect(s.add('a', 'mcp__claude_threads__sync_resolve_conflict')).toBe(false);
    expect(canAllowForSession('mcp__claude_threads__sync_resolve_conflict')).toBe(false);
  });

  it('matches the other harness name for the same host tool', () => {
    const s = new SessionAllowStore();
    s.add('a', 'mcp__claude_threads__vault_search');
    expect(s.has('a', 'Agent Threads: vault_search')).toBe(true);
  });

  it('labels host_exec as covering any command', () => {
    expect(sessionAllowLabel('mcp__claude_threads__host_exec')).toMatch(/any command/);
    expect(sessionAllowLabel('Edit')).toBe('Always this session');
  });
});

describe('ThreadManager session grants', () => {
  it('auto-approves later prompts for the same tool on the same thread only', async () => {
    const m = manager();
    const first = m.requestToolApproval('t', 'Edit', '{}');
    m.allowToolForSession('t', 'Edit');
    m.resolvePermission('t', true);
    expect(await first).toBe(true);
    expect(await m.requestToolApproval('t', 'Edit', '{"x":1}')).toBe(true);
    expect(m.hasPendingPermission('t')).toBe(false);
    void m.requestToolApproval('other', 'Edit', '{}');
    expect(m.hasPendingPermission('other')).toBe(true);
    void m.requestToolApproval('t', 'Write', '{}');
    expect(m.hasPendingPermission('t')).toBe(true);
  });

  it('covers a prompt already queued behind the one that granted it', async () => {
    const m = manager();
    const a = m.requestToolApproval('t', 'Bash', 'ls');
    const b = m.requestToolApproval('t', 'Bash', 'pwd');
    m.allowToolForSession('t', 'Bash');
    m.resolvePermission('t', true);
    await a;
    expect(await b).toBe(true);
    await flush();
    expect(m.hasPendingPermission('t')).toBe(false);
  });

  it('covers host_exec for the session', async () => {
    const m = manager({ hostExec: { enabled: true } });
    m.allowToolForSession('t', 'mcp__claude_threads__host_exec');
    expect(await m.requestToolApproval('t', 'mcp__claude_threads__host_exec', '{"command":"rm -rf x"}')).toBe(true);
  });

  it('host_exec grant stops applying when managed policy forbids always-allow', async () => {
    const m = manager({ hostExec: { enabled: true, allowAlways: false } });
    m.allowToolForSession('t', 'mcp__claude_threads__host_exec');
    void m.requestToolApproval('t', 'mcp__claude_threads__host_exec', '{"command":"ls"}');
    await flush();
    expect(m.hasPendingPermission('t')).toBe(true);
  });

  it('revokeSessionAllowances restores prompting', async () => {
    const m = manager();
    m.allowToolForSession('t', 'Edit');
    m.revokeSessionAllowances('t');
    void m.requestToolApproval('t', 'Edit', '{}');
    expect(m.hasPendingPermission('t')).toBe(true);
  });
});
