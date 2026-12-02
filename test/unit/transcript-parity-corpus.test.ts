/**
 * Phase 0 spike, REAL corpus run. Skipped unless TRANSCRIPT_CORPUS_DATA points at a Geode plugin `data.json`.
 *
 * What it does, per Claude-harness thread that has a raw log (`Claude/logs/<thread>.jsonl`):
 *
 *  1. Replays the raw SDK events (what the SDK emitted) through the REAL `ThreadSession.pumpMessages` with the SDK
 *     `query()` mocked. The callbacks it fires are exactly what the daemon would journal for that thread
 *     (daemon/claudeDriver.ts forwards the same callbacks), so the capture is a faithful reconstruction of the
 *     journal's event stream. Entry `ts` = the raw log line's timestamp.
 *  2. Synthesizes `user_message` entries from the thread's persisted user messages (the journal has no such event today).
 *  3. Projects that journal with the pure projector, and compares:
 *       a. projector vs the REAL persisted Geode message list (data.json), aligned by role+content, over the window the raw log covers;
 *       b. projector vs the real ThreadManager fed the same journal (the oracle), updatedAt/status at EVERY event and the final list.
 *
 * Limits are reported, not hidden: the SDK stream has no token deltas in raw logs, no permission/plan/question requests
 * (those come from `canUseTool`, which the mocked SDK never calls), and a log may start after the thread did.
 *
 * Output goes to TRANSCRIPT_CORPUS_OUT (JSON). Nothing from the corpus is committed.
 *
 *   TRANSCRIPT_CORPUS_DATA=<vault>/.geode/plugins/claude-threads/data.json \
 *   TRANSCRIPT_CORPUS_LOGS=<vault>/Claude/logs \
 *   TRANSCRIPT_CORPUS_OUT=/tmp/corpus.json \
 *   npx vitest run test/unit/transcript-parity-corpus.test.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionCallbacks } from '../../src/ClaudeSession';
import type { ThreadSessionOptions } from '../../src/ThreadSession';
import type { ChatMessage } from '../../src/types';
import { toWireArg, CALLBACK_DISPOSITION } from '../../src/protocol';
import { applyEntry, initialProjection, type TranscriptEntry, type TranscriptEvent } from '../../src/protocol/transcript';
import { diffStep, type Discrepancy } from '../helpers/transcriptDiff';
import { installThreadSessionMock, makeOracle } from '../helpers/transcriptOracle';

const DATA = process.env.TRANSCRIPT_CORPUS_DATA;
const LOGS = process.env.TRANSCRIPT_CORPUS_LOGS;
const OUT = process.env.TRANSCRIPT_CORPUS_OUT ?? '/tmp/transcript-corpus.json';
const MAX_THREADS = Number(process.env.TRANSCRIPT_CORPUS_MAX ?? 1000);

// ── controllable SDK stream (see thread-session-tool-only-messages.test.ts) ──
function makeChannel() {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(v: IteratorResult<Record<string, unknown>>) => void> = [];
  let closed = false;
  return {
    push(msg: Record<string, unknown>) {
      if (waiters.length > 0) waiters.shift()!({ value: msg, done: false });
      else queue.push(msg);
    },
    close() { closed = true; while (waiters.length > 0) waiters.shift()!({ value: undefined as never, done: true }); },
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<Record<string, unknown>>> => {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
          if (closed) return Promise.resolve({ value: undefined as never, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
}
const sdk = vi.hoisted(() => ({ out: null as AsyncIterable<Record<string, unknown>> | null }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => {
    const out = sdk.out!;
    return {
      [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
      close: () => {}, interrupt: async () => {}, supportedModels: async () => [], supportedAgents: async () => [],
      getContextUsage: async () => null, setPermissionMode: async () => {}, setModel: async () => {},
    };
  },
}));

// The ThreadManager oracle gets a mocked ThreadSession; capture below loads the REAL one with importActual.
installThreadSessionMock();

const tick = () => new Promise<void>((r) => setImmediate(r));
async function settle(n = 4): Promise<void> { for (let i = 0; i < n; i++) await tick(); }

interface RawLine { ts: string; type: string; event: Record<string, unknown> }

/** Reconstruct the journal's event stream for one thread from its raw SDK log. */
async function captureJournal(lines: RawLine[]): Promise<{ entries: Array<{ ts: number; event: TranscriptEvent }>; sdkEvents: number }> {
  const { ThreadSession } = await vi.importActual<typeof import('../../src/ThreadSession')>('../../src/ThreadSession');
  const out: Array<{ ts: number; event: TranscriptEvent }> = [];
  let cur = 0;
  const callbacks: Record<string, unknown> = {
    onPermissionRequest: async () => true,
    onAskUserQuestion: async () => ({}),
    onOpenNewTab: async () => ({ threadId: '', title: '' }),
  };
  for (const name of Object.keys(CALLBACK_DISPOSITION)) {
    if (CALLBACK_DISPOSITION[name as keyof SessionCallbacks] !== 'event') continue;
    callbacks[name] = (...args: unknown[]) => { out.push({ ts: cur, event: { name, args: args.map(toWireArg) } as TranscriptEvent }); };
  }
  const channel = makeChannel();
  sdk.out = channel;
  const session = new ThreadSession('/fake/claude');
  await session.start({ claudePath: '/fake/claude', cwd: '/tmp', permissionMode: 'default', extraEnvRaw: '', callbacks } as unknown as ThreadSessionOptions);
  let n = 0;
  for (const l of lines) {
    const ev = l.event;
    if (!ev || typeof ev.type !== 'string') continue;
    // Only what the SDK emitted. The raw log also holds non-Claude shapes; skip anything the pump has no case for.
    if (!['assistant', 'user', 'result', 'system', 'tool_progress', 'rate_limit_event', 'tool_use_summary'].includes(ev.type)) continue;
    cur = Date.parse(l.ts);
    channel.push(ev);
    n++;
    await settle(2);
  }
  channel.close();
  await settle(4);
  session.close();
  return { entries: out, sdkEvents: n };
}

type Align = { samples: string[];  geodeOnlyByRole: Record<string, number>; projectedOnlyByRole: Record<string, number>; geodeOnly: number; projectedOnly: number; matched: number; fieldDiffs: Record<string, number>; examples: string[] };

/** Align two message lists by role+content (a long common subsequence over a bounded window), then compare matched pairs. */
function align(geode: ChatMessage[], proj: ChatMessage[]): Align {
  const key = (m: ChatMessage) => `${m.role}\u0000${m.content}\u0000${(m.toolCalls ?? []).map((t) => t.toolUseId ?? t.name).join(',')}`;
  const a = geode.map(key);
  const b = proj.map(key);
  // Greedy two-pointer with lookahead: messages are in the same order on both sides, differences are insertions/deletions.
  const matchedPairs: Array<[number, number]> = [];
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    let found = -1;
    for (let k = j; k < Math.min(b.length, j + 40); k++) if (b[k] === a[i]) { found = k; break; }
    if (found >= 0) { matchedPairs.push([i, found]); j = found + 1; }
  }
  const fieldDiffs: Record<string, number> = {};
  const examples: string[] = [];
  const bump = (k: string, ex?: string) => { fieldDiffs[k] = (fieldDiffs[k] ?? 0) + 1; if (ex && examples.length < 6) examples.push(ex); };
  for (const [i, k] of matchedPairs) {
    const g = geode[i];
    const p = proj[k];
    const dt = Math.abs(g.timestamp - p.timestamp);
    if (dt > 2_000) bump('timestamp>2s', `${g.role} ts geode=${g.timestamp} proj=${p.timestamp}`);
    else if (dt > 50) bump('timestamp 50ms-2s');
    else if (dt > 5) bump('timestamp 5-50ms');
    else if (dt > 0) bump('timestamp 1-5ms');
    else bump('timestamp exact');
    if ((g.cost ?? 0) !== (p.cost ?? 0)) bump('cost', `cost geode=${g.cost} proj=${p.cost}`);
    if (g.compactTrigger !== p.compactTrigger) bump('compactTrigger');
    const gs = (g.toolCalls ?? []).map((t) => `${t.name}:${t.status ?? ''}`).join(',');
    const ps = (p.toolCalls ?? []).map((t) => `${t.name}:${t.status ?? ''}`).join(',');
    if (gs !== ps) bump('toolCalls.status', `tool status geode=[${gs.slice(0, 80)}] proj=[${ps.slice(0, 80)}]`);
    if ((g.toolResultImages?.length ?? 0) !== (p.toolResultImages?.length ?? 0)) bump('toolResultImages');
    if ((g.images?.length ?? 0) !== (p.images?.length ?? 0)) bump('images');
  }
  const gm = new Set(matchedPairs.map((x) => x[0]));
  const pm = new Set(matchedPairs.map((x) => x[1]));
  const geodeOnlyByRole: Record<string, number> = {};
  geode.forEach((m, i) => { if (!gm.has(i)) geodeOnlyByRole[m.role] = (geodeOnlyByRole[m.role] ?? 0) + 1; });
  const projectedOnlyByRole: Record<string, number> = {};
  proj.forEach((m, i) => { if (!pm.has(i)) projectedOnlyByRole[m.role] = (projectedOnlyByRole[m.role] ?? 0) + 1; });
  const samples: string[] = [];
  geode.forEach((m, i) => { if (!gm.has(i) && samples.length < 12) samples.push(`G ${m.role} #${i} ts=${m.timestamp} tools=[${(m.toolCalls ?? []).map((t) => t.name).join(",")}] len=${m.content.length} ${JSON.stringify(m.content.slice(0, 70))}`); });
  proj.forEach((m, i) => { if (!pm.has(i) && samples.length < 16) samples.push(`P ${m.role} #${i} ts=${m.timestamp} tools=[${(m.toolCalls ?? []).map((t) => t.name).join(",")}] len=${m.content.length} ${JSON.stringify(m.content.slice(0, 70))}`); });
  return { samples, geodeOnlyByRole, projectedOnlyByRole, geodeOnly: a.length - matchedPairs.length, projectedOnly: b.length - matchedPairs.length, matched: matchedPairs.length, fieldDiffs, examples };
}

describe.skipIf(!DATA || !LOGS || !existsSync(DATA))('real corpus', () => {
  it('projects every Claude thread with a raw log and diffs against Geode', async () => {
    const data = JSON.parse(readFileSync(DATA!, 'utf8')) as { threads: Array<Record<string, any>> };
    const report: unknown[] = [];
    let used = 0;
    for (const t of data.threads) {
      if ((t.agentHarness ?? 'claude') !== 'claude' || used >= MAX_THREADS) continue;
      const logPath = join(LOGS!, `${t.id}.jsonl`);
      if (!existsSync(logPath)) continue;
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as RawLine]; } catch { return []; } });
      if (lines.length === 0) continue;
      used++;
      const firstTs = Date.parse(lines[0].ts);
      const lastTs = Date.parse(lines[lines.length - 1].ts);
      const messages = (t.messages ?? []) as ChatMessage[];
      // Window: the raw log's lifetime (messages before it have no journal source).
      const windowMsgs = messages.filter((m) => m.timestamp >= firstTs - 2_000 && m.timestamp <= lastTs + 60_000);
      const t0 = Date.now();
      const cap = await captureJournal(lines);
      const users = windowMsgs.filter((m) => m.role === 'user');
      const base: Array<{ ts: number; event: TranscriptEvent }> = [
        ...cap.entries,
        ...users.map((u) => ({ ts: u.timestamp, event: { name: 'user_message', args: { messageId: u.id, text: u.content, ...(u.images?.length ? { images: u.images } : {}) } } as TranscriptEvent })),
      ].map((e, i) => ({ ...e, i })).sort((x, y) => x.ts - y.ts || x.i - y.i);
      // The daemon journals `session.state` around every turn; the raw log has none, so synthesize it (true when a user turn
      // starts, false when a turn ends without a queued continuation).
      const state = (turnInFlight: boolean, ts: number): { ts: number; event: TranscriptEvent } => ({ ts, event: { name: 'session.state', args: { turnInFlight, hasPendingPermission: false, hostAttached: false } } as TranscriptEvent });
      const withState: Array<{ ts: number; event: TranscriptEvent }> = [];
      for (const e of base) {
        withState.push({ ts: e.ts, event: e.event });
        const n = e.event.name;
        const a0 = e.event.args as unknown as unknown[];
        if (n === 'user_message') withState.push(state(true, e.ts));
        else if (n === 'onInterrupted' || n === 'onError') withState.push(state(false, e.ts));
        else if (n === 'onDone' && !((a0[3] as { queuedTurnCount?: number } | undefined)?.queuedTurnCount)) withState.push(state(false, e.ts));
      }
      const merged: TranscriptEntry[] = withState.map((e, i) => ({ ...e, seq: i + 1 }));

      const created = Math.min(firstTs, users[0]?.timestamp ?? firstTs) - 1;
      const proj = initialProjection({ createdAt: created });
      const oracle = await makeOracle(created, 'live');
      const stepDiffs: Discrepancy[] = [];
      let stepsWithCursorDiff = 0;
      for (const e of merged) {
        applyEntry(proj, e);
        const snap = await oracle.feed(e, false);
        const d = diffStep({ thread: t.id, seq: e.seq, event: e.event.name, oracle: snap, projected: { ...proj.thread, messages: [] } })
          .filter((x) => x.field === 'updatedAt' || x.field === 'status' || x.field === 'lastError');
        if (d.length) { stepsWithCursorDiff++; if (stepDiffs.length < 5) stepDiffs.push(...d.slice(0, 1)); }
      }
      const finalSnap = oracle.snapshot(merged.length);
      oracle.dispose();
      const final = diffStep({ thread: t.id, seq: merged.length, event: 'final', oracle: finalSnap, projected: proj.thread });
      const finalByField: Record<string, number> = {};
      for (const d of final) { const k = `${d.category}|${d.field.replace(/\[\d+\]/g, '[]')}`; finalByField[k] = (finalByField[k] ?? 0) + 1; }

      const vsReal = align(windowMsgs, proj.thread.messages);
      report.push({
        id: String(t.id).slice(0, 8),
        rawLines: lines.length, sdkEvents: cap.sdkEvents, journalEvents: merged.length,
        geodeMessagesTotal: messages.length, geodeMessagesInWindow: windowMsgs.length, projectedMessages: proj.thread.messages.length,
        oracleMessages: finalSnap.messages.length,
        vsOracle: { stepsWithStatusOrCursorDiff: stepsWithCursorDiff, steps: merged.length, finalByField, examples: stepDiffs.map((d) => `${d.field} @${d.event}: oracle=${JSON.stringify(d.oracle)} proj=${JSON.stringify(d.projected)}`) },
        vsRealGeode: { ...vsReal },
        realUpdatedAt: t.updatedAt, projectedUpdatedAt: proj.thread.updatedAt, oracleUpdatedAt: finalSnap.updatedAt,
        realStatus: t.status, projectedStatus: proj.thread.status,
        seconds: Math.round((Date.now() - t0) / 100) / 10,
      });
      writeFileSync(OUT, JSON.stringify(report, null, 1));
    }
    expect(used).toBeGreaterThan(0);
  }, 3_600_000);
});
