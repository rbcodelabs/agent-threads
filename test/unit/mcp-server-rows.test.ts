import { describe, expect, it } from 'vitest';
import { buildMcpRows, describeMcpHealth, describeRunsOn, unconnectedPresets, customSummary } from '../../src/mcpServerRows';
import type { McpServerEntry } from '../../src/mcpServerStore';

const stdio = (name: string): McpServerEntry => ({ name, type: 'stdio', command: 'npx', args: ['-y', 'pkg'] });
const http = (name: string): McpServerEntry => ({ name, type: 'http', url: 'https://api.example.com/mcp/' });

const base = {
  custom: [] as McpServerEntry[], invalid: [] as string[], oauth: {} as Record<string, { url: string }>,
  oauthStatus: () => ({ label: 'Connected', tone: 'green' as const }),
  unresolved: () => [] as string[],
};

describe('buildMcpRows', () => {
  it('merges OAuth and custom servers into one list with one chip each', () => {
    const { rows, attention } = buildMcpRows({ ...base, custom: [stdio('fs'), http('gh')], oauth: { compass: { url: 'https://compass.example.com/api/mcp' } } });
    expect(rows.map((r) => r.name)).toEqual(['compass', 'fs', 'gh']);
    expect(rows[0]).toMatchObject({ source: 'oauth', kind: 'oauth', summary: 'compass.example.com/api/mcp', chip: { kind: 'ok', text: 'Connected' }, attention: false });
    expect(rows[2].summary).toBe('api.example.com/mcp');
    expect(attention).toBe(0);
  });

  it('puts servers that need attention first, with the one action worth showing', () => {
    const { rows, attention } = buildMcpRows({
      ...base, custom: [stdio('a-ok'), stdio('postgres')], oauth: { vercel: { url: 'https://mcp.vercel.com/' } },
      oauthStatus: () => ({ label: 'Needs re-authorization', tone: 'red', errorMessage: 'refresh failed' }),
      unresolved: (s) => (s.name === 'postgres' ? ['PG_URL'] : []),
    });
    expect(rows.map((r) => r.name)).toEqual(['postgres', 'vercel', 'a-ok']);
    expect(rows[0]).toMatchObject({ chip: { kind: 'bad', text: 'Skipped' }, primaryAction: 'fix-secrets', missingSecrets: ['PG_URL'] });
    expect(rows[0].message).toContain('${PG_URL} is not registered');
    expect(rows[1]).toMatchObject({ primaryAction: 'reauthorize', chip: { kind: 'bad' }, message: 'refresh failed' });
    expect(rows[2].primaryAction).toBeUndefined();
    expect(attention).toBe(2);
  });

  it('treats an expiring token as a warning that still offers Re-authorize', () => {
    const { rows } = buildMcpRows({ ...base, oauth: { x: { url: 'https://x.example.com' } }, oauthStatus: () => ({ label: 'Expires soon', tone: 'yellow' }) });
    expect(rows[0]).toMatchObject({ chip: { kind: 'warn', text: 'Expires soon' }, primaryAction: 'reauthorize', attention: true });
  });

  it('shows a healthy custom server as Ready rather than claiming it is running', () => {
    expect(buildMcpRows({ ...base, custom: [stdio('fs')] }).rows[0].chip).toEqual({ kind: 'neutral', text: 'Ready' });
  });

  it('keeps invalid entries visible and removable', () => {
    const { rows, attention } = buildMcpRows({ ...base, invalid: ['broken'] });
    expect(rows[0]).toMatchObject({ name: 'broken', kind: 'invalid', chip: { kind: 'bad', text: 'Invalid' }, attention: true });
    expect(attention).toBe(1);
  });

  it('does not collide when a custom and an OAuth server share a name', () => {
    const { rows } = buildMcpRows({ ...base, custom: [http('compass')], oauth: { compass: { url: 'https://c.example.com' } } });
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });
});

describe('describeMcpHealth / describeRunsOn / unconnectedPresets / customSummary', () => {
  it('words the health line', () => {
    expect(describeMcpHealth(0, 0)).toBeNull();
    expect(describeMcpHealth(1, 0)).toEqual({ text: '1 server · all healthy', tone: 'ok' });
    expect(describeMcpHealth(5, 1)).toEqual({ text: '5 servers · 1 needs attention', tone: 'warn' });
    expect(describeMcpHealth(5, 2)).toEqual({ text: '5 servers · 2 need attention', tone: 'warn' });
  });
  it('words where a server runs', () => {
    expect(describeRunsOn(0)).toBe('This computer');
    expect(describeRunsOn(2)).toBe('This computer +2');
  });
  it('lists only presets that are not connected', () => {
    const presets = [{ name: 'compass' }, { name: 'v0' }];
    expect(unconnectedPresets(presets, { compass: {} })).toEqual([{ name: 'v0' }]);
    expect(unconnectedPresets(presets, undefined)).toHaveLength(2);
  });
  it('summarises a command line and flags an empty one', () => {
    expect(customSummary(stdio('x'))).toBe('npx -y pkg');
    expect(customSummary({ name: 'y', type: 'stdio' })).toBe('(not configured)');
  });
});
