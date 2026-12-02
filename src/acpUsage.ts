/** ACP usage mapping: `usage_update {used, size}` and the `usage` object that ends a `session/prompt`. Pure. */
import type { HarnessContextUsage } from './HarnessSession';
import type { UsageTokenTotals } from './Usage';

/** `usage_update {used, size}` to the shared /context snapshot. */
export function acpContextUsage(used: number, size: number, model: string): HarnessContextUsage | null {
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return null;
  const totalTokens = Math.max(0, used);
  return {
    categories: [
      { name: 'Context in use', tokens: totalTokens, color: '#4b9cd3', kind: 'used' },
      { name: 'Free', tokens: Math.max(0, size - totalTokens), color: '#d9dde3', kind: 'free' },
    ],
    totalTokens,
    maxTokens: size,
    percentage: Math.min(100, (totalTokens / size) * 100),
    model,
  };
}

/** The `usage` object that ends a `session/prompt`. */
export function acpTurnTokens(usage: any): UsageTokenTotals | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return {
    total: num(usage.totalTokens),
    input: num(usage.inputTokens),
    output: num(usage.outputTokens),
    cachedInput: num(usage.cachedReadTokens),
    cacheWriteInput: num(usage.cachedWriteTokens),
    reasoning: num(usage.thoughtTokens),
  };
}
