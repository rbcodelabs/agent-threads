import { describe, expect, it } from 'vitest';
import { formatLimits, parseLimitValue } from '../../daemon/cmd/limits';
import { CliError, EXIT } from '../../daemon/cmd/exit';

const REPLY = { maxConcurrentTurns: 3, source: 'default', default: 3, turnsInFlight: 1, maxLiveSessions: 8, min: 1, max: 64 } as const;

describe('parseLimitValue', () => {
  it('accepts 1..64', () => {
    expect(parseLimitValue('1')).toBe(1);
    expect(parseLimitValue('64')).toBe(64);
  });
  it('rejects anything else as a usage error', () => {
    for (const bad of [undefined, '', '0', '65', '-3', '2.5', 'x', '1e1']) {
      try { parseLimitValue(bad); throw new Error('did not throw'); } catch (e) {
        expect(e).toBeInstanceOf(CliError);
        expect((e as CliError).code).toBe(EXIT.USAGE);
      }
    }
  });
});

describe('formatLimits', () => {
  it('names the cap, its source, the running count and the live-session limit', () => {
    const lines = formatLimits(REPLY);
    expect(lines[0]).toBe('concurrent turns: 3 (default; the built-in default is 3)');
    expect(lines.join('\n')).toMatch(/1 running now/);
    expect(lines.join('\n')).toMatch(/live sessions.*8/i);
  });
  it('warns when the cap exceeds the live-session limit', () => {
    expect(formatLimits({ ...REPLY, maxConcurrentTurns: 12 }).join('\n')).toMatch(/live sessions/i);
  });
  it('says a restart reverts a flag or env supplied value', () => {
    expect(formatLimits({ ...REPLY, source: 'flag', persistedButOverridden: true }).join('\n')).toMatch(/restart/i);
    expect(formatLimits({ ...REPLY, source: 'env', persistedButOverridden: true }).join('\n')).toMatch(/AGENT_THREADS_MAX_CONCURRENT_TURNS/);
  });
});
