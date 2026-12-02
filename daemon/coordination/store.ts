/**
 * The coordination plane's durable state: a write-ahead log plus a periodic snapshot, in plain files (no native
 * dependency, no database).
 *
 *   <dir>/wal.ndjson     one `{n, op}` per line, fsynced before `apply` returns
 *   <dir>/snapshot.json  `{n, state}` written atomically every `snapshotEvery` ops, after which the WAL is emptied
 *
 * Recovery = load the snapshot, then replay WAL lines with `n` greater than the snapshot's. A crash between writing the
 * snapshot and emptying the WAL is harmless (those lines are at or below the snapshot's `n` and skipped), and a torn
 * last line (crash mid-write) is discarded. State changes ONLY through `apply`, so the log is the whole history.
 *
 * What lives here is the registry (who is whose child, role, state, last result), the spawn stamps behind the rate cap
 * and the needs-you inbox. The journals stay the record of what a thread said and did.
 */
import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordinationThread, InboxItem } from '../../src/protocol';
import { ensureDir, writeFileAtomic } from '../fsutil';

export interface CoordState {
  threads: Record<string, CoordinationThread>;
  /** Spawn times per parent, newest last; only the last hour is kept. */
  spawns: Array<{ parentId: string; at: number }>;
  inbox: InboxItem[];
}

export type CoordOp =
  | { t: 'thread.put'; thread: CoordinationThread }
  | { t: 'thread.patch'; threadId: string; patch: Partial<Omit<CoordinationThread, 'threadId' | 'children'>> }
  | { t: 'spawn'; parentId: string; at: number }
  | { t: 'inbox.add'; item: InboxItem }
  | { t: 'inbox.resolve'; id: string };

export const SPAWN_STAMP_KEEP_MS = 3_600_000;
export const DEFAULT_SNAPSHOT_EVERY = 200;

export function emptyCoordState(): CoordState {
  return { threads: {}, spawns: [], inbox: [] };
}

/** The reducer. Pure; throws for an op that names a thread nobody registered (a bug, not a state). */
export function reduce(state: CoordState, op: CoordOp): void {
  switch (op.t) {
    case 'thread.put': {
      const incoming = op.thread;
      const prev = state.threads[incoming.threadId];
      state.threads[incoming.threadId] = { ...incoming, children: prev?.children ?? incoming.children ?? [] };
      const parent = incoming.parentId ? state.threads[incoming.parentId] : undefined;
      if (parent && !parent.children.includes(incoming.threadId)) parent.children.push(incoming.threadId);
      return;
    }
    case 'thread.patch': {
      const t = state.threads[op.threadId];
      if (!t) throw new Error(`coordination: unknown thread ${op.threadId}`);
      Object.assign(t, op.patch);
      return;
    }
    case 'spawn': {
      state.spawns.push({ parentId: op.parentId, at: op.at });
      const floor = op.at - SPAWN_STAMP_KEEP_MS;
      state.spawns = state.spawns.filter((s) => s.at >= floor);
      return;
    }
    case 'inbox.add':
      state.inbox.push(op.item);
      return;
    case 'inbox.resolve': {
      const item = state.inbox.find((i) => i.id === op.id);
      if (item) item.resolved = true;
      return;
    }
  }
}

export interface CoordinationStoreOptions {
  snapshotEvery?: number;
}

export class CoordinationStore {
  readonly state: CoordState;
  private n = 0;
  private sinceSnapshot = 0;
  private fd: number | null = null;
  private readonly walPath: string;
  private readonly snapPath: string;
  private readonly snapshotEvery: number;

  constructor(readonly dir: string, options: CoordinationStoreOptions = {}) {
    ensureDir(dir);
    this.walPath = join(dir, 'wal.ndjson');
    this.snapPath = join(dir, 'snapshot.json');
    this.snapshotEvery = options.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY;
    this.state = emptyCoordState();
    this.load();
  }

  /** Make the op durable, then fold it into the state. */
  apply(op: CoordOp): void {
    // Validate against a scratch copy first so a bad op is never written to the log.
    reduce(structuredClone(this.state), op);
    this.n += 1;
    const fd = this.openWal();
    writeSync(fd, `${JSON.stringify({ n: this.n, op })}\n`);
    fsyncSync(fd);
    reduce(this.state, op);
    if (++this.sinceSnapshot >= this.snapshotEvery) this.snapshotNow();
  }

  snapshotNow(): void {
    writeFileAtomic(this.snapPath, JSON.stringify({ n: this.n, state: this.state }));
    const fd = this.openWal();
    ftruncateSync(fd, 0);
    fsyncSync(fd);
    this.sinceSnapshot = 0;
  }

  close(): void {
    if (this.fd !== null) { try { closeSync(this.fd); } catch { /* already closed */ } this.fd = null; }
  }

  private openWal(): number {
    if (this.fd === null) this.fd = openSync(this.walPath, 'a', 0o600);
    return this.fd;
  }

  private load(): void {
    let snapN = 0;
    if (existsSync(this.snapPath)) {
      const snap = JSON.parse(readFileSync(this.snapPath, 'utf8')) as { n: number; state: CoordState };
      snapN = snap.n;
      Object.assign(this.state, { threads: snap.state.threads, spawns: snap.state.spawns, inbox: snap.state.inbox });
    }
    this.n = snapN;
    if (!existsSync(this.walPath)) return;
    const raw = readFileSync(this.walPath, 'utf8');
    const lines = raw.split('\n');
    let goodBytes = 0;
    let torn = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isLast = i === lines.length - 1;
      if (line === '') { goodBytes += isLast ? 0 : 1; continue; }
      let rec: { n: number; op: CoordOp } | null = null;
      try { rec = JSON.parse(line) as { n: number; op: CoordOp }; } catch { rec = null; }
      if (!rec || typeof rec.n !== 'number') { torn = true; break; }
      goodBytes += Buffer.byteLength(line) + (isLast ? 0 : 1);
      if (rec.n <= snapN) continue;
      try { reduce(this.state, rec.op); } catch { /* an op the reducer refuses was never applied before the crash either */ }
      this.n = rec.n;
      this.sinceSnapshot++;
    }
    if (torn) {
      // Cut the file back to the last whole record so the next append does not follow garbage.
      const fd = openSync(this.walPath, 'r+');
      try { ftruncateSync(fd, goodBytes); fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
}
