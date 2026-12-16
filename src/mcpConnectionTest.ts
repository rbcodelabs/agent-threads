/**
 * "Test connection" for a custom MCP server: start (or reach) it once, ask for its tools, and report what happened in
 * words. Desktop only for stdio, since it spawns the program the same way a thread would. Secret values are used to
 * resolve `${NAME}` placeholders and are scrubbed from anything reported back.
 */
import type { McpServerEntry } from './mcpServerStore';
import { findUnresolvedPlaceholders } from './mcpServerStore';

export interface McpTestResult { ok: boolean; message: string; toolCount?: number; elapsedMs: number }

export interface McpTestPool {
  listTools(name: string): Promise<Array<{ name: string }>>;
  close(): void;
}

export interface McpTestOptions {
  /** Placeholder values: environment plus keychain secrets. */
  env: Record<string, string>;
  timeoutMs?: number;
  now?: () => number;
  /** Builds the pool for one resolved server config. Injected in tests; the plugin passes `ExternalMcpClientPool`. */
  makePool(servers: Record<string, unknown>): McpTestPool;
}

const DEFAULT_TIMEOUT_MS = 20_000;

function expandValue(v: string, env: Record<string, string>): string {
  return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, n: string) => env[n] ?? '');
}
function expandRecord(r: Record<string, string> | undefined, env: Record<string, string>): Record<string, string> | undefined {
  return r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, expandValue(v, env)])) : undefined;
}

/** Remove every secret value (4+ characters) from a message that may have echoed one. */
export function scrubSecrets(text: string, env: Record<string, string>, secretNames: readonly string[]): string {
  let out = text;
  for (const n of secretNames) {
    const v = env[n];
    if (v && v.length >= 4) out = out.split(v).join('***');
  }
  return out;
}

export async function testMcpServer(entry: McpServerEntry, secretNames: readonly string[], opts: McpTestOptions): Promise<McpTestResult> {
  const now = opts.now ?? (() => Date.now());
  const start = now();
  const done = (ok: boolean, message: string, toolCount?: number): McpTestResult =>
    ({ ok, message, ...(toolCount === undefined ? {} : { toolCount }), elapsedMs: now() - start });

  const missing = findUnresolvedPlaceholders(entry, opts.env);
  if (missing.length > 0) {
    return done(false, `${missing.map((m) => '${' + m + '}').join(', ')} ${missing.length === 1 ? 'is' : 'are'} not registered under Settings → Secrets, so this server would be skipped.`);
  }

  const config = entry.type === 'stdio'
    ? { type: 'stdio', command: entry.command ?? '', ...(entry.args?.length ? { args: entry.args } : {}), ...(entry.env ? { env: expandRecord(entry.env, opts.env) } : {}) }
    : { type: entry.type, url: expandValue(entry.url ?? '', opts.env), ...(entry.headers ? { headers: expandRecord(entry.headers, opts.env) } : {}) };

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pool = opts.makePool({ [entry.name]: config });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tools = await Promise.race([
      pool.listTools(entry.name),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs); }),
    ]);
    return done(true, `${tools.length} tool${tools.length === 1 ? '' : 's'} found`, tools.length);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return done(false, scrubSecrets(raw, opts.env, secretNames).slice(0, 300) || 'The server did not respond.');
  } finally {
    if (timer) clearTimeout(timer);
    try { pool.close(); } catch { /* already gone */ }
  }
}
