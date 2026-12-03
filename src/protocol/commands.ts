/**
 * commands.ts
 *
 * Client -> daemon commands (design section 3.3 table). Each is carried in a
 * `ClientFrame` (`{ v: 1, cmdId, type, ...payload }`) and answered by an
 * `ack` / `err` frame with the same `cmdId`.
 */
import type { HarnessPermissionMode } from '../HarnessSession';
import type { Channel } from './envelope';
import type { ThreadAdoptSeed, ThreadMetaField } from './sessionEvents';
import type { SkillTreeManifest, SkillWireFile } from './skills';
import type { SyncedMcpServers } from './mcpSync';
import type { RemoteHostToolSpec, RemoteSessionSpec } from './spec';

export type ClientKind = 'geode-plugin' | 'cli';

/** An image on `session.send`; the daemon cannot read the client's attachment paths. */
export interface WireImage {
  base64: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  name: string;
}

export type ClientCommand =
  // Lifecycle
  /**
   * `instanceId` is a stable id for one client install (the plugin's `remoteClientId`). The daemon keys the
   * read-write seat on (token, instance): the same instance reconnecting takes its own seat back, a different
   * instance sharing the token is refused. Absent (older clients) = one instance per token. Additive within v1.
   */
  | { type: 'hello'; protocol: number; client: ClientKind; clientVersion: string; token: string; instanceId?: string }
  | { type: 'session.open'; threadId: string; spec: RemoteSessionSpec; resume?: string }
  | { type: 'session.detach'; threadId: string }
  | { type: 'session.close'; threadId: string }
  | { type: 'session.list' }
  /** Is this folder usable as a session cwd on the daemon? (additive; older daemons answer `unknown_command`.) */
  | { type: 'path.check'; path: string }
  /** The folders this daemon allows sessions in, so a client can offer them instead of asking for a typed path. Additive; older daemons answer `unknown_command`. */
  | { type: 'workspaces.list' }
  /** Subfolders of an allowed folder, for browsing. Directories only, capped, confined to the workspaces. Additive. */
  | { type: 'path.list'; path: string }
  /**
   * Read one image file inside the daemon's workspaces so the client can show it inline (`![](/abs/path)`). Read scope.
   * png / jpeg / gif / webp only (no svg), at most `FILE_READ_MAX_BYTES`. Additive; older daemons answer `unknown_command`.
   */
  | { type: 'file.read'; path: string }
  /**
   * `epoch` is the daemon process epoch the client last saw on this channel. If the daemon has restarted
   * since and lost journal entries the client already applied (a crash before they were flushed, so their
   * seqs were reused), the reply carries `rewind` and replay starts there. Additive within v1.
   *
   * `observe: true` attaches as a read-only observer: the connection never claims the thread's read-write
   * seat, whatever its token scope, so a terminal watching a thread cannot lock Geode out of it. Absent =
   * the previous behaviour (a control-scope client claims a free seat). Additive within v1: an older daemon
   * ignores the field and claims the seat as it always did.
   */
  | { type: 'attach'; ch: Channel; afterSeq: number; epoch?: string; observe?: boolean }
  | { type: 'ack'; ch: Channel; seq: number }
  // Turn
  | { type: 'session.send'; threadId: string; text: string; userMessageUuid: string; images?: WireImage[] }
  | { type: 'session.prepareForSend'; threadId: string; text: string; images?: WireImage[] }
  | { type: 'session.interrupt'; threadId: string }
  | { type: 'session.sendAgentMessage'; threadId: string; nativeAgentId: string; text: string }
  | { type: 'session.interruptAgent'; threadId: string; nativeAgentId: string }
  // State
  | { type: 'session.setModel'; threadId: string; model?: string }
  | { type: 'session.setPermissionMode'; threadId: string; mode: HarnessPermissionMode }
  | { type: 'session.getContextUsage'; threadId: string }
  | { type: 'session.mcpServerStatus'; threadId: string }
  | { type: 'session.getUsageSnapshot'; threadId: string; includeAccountUsage?: boolean }
  // Resolutions (requestId is owned by the daemon)
  | { type: 'resolve.permission'; threadId: string; requestId: string; allow: boolean; alwaysAllow?: boolean }
  | { type: 'resolve.question'; threadId: string; requestId: string; answers: Record<string, string> }
  | { type: 'resolve.plan'; threadId: string; requestId: string; approve: boolean; editedPlan?: string }
  | { type: 'resolve.elicitation'; threadId: string; requestId: string; result: Record<string, unknown> }
  | { type: 'resolve.openTab'; threadId: string; requestId: string; openedThreadId: string; title: string }
  // Host tools
  | { type: 'tool.result'; threadId: string; callId: string; success: boolean; text: string; content?: unknown[]; /** Additive: the tool's MCP `structuredContent` (plain object, bounded). Older daemons ignore it. */ structuredContent?: Record<string, unknown> }
  | { type: 'tool.manifest'; threadId: string; servers: Record<string, RemoteHostToolSpec[]> }
  // Credentials (PR 17)
  | { type: 'creds.push'; kind: string; ttlSec: number; fields: Record<string, string> }
  // Repositories (admin to change, read to look): the daemon keeps a clone of each under its workspace root
  /**
   * Replace the daemon's repository list (when `repos` is present) and bring every repository up to date: clone
   * what is missing, fetch the rest. Replies at once with the current status (`syncing` for work in progress);
   * `wait: true` holds the reply until the sync finished. Needs an admin token. Additive within v1.
   */
  | { type: 'repos.sync'; repos?: RepoSpec[]; wait?: boolean }
  /** The state of each configured repository. Additive within v1. */
  | { type: 'repos.status' }
  // Limits (admin to change, read to look). Capability `limits.config`. Additive within v1.
  /** The concurrent-turn cap: its value, where it came from, and how many turns are running now. */
  | { type: 'limits.get' }
  /**
   * Set the concurrent-turn cap: saved to `config.json` first, then applied live (no restart). Lowering it never ends
   * a running turn; it only refuses new sends until enough have finished. Needs an admin token.
   */
  | { type: 'limits.set'; maxConcurrentTurns: number }
  // Skill delivery (admin: it writes to the daemon's disk). See ./skills.ts. Additive within v1.
  /** Manifest of the skill trees the client wants present. Replies `{ root, have, missing }`. */
  | { type: 'skills.sync'; trees: SkillTreeManifest[] }
  /** One chunk of a missing tree, staged under `.incoming/<upload>`. */
  | { type: 'skills.put'; upload: string; dir: string; seq: number; files: SkillWireFile[] }
  /** Verify the staged tree against `hash` and move it into place. Idempotent. */
  | { type: 'skills.commit'; upload: string; dir: string; hash: string; files: number; bytes: number }
  /**
   * Replace the MCP server definitions synced from the client (full replace: absent names are removed). Values of
   * `${NAME}` placeholders are NOT sent here; they go with `creds.push`. Needs an admin token. Additive within v1;
   * advertised as the `mcp.sync` capability.
   *
   * If `servers` names at least one server and the daemon accepts none, the previous set is KEPT and the reply has
   * `kept: true`. `clear: true` states that an empty `servers` is meant to remove every synced server (clients send it
   * whenever they send an empty set; it is invalid together with a non-empty `servers`). A daemon from before this
   * field treats an empty `servers` as a clear whether or not `clear` is present.
   */
  | { type: 'mcp.sync'; servers: SyncedMcpServers; clear?: boolean; wait?: boolean }
  // Claude sign-in on the daemon's own machine (admin: the minted token comes back over this connection). Additive within
  // v1; advertised as the `auth.signin` capability. Progress arrives as `auth.signin.event` frames on this connection.
  /** Start `claude setup-token` on the daemon's machine. One flow per daemon at a time. Replies `{ flowId }`. */
  | { type: 'auth.signin.start' }
  /** The login code the user copied from the browser page. */
  | { type: 'auth.signin.code'; flowId: string; code: string }
  /** Abandon the flow (default: the one this connection started). */
  | { type: 'auth.signin.cancel'; flowId?: string }
  // Coordination plane (additive; only a daemon with `coordination.enabled` serves these, others answer `unknown_command`).
  /**
   * Make this daemon the thread's home. `homeEpoch` is a fence: it must be higher than the epoch the daemon holds (equal =
   * idempotent retry, lower = `conflict`). `seed` carries what the previous home knew, so the projected `updatedAt` is
   * max(seed, projected). The reverse move (`thread.eject`) is Phase 2.
   */
  | { type: 'thread.adopt'; threadId: string; homeEpoch: number; seed: ThreadAdoptSeed }
  /** Record a thread-record write in the journal. The daemon, not the client, decides whether it bumps the review cursor. */
  | { type: 'thread.meta'; threadId: string; field: ThreadMetaField; value: unknown }
  /** The coordination registry and needs-you inbox. Read scope. */
  | { type: 'coordination.state' };

/** Advertised by a daemon that can run a Claude sign-in for its client (`auth.signin.*`). */
export const AUTH_SIGNIN_CAPABILITY = 'auth.signin';

/** Longest login code accepted (a real one is ~90 characters). */
export const MAX_SIGNIN_CODE_CHARS = 1024;

/**
 * One step of a daemon-side sign-in, pushed to the connection that started it. `token` is the minted long-lived
 * token: it crosses the wire exactly once, to an admin client, and is never logged or journaled.
 */
export type SigninEvent =
  | { kind: 'progress'; flowId: string; text: string }
  | { kind: 'url'; flowId: string; url: string }
  | { kind: 'prompt'; flowId: string }
  | { kind: 'token'; flowId: string; token: string }
  | { kind: 'error'; flowId: string; message: string };

/** One repository the daemon keeps cloned. The authentication token comes from the daemon's `creds/`, never from here. */
export interface RepoSpec {
  /** Directory name under the daemon's workspace root. */
  name: string;
  /** Clone URL. No credentials in it; a private repository authenticates with the pushed token. */
  url: string;
  /** Branch to clone; absent = the remote's default. */
  branch?: string;
}

/** `cloned`: present and fetched recently. `stale`: present, but the last fetch is old or failed. `auth_failed`: the remote refused the token. */
export type RepoState = 'not_cloned' | 'syncing' | 'cloned' | 'stale' | 'auth_failed' | 'error';

export interface RepoStatus extends RepoSpec {
  state: RepoState;
  /** Absolute path of the clone on the daemon. */
  path: string;
  /** Epoch ms of the last successful clone/fetch. */
  syncedAt?: number;
  /** Why the last attempt failed (never contains a credential). */
  error?: string;
}

/** Reply to `repos.sync` and `repos.status`. */
export interface ReposReply {
  repos: RepoStatus[];
  /** Absolute workspace root the clones live under. */
  root: string;
}

/** Advertised in `welcome.capabilities` by a daemon that answers `limits.get` / `limits.set`. */
export const LIMITS_CAPABILITY = 'limits.config';
export const MAX_CONCURRENT_TURNS_MIN = 1;
/** Upper bound accepted by `limits.set` (the config file itself only requires a whole number >= 1). */
export const MAX_CONCURRENT_TURNS_MAX = 64;
/** What a daemon runs with when nothing sets the cap. Mirrors `DEFAULT_MAX_CONCURRENT_TURNS` in daemon/config.ts. */
export const DEFAULT_MAX_CONCURRENT_TURNS_LIMIT = 3;

/** Where the effective cap came from at startup: command-line flag, environment variable, config.json, or the built-in default. */
export type LimitSource = 'flag' | 'env' | 'file' | 'default';

/** Reply to `limits.get` and `limits.set`. */
export interface LimitsReply {
  maxConcurrentTurns: number;
  source: LimitSource;
  /** The built-in default (what "Reset to default" sets). */
  default: number;
  /** Turns running right now across all sessions. */
  turnsInFlight: number;
  /** The daemon's live-session limit; each running turn needs a live session, so the lower of the two binds. */
  maxLiveSessions: number;
  min: number;
  max: number;
  /**
   * The value saved to config.json is shadowed on the next restart by a flag or environment variable. It applies now
   * regardless; only a restart reverts it.
   */
  persistedButOverridden?: boolean;
}

/** Check the cap of a `limits.set`. Returns a message naming the allowed range, or null. */
export function validateMaxConcurrentTurns(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= MAX_CONCURRENT_TURNS_MIN && value <= MAX_CONCURRENT_TURNS_MAX) return null;
  return `maxConcurrentTurns must be a whole number from ${MAX_CONCURRENT_TURNS_MIN} to ${MAX_CONCURRENT_TURNS_MAX}`;
}

export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_REPOS = 64;

/** Check the `repos` of a `repos.sync`. Returns a message naming the first problem, or null. */
export function validateRepoSpecs(repos: unknown): string | null {
  if (repos === undefined) return null;
  if (!Array.isArray(repos)) return 'repos must be an array';
  if (repos.length > MAX_REPOS) return `at most ${MAX_REPOS} repos`;
  const seen = new Set<string>();
  for (let i = 0; i < repos.length; i++) {
    const r: unknown = repos[i];
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return `repos[${i}] must be an object`;
    const { name, url, branch } = r as Record<string, unknown>;
    if (typeof name !== 'string' || !REPO_NAME.test(name) || name.endsWith('.') || name === '.git') return `repos[${i}].name must be 1-64 characters of letters, digits, ".", "_" or "-", not starting with one of the last three`;
    if (seen.has(name.toLowerCase())) return `repos[${i}].name "${name}" is used twice`;
    seen.add(name.toLowerCase());
    if (typeof url !== 'string' || url.length === 0 || url.length > 2048 || /[\s\u0000-\u001f]/.test(url)) return `repos[${i}].url must be a clone URL without spaces`;
    if (branch !== undefined && (typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes('..'))) return `repos[${i}].branch is not a valid branch name`;
  }
  return null;
}

/**
 * Reply to `path.check`. A path outside every workspace reports only
 * `allowed:false`: a read-scope token must not be able to probe the disk
 * beyond what sessions may use.
 */
export interface PathCheckReply {
  /** Inside a configured workspace (symlinks followed). */
  allowed: boolean;
  /** Only meaningful when `allowed`. */
  exists: boolean;
  isDirectory: boolean;
  /** The workspace is read-only: edits are refused there. */
  readOnly: boolean;
}

/** One folder the daemon allows sessions in (reply to `workspaces.list`). */
export interface WorkspaceInfo {
  /** Absolute path on the daemon's machine, as configured. */
  path: string;
  /** Last path segment; a label for pickers. */
  name: string;
  /** Edits are refused there (a read-only workspace). */
  readOnly: boolean;
  /** `vault` when the folder holds a `.geode`, `.obsidian` or `.vault` directory, else `folder`. */
  kind: 'vault' | 'folder';
  /** The daemon's preferred starting folder: its first read-write workspace. */
  isDefault: boolean;
}

export interface WorkspacesListReply {
  workspaces: WorkspaceInfo[];
}

/** A subfolder in a `path.list` reply. */
export interface PathListEntry {
  name: string;
  /** Absolute path (the requested path joined with `name`). */
  path: string;
}

/**
 * Reply to `path.list`. A path outside every workspace (or one that is not a
 * folder) yields no entries and, like `path.check`, nothing else: no names
 * from outside the workspaces are ever returned.
 */
export interface PathListReply {
  /** The requested path is inside a configured workspace. */
  allowed: boolean;
  entries: PathListEntry[];
  /** More subfolders exist than were returned. */
  truncated: boolean;
}

export const WIRE_IMAGE_MEDIA_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
/** Caps on one `session.send` / `session.prepareForSend`: the model API rejects larger images anyway. */
export const MAX_WIRE_IMAGES = 10;
export const MAX_WIRE_IMAGE_BASE64_CHARS = 7_000_000;
export const MAX_WIRE_IMAGES_TOTAL_CHARS = 14_000_000;
const MAX_WIRE_IMAGE_NAME = 256;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Check the `images` of a send. Returns a message naming the first problem, or null. Every element is
 * checked (a `null` or a non-object used to slip past an "is it an array" test and throw later, inside
 * the session driver). Unknown media types are refused rather than silently dropped.
 */
export function validateWireImages(images: unknown): string | null {
  if (images === undefined) return null;
  if (!Array.isArray(images)) return 'images must be an array';
  if (images.length > MAX_WIRE_IMAGES) return `at most ${MAX_WIRE_IMAGES} images per message`;
  let total = 0;
  for (let i = 0; i < images.length; i++) {
    const img: unknown = images[i];
    if (typeof img !== 'object' || img === null || Array.isArray(img)) return `images[${i}] must be an object`;
    const { base64, mediaType, name } = img as Record<string, unknown>;
    if (typeof mediaType !== 'string' || !WIRE_IMAGE_MEDIA_TYPES.includes(mediaType)) return `images[${i}].mediaType must be one of ${WIRE_IMAGE_MEDIA_TYPES.join(', ')}`;
    if (typeof base64 !== 'string' || base64.length === 0) return `images[${i}].base64 must be a non-empty string`;
    if (base64.length > MAX_WIRE_IMAGE_BASE64_CHARS) return `images[${i}] is too large (limit ${MAX_WIRE_IMAGE_BASE64_CHARS} base64 characters)`;
    if (!BASE64.test(base64)) return `images[${i}].base64 is not valid base64`;
    if (name !== undefined && (typeof name !== 'string' || name.length > MAX_WIRE_IMAGE_NAME)) return `images[${i}].name must be a string of at most ${MAX_WIRE_IMAGE_NAME} characters`;
    total += base64.length;
  }
  if (total > MAX_WIRE_IMAGES_TOTAL_CHARS) return 'images are too large in total';
  return null;
}

/** Reply to `file.read`. */
export interface FileReadReply {
  base64: string;
  mediaType: WireImage['mediaType'];
  /** Size of the file in bytes. */
  size: number;
}

/** Largest file `file.read` returns. */
export const FILE_READ_MAX_BYTES = 5 * 1024 * 1024;

/** At most this many subfolders are returned by one `path.list`. */
export const PATH_LIST_MAX_ENTRIES = 300;

export type ClientCommandType = ClientCommand['type'];

/** Every command type, for codec dispatch and exhaustiveness tests. */
export const CLIENT_COMMAND_TYPES: Record<ClientCommandType, true> = {
  hello: true,
  'session.open': true,
  'session.detach': true,
  'session.close': true,
  'session.list': true,
  'path.check': true,
  'workspaces.list': true,
  'path.list': true,
  'file.read': true,
  attach: true,
  ack: true,
  'session.send': true,
  'session.prepareForSend': true,
  'session.interrupt': true,
  'session.sendAgentMessage': true,
  'session.interruptAgent': true,
  'session.setModel': true,
  'session.setPermissionMode': true,
  'session.getContextUsage': true,
  'session.mcpServerStatus': true,
  'session.getUsageSnapshot': true,
  'resolve.permission': true,
  'resolve.question': true,
  'resolve.plan': true,
  'resolve.elicitation': true,
  'resolve.openTab': true,
  'tool.result': true,
  'tool.manifest': true,
  'creds.push': true,
  'repos.sync': true,
  'repos.status': true,
  'limits.get': true,
  'limits.set': true,
  'skills.sync': true,
  'skills.put': true,
  'skills.commit': true,
  'mcp.sync': true,
  'auth.signin.start': true,
  'auth.signin.code': true,
  'auth.signin.cancel': true,
  'thread.adopt': true,
  'thread.meta': true,
  'coordination.state': true,
};
