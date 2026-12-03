/**
 * The daemon's adjustable limits (`limits.get` / `limits.set`): today just the concurrent-turn cap.
 *
 * `set` saves to config.json FIRST and applies in memory only if that worked, so a value the UI shows never
 * disappears on the next restart because the disk refused it. The cap is read by `ThreadHost.send` on every send, so a
 * change takes effect without a restart; running turns are never touched.
 */
import { DEFAULT_MAX_CONCURRENT_TURNS, readConfigFile, updateConfigFile } from './config';
import { MAX_CONCURRENT_TURNS_MAX, MAX_CONCURRENT_TURNS_MIN, type LimitSource, type LimitsReply } from '../src/protocol';

export class LimitsError extends Error {
  constructor(readonly code: 'bad_frame' | 'internal', message: string) {
    super(message);
    this.name = 'LimitsError';
  }
}

export interface LimitsControl {
  get(): LimitsReply;
  /** Saves then applies; throws `LimitsError` (and changes nothing) when the value is invalid or cannot be saved. */
  setMaxConcurrentTurns(n: number): LimitsReply;
}

export interface LimitsDeps {
  dataDir: string;
  /** Where the cap came from at startup. */
  source: LimitSource;
  maxLiveSessions: number;
  host: { maxConcurrentTurns: number | undefined; setMaxConcurrentTurns(n: number): void; turnsInFlight(): number };
}

const overriding = (source: LimitSource): boolean => source === 'flag' || source === 'env';

export function createLimitsControl(deps: LimitsDeps): LimitsControl {
  // A flag or env var keeps supplying the value after a restart; anything else now means "from config.json".
  let source = deps.source;
  const reply = (extra: Partial<LimitsReply> = {}): LimitsReply => ({
    maxConcurrentTurns: deps.host.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS,
    source,
    default: DEFAULT_MAX_CONCURRENT_TURNS,
    turnsInFlight: deps.host.turnsInFlight(),
    maxLiveSessions: deps.maxLiveSessions,
    min: MAX_CONCURRENT_TURNS_MIN,
    max: MAX_CONCURRENT_TURNS_MAX,
    ...extra,
  });
  return {
    get() {
      // A saved value that a flag/env var will shadow after a restart is worth telling the operator about.
      let saved = false;
      if (overriding(source)) {
        try { saved = readConfigFile(deps.dataDir).maxConcurrentTurns !== undefined; } catch { /* unreadable file: nothing to report */ }
      }
      return reply(saved ? { persistedButOverridden: true } : {});
    },
    setMaxConcurrentTurns(n) {
      if (!Number.isInteger(n) || n < MAX_CONCURRENT_TURNS_MIN || n > MAX_CONCURRENT_TURNS_MAX) {
        throw new LimitsError('bad_frame', `maxConcurrentTurns must be a whole number from ${MAX_CONCURRENT_TURNS_MIN} to ${MAX_CONCURRENT_TURNS_MAX}`);
      }
      try {
        updateConfigFile(deps.dataDir, { maxConcurrentTurns: n });
      } catch (err) {
        throw new LimitsError('internal', `the new limit was not saved (config.json: ${err instanceof Error ? err.message : String(err)}); nothing was changed`);
      }
      deps.host.setMaxConcurrentTurns(n);
      if (!overriding(source)) source = 'file';
      return reply(overriding(source) ? { persistedButOverridden: true } : {});
    },
  };
}
