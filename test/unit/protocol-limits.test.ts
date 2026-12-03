import { describe, expect, it } from 'vitest';
import { decodeClientFrame } from '../../src/protocol';
import { DEFAULT_MAX_CONCURRENT_TURNS_LIMIT, LIMITS_CAPABILITY, MAX_CONCURRENT_TURNS_MAX, MAX_CONCURRENT_TURNS_MIN, validateMaxConcurrentTurns } from '../../src/protocol/commands';

describe('validateMaxConcurrentTurns', () => {
  it('accepts whole numbers from 1 to 64', () => {
    for (const n of [1, 2, 3, 63, 64]) expect(validateMaxConcurrentTurns(n)).toBeNull();
  });
  it('rejects zero, negatives, fractions, too large, NaN and non-numbers with a message naming the range', () => {
    for (const n of [0, -1, 1.5, 65, 1000, Number.NaN, Infinity, '3', null, undefined, {}]) {
      expect(validateMaxConcurrentTurns(n), String(n)).toMatch(/1.*64/);
    }
  });
  it('exports the bounds and the capability string', () => {
    expect([MAX_CONCURRENT_TURNS_MIN, MAX_CONCURRENT_TURNS_MAX, DEFAULT_MAX_CONCURRENT_TURNS_LIMIT]).toEqual([1, 64, 3]);
    expect(LIMITS_CAPABILITY).toBe('limits.config');
  });
});

describe('codec', () => {
  const frame = (o: object) => JSON.stringify({ v: 1, cmdId: 'c1', ...o });
  it('decodes limits.get and limits.set', () => {
    expect(decodeClientFrame(frame({ type: 'limits.get' })).ok).toBe(true);
    expect(decodeClientFrame(frame({ type: 'limits.set', maxConcurrentTurns: 4 })).ok).toBe(true);
  });
  it('refuses limits.set without an integer cap', () => {
    for (const bad of [{}, { maxConcurrentTurns: 'x' }, { maxConcurrentTurns: 2.5 }, { maxConcurrentTurns: 0 }, { maxConcurrentTurns: 65 }]) {
      expect(decodeClientFrame(frame({ type: 'limits.set', ...bad })).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
