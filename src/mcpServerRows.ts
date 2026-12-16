/**
 * Settings, MCP: the view-model behind the unified "Your servers" list. One row per server, whether it is a custom
 * (stdio/http/sse) entry or an OAuth connection, each with a single status chip. Pure (no DOM, no Obsidian) so the
 * ordering and wording are unit-tested; `SettingsTab.renderMcpTab` only draws what this returns.
 */
import type { McpServerEntry } from './mcpServerStore';

export type McpRowChipKind = 'ok' | 'warn' | 'bad' | 'neutral';
export type McpRowKind = 'oauth' | 'http' | 'sse' | 'stdio' | 'invalid';

export interface McpRowModel {
  /** Unique across both stores, since a custom and an OAuth server can share a name. */
  id: string;
  name: string;
  source: 'custom' | 'oauth';
  kind: McpRowKind;
  /** One line under the name: the command line or the URL without its scheme. */
  summary: string;
  chip: { kind: McpRowChipKind; text: string };
  /** Sorts to the top and gets the coloured edge. */
  attention: boolean;
  /** The one button worth showing on the collapsed row. */
  primaryAction?: 'reauthorize' | 'fix-secrets';
  /** Names of `${VAR}` placeholders that are not registered under Settings, Secrets. */
  missingSecrets: string[];
  /** The longer explanation shown when the row is open. */
  message?: string;
}

type OAuthTone = 'green' | 'yellow' | 'red' | 'grey';

export interface McpRowInput {
  custom: readonly McpServerEntry[];
  invalid: readonly string[];
  oauth: Readonly<Record<string, { url: string }>>;
  oauthStatus(name: string): { label: string; tone: OAuthTone; errorMessage?: string };
  unresolved(server: McpServerEntry): string[];
}

const TONE_TO_CHIP: Record<OAuthTone, McpRowChipKind> = { green: 'ok', yellow: 'warn', red: 'bad', grey: 'neutral' };

export function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
}

export function customSummary(server: McpServerEntry): string {
  if (server.type === 'stdio') return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ') || '(not configured)';
  return server.url ? stripScheme(server.url) : '(not configured)';
}

export function buildMcpRows(input: McpRowInput): { rows: McpRowModel[]; attention: number } {
  const rows: McpRowModel[] = [];

  for (const [name, entry] of Object.entries(input.oauth)) {
    const s = input.oauthStatus(name);
    const attention = s.tone === 'yellow' || s.tone === 'red';
    rows.push({
      id: `oauth:${name}`, name, source: 'oauth', kind: 'oauth', summary: stripScheme(entry.url),
      chip: { kind: TONE_TO_CHIP[s.tone], text: s.label }, attention,
      ...(attention ? { primaryAction: 'reauthorize' as const } : {}),
      missingSecrets: [],
      ...(s.errorMessage && s.tone !== 'green' ? { message: s.errorMessage } : {}),
    });
  }

  for (const server of input.custom) {
    const missing = input.unresolved(server);
    const skipped = missing.length > 0;
    rows.push({
      id: `custom:${server.name}`, name: server.name, source: 'custom', kind: server.type, summary: customSummary(server),
      // Nothing here knows whether a local server has started, so it says only what is true: it is set up and will be used.
      chip: skipped ? { kind: 'bad', text: 'Skipped' } : { kind: 'neutral', text: 'Ready' },
      attention: skipped, missingSecrets: missing,
      ...(skipped ? { primaryAction: 'fix-secrets' as const, message: `Won't start: ${missing.map((m) => '${' + m + '}').join(', ')} ${missing.length === 1 ? 'is' : 'are'} not registered under Settings, Secrets. Threads run without this server until ${missing.length === 1 ? 'it is' : 'they are'}.` } : {}),
    });
  }

  for (const name of input.invalid) {
    rows.push({
      id: `invalid:${name}`, name, source: 'custom', kind: 'invalid', summary: 'Not a valid MCP server entry',
      chip: { kind: 'bad', text: 'Invalid' }, attention: true, missingSecrets: [],
      message: 'This entry will be skipped. Remove it, or fix it in data.json.',
    });
  }

  rows.sort((a, b) => Number(b.attention) - Number(a.attention) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { rows, attention: rows.filter((r) => r.attention).length };
}

/** "5 servers · 2 need attention", or "all healthy" when nothing does. Empty string for no servers. */
export function describeMcpHealth(total: number, attention: number): { text: string; tone: 'ok' | 'warn' } | null {
  if (total === 0) return null;
  const servers = `${total} server${total === 1 ? '' : 's'}`;
  if (attention === 0) return { text: `${servers} · all healthy`, tone: 'ok' };
  return { text: `${servers} · ${attention} need${attention === 1 ? 's' : ''} attention`, tone: 'warn' };
}

/** "This computer", "This computer +2": where a server runs, counting the remote hosts it is switched on for. */
export function describeRunsOn(remoteCount: number): string {
  return remoteCount > 0 ? `This computer +${remoteCount}` : 'This computer';
}

/** Presets that are not connected yet, in their declared order, for the Quick connect cards. */
export function unconnectedPresets<T extends { name: string }>(presets: readonly T[], connected: Readonly<Record<string, unknown>> | undefined): T[] {
  return presets.filter((p) => (connected ?? {})[p.name] === undefined);
}
