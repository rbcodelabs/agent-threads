/**
 * `agent-threads limits get` / `limits set <n>`: look at or change the daemon's concurrent-turn cap
 * (`limits.get` read scope, `limits.set` admin scope). A change applies at once and is saved to config.json;
 * running turns are never ended by lowering it.
 */
import { DEFAULT_MAX_CONCURRENT_TURNS_LIMIT, MAX_CONCURRENT_TURNS_MAX, MAX_CONCURRENT_TURNS_MIN, type LimitsReply } from '../../src/protocol';
import type { DaemonClient } from '../../src/remote/DaemonClient';
import { command } from './connection';
import { CliError, EXIT } from './exit';

export function parseLimitValue(text: string | undefined): number {
  const n = text !== undefined && /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  if (!Number.isInteger(n) || n < MAX_CONCURRENT_TURNS_MIN || n > MAX_CONCURRENT_TURNS_MAX) {
    throw new CliError(`usage: agent-threads limits set <n>   (a whole number from ${MAX_CONCURRENT_TURNS_MIN} to ${MAX_CONCURRENT_TURNS_MAX})`, EXIT.USAGE);
  }
  return n;
}

const asReply = (r: Partial<LimitsReply>): LimitsReply => ({
  maxConcurrentTurns: Number(r.maxConcurrentTurns),
  source: r.source ?? 'default',
  default: r.default ?? DEFAULT_MAX_CONCURRENT_TURNS_LIMIT,
  turnsInFlight: r.turnsInFlight ?? 0,
  maxLiveSessions: r.maxLiveSessions ?? 0,
  min: r.min ?? MAX_CONCURRENT_TURNS_MIN,
  max: r.max ?? MAX_CONCURRENT_TURNS_MAX,
  ...(r.persistedButOverridden ? { persistedButOverridden: true } : {}),
});

export async function getLimits(client: DaemonClient): Promise<LimitsReply> {
  return asReply(await command<Partial<LimitsReply>>(client, 'limits.get', {}));
}

export async function setLimits(client: DaemonClient, maxConcurrentTurns: number): Promise<LimitsReply> {
  return asReply(await command<Partial<LimitsReply>>(client, 'limits.set', { maxConcurrentTurns }));
}

export function formatLimits(r: LimitsReply): string[] {
  const lines = [`concurrent turns: ${r.maxConcurrentTurns} (${r.source}; the built-in default is ${r.default})`, `${r.turnsInFlight} running now`];
  if (r.maxLiveSessions > 0) lines.push(`live sessions limit: ${r.maxLiveSessions}`);
  if (r.maxLiveSessions > 0 && r.maxConcurrentTurns > r.maxLiveSessions) {
    lines.push(`note: above the live sessions limit (${r.maxLiveSessions}), live sessions, not turns, are what actually limit how much runs at once`);
  }
  if (r.source === 'flag') lines.push('note: --max-turns on the daemon\'s command line supplies this value, so a restart reverts any change made here');
  if (r.source === 'env') lines.push('note: AGENT_THREADS_MAX_CONCURRENT_TURNS supplies this value, so a restart reverts any change made here');
  return lines;
}
