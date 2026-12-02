/**
 * ACP `mcpServers` shape for `session/new` / `session/load`. Pure (no Node built-ins, no Obsidian), so it stays in the
 * daemon-safe core closure.
 */
import type { HarnessMcpServerConfig } from './HarnessSession';

/** Convert neutral MCP servers to the ACP `mcpServers` shape (name/value lists, not maps). */
export function acpMcpServers(servers: Record<string, HarnessMcpServerConfig> | undefined): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (!server) continue;
    if ('url' in server) {
      result.push({
        type: server.type === 'sse' ? 'sse' : 'http',
        name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([headerName, value]) => ({ name: headerName, value })),
      });
    } else if (typeof server.command === 'string') {
      result.push({
        name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([envName, value]) => ({ name: envName, value })),
      });
    }
  }
  return result;
}
