/**
 * The daemon's concurrent-turn cap from the settings dialog: reading it over the everyday connection and changing it
 * over a short-lived admin connection (`limits.set` needs admin scope; the everyday token is `control`). Failures are
 * values so the dialog can say why instead of throwing. No Node or Obsidian imports (mobile-safe).
 */
import { LIMITS_CAPABILITY, validateMaxConcurrentTurns, type LimitsReply } from '../protocol';
import { DaemonCommandError, type DaemonClient } from './DaemonClient';
import type { RemoteDaemonResolver } from './DaemonRegistry';

export type LimitsLoad =
  | { ok: true; value: LimitsReply }
  | { ok: false; reason: 'unsupported' | 'forbidden' | 'no-admin-token' | 'error'; detail: string };

/** The part of a client this module uses (narrow so tests can stand in). */
export type LimitsClient = Pick<DaemonClient, 'command' | 'dispose' | 'daemonInfo'>;

export interface RemoteLimitsSource {
  get(daemonId: string): Promise<LimitsLoad>;
  /** Saves and applies at once. Needs an admin token stored for this daemon. */
  set(daemonId: string, maxConcurrentTurns: number): Promise<LimitsLoad>;
  /** Whether an admin token is stored for this daemon (so the dialog can disable editing with a hint). */
  canSet(daemonId: string): boolean;
}

/** How `set` reaches the daemon with admin rights. Absent = this plugin cannot change limits. */
export interface LimitsAdminDeps {
  adminToken(daemonId: string): string | undefined;
  /** A client authenticated with the admin token. Disposed by this module. */
  createClient(daemonId: string, adminToken: string): LimitsClient;
  /** Start connecting and resolve once the daemon answered, failed, or `timeoutMs` passed. Never rejects. */
  warm?(client: LimitsClient, timeoutMs: number): Promise<void>;
}

export const LIMITS_TOO_OLD = 'This daemon is too old to change limits here. Update it (or edit `maxConcurrentTurns` in its config.json).';
export const LIMITS_NEEDS_ADMIN = 'Changing this needs an admin token. Create one on the daemon (`agent-threads token create --scope admin`), add it under Advanced, and save.';
const CALL_TIMEOUT_MS = 15_000;
const WARM_TIMEOUT_MS = 4_000;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Accepts only a reply that actually carries a number, so a confused daemon is never shown as a value. */
function toReply(r: Record<string, unknown>): LimitsReply | undefined {
  if (typeof r.maxConcurrentTurns !== 'number' || !Number.isInteger(r.maxConcurrentTurns)) return undefined;
  const source = r.source === 'flag' || r.source === 'env' || r.source === 'file' ? r.source : 'default';
  const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    maxConcurrentTurns: r.maxConcurrentTurns,
    source,
    default: num(r.default, 3),
    turnsInFlight: num(r.turnsInFlight, 0),
    maxLiveSessions: num(r.maxLiveSessions, 0),
    min: num(r.min, 1),
    max: num(r.max, 64),
    ...(r.persistedButOverridden === true ? { persistedButOverridden: true } : {}),
  };
}

function failure(e: unknown, writing: boolean): LimitsLoad {
  if (e instanceof DaemonCommandError) {
    if (e.code === 'unknown_command') return { ok: false, reason: 'unsupported', detail: LIMITS_TOO_OLD };
    if (e.code === 'forbidden') return { ok: false, reason: 'forbidden', detail: writing ? LIMITS_NEEDS_ADMIN : e.message };
  }
  return { ok: false, reason: 'error', detail: messageOf(e) };
}

async function run(client: Pick<DaemonClient, 'command'>, type: 'limits.get' | 'limits.set', args: Record<string, unknown>, writing: boolean): Promise<LimitsLoad> {
  try {
    const reply = toReply(await client.command(type, args, { timeoutMs: CALL_TIMEOUT_MS }));
    return reply ? { ok: true, value: reply } : { ok: false, reason: 'error', detail: 'The daemon sent an unexpected reply.' };
  } catch (e) {
    return failure(e, writing);
  }
}

export function createRemoteLimitsSource(resolver: Pick<RemoteDaemonResolver, 'clientFor' | 'capabilitiesOf' | 'warm'>, admin?: LimitsAdminDeps): RemoteLimitsSource {
  return {
    async get(daemonId) {
      const client = resolver.clientFor(daemonId);
      if (!client) return { ok: false, reason: 'error', detail: 'This daemon is no longer configured.' };
      await resolver.warm?.(daemonId, WARM_TIMEOUT_MS);
      // Known capabilities that lack ours settle it without a call; unknown (not connected yet) falls through to the call.
      const caps = resolver.capabilitiesOf?.(daemonId);
      if (caps && !caps.includes(LIMITS_CAPABILITY)) return { ok: false, reason: 'unsupported', detail: LIMITS_TOO_OLD };
      return run(client, 'limits.get', {}, false);
    },
    canSet: (daemonId) => !!admin?.adminToken(daemonId),
    async set(daemonId, maxConcurrentTurns) {
      const invalid = validateMaxConcurrentTurns(maxConcurrentTurns);
      if (invalid) return { ok: false, reason: 'error', detail: invalid };
      const token = admin?.adminToken(daemonId);
      if (!admin || !token) return { ok: false, reason: 'no-admin-token', detail: LIMITS_NEEDS_ADMIN };
      let client: LimitsClient | undefined;
      try {
        client = admin.createClient(daemonId, token);
        await admin.warm?.(client, WARM_TIMEOUT_MS);
        const info = client.daemonInfo;
        if (!info) return { ok: false, reason: 'error', detail: 'The daemon is not reachable.' };
        if (!info.capabilities.includes(LIMITS_CAPABILITY)) return { ok: false, reason: 'unsupported', detail: LIMITS_TOO_OLD };
        return await run(client, 'limits.set', { maxConcurrentTurns }, true);
      } catch (e) {
        // createClient can refuse (managed policy); the dialog shows the reason.
        return { ok: false, reason: 'error', detail: messageOf(e) };
      } finally {
        client?.dispose();
      }
    },
  };
}

/**
 * One line for the managed local daemon, read-only: its admin token is minted inside the container and never reaches this
 * app, so changing the cap is done there (`agent-threads limits set <n>` or config.json inside the container).
 */
export function describeLimitsReadOnly(load: LimitsLoad): string {
  if (!load.ok) {
    return load.reason === 'unsupported'
      ? 'Not available: this daemon is too old to report its limits. Update it.'
      : 'Not available right now (the daemon is not running or did not answer).';
  }
  const v = load.value;
  const from = v.source === 'default' ? 'the default' : v.source === 'file' ? 'its config.json' : v.source === 'flag' ? 'a command-line flag' : 'an environment variable';
  return `${v.maxConcurrentTurns} concurrent turns (from ${from}), ${v.turnsInFlight} running now. Read-only here: the daemon's admin token stays inside the container, so change it from inside the container (agent-threads limits set <n>, or maxConcurrentTurns in its config.json).`;
}
