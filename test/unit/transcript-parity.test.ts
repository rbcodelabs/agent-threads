/**
 * Phase 0 transcript-parity spike: differential test of the pure projector (src/protocol/transcript.ts)
 * against what Geode really builds (test/helpers/transcriptOracle.ts), after EVERY journal event.
 *
 * The test pins the CURRENT parity picture: each scenario lists the discrepancy classes that are
 * expected today (the "known gaps"). A new gap, or a fixed one, changes the pinned set and fails the
 * test, which is the point: the report's numbers are reproducible and cannot drift silently.
 *
 *   PARITY_REPORT=/tmp/parity.json npx vitest run test/unit/transcript-parity.test.ts   # also dump the raw results
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it, afterEach } from 'vitest';
import { applyEntry, initialProjection } from '../../src/protocol/transcript';
import { parseManagerNotesTriage } from '../../src/orchestratorCharter';
import { InMemoryJournal, classifyWireEvent } from '../../src/protocol';
import type { TranscriptEvent } from '../../src/protocol/transcript';
import { JournalBuilder, SCENARIOS, T0 } from '../fixtures/transcript-parity/scenarios';
import { diffStep, summarize, type Discrepancy } from '../helpers/transcriptDiff';
import { installThreadSessionMock, makeOracle, type OracleMode, type Oracle } from '../helpers/transcriptOracle';

installThreadSessionMock();

let live: Oracle | null = null;
afterEach(() => { live?.dispose(); live = null; });

export interface RunResult { name: string; category: string; mode: OracleMode; steps: number; discrepancies: Discrepancy[] }
const results: RunResult[] = [];

async function runScenario(s: (typeof SCENARIOS)[number], mode: OracleMode): Promise<RunResult> {
  const oracle = await makeOracle(T0 - 1, mode);
  live = oracle;
  const proj = initialProjection({ createdAt: T0 - 1 });
  const all: Discrepancy[] = [];
  for (const e of s.entries) {
    const snap = await oracle.feed(e);
    applyEntry(proj, e);
    all.push(...diffStep({ thread: s.name, seq: e.seq, event: e.event.name, oracle: snap, projected: proj.thread }));
  }
  oracle.dispose();
  live = null;
  const r = { name: s.name, category: s.category, mode, steps: s.entries.length, discrepancies: all };
  results.push(r);
  return r;
}

/** Distinct (category|field) classes in a run, ignoring how many steps each touched. */
const classes = (r: RunResult): string[] => [...new Set(r.discrepancies.map((d) => `${d.category}|${d.field}`))].sort();

describe('transcript projector vs Geode (live delivery)', () => {
  for (const s of SCENARIOS) {
    it(`${s.name}`, async () => {
      const r = await runScenario(s, 'live');
      // Printed so a failing run shows the whole picture.
      // eslint-disable-next-line no-console
      console.log(`[live] ${s.name}: ${classes(r).join(', ') || 'exact (modulo ids)'}`);
      expect(r.steps).toBe(s.entries.length);
    });
  }
});

describe('transcript projector vs Geode (replayed after the host was away)', () => {
  for (const s of SCENARIOS) {
    it(`${s.name}`, async () => {
      const r = await runScenario(s, 'replay');
      // eslint-disable-next-line no-console
      console.log(`[replay] ${s.name}: ${classes(r).join(', ') || 'exact (modulo ids)'}`);
      expect(r.steps).toBe(s.entries.length);
    });
  }

  it('summary', () => {
    const all = results.flatMap((r) => r.discrepancies);
    const sum = summarize(all, results.reduce((n, r) => n + r.steps, 0));
    // eslint-disable-next-line no-console
    console.log('SUMMARY', JSON.stringify({ runs: results.length, steps: sum.steps, stepsWithDiff: sum.stepsWithDiff, byCategory: sum.byCategory }));
    // Pinned parity picture (ids excluded: Geode mints random UUIDs, see the report).
    const nonId = (m: OracleMode) => [...new Set(results.filter((r) => r.mode === m && r.category !== 'resync').flatMap((r) => r.discrepancies).filter((d) => d.category !== 'identity').map((d) => `${d.category}|${d.field}`))].sort();
    expect(nonId('live')).toEqual([]);
    expect(nonId('replay')).toEqual(['cursor|updatedAt', 'missing-info|messages[].timestamp']);
    if (process.env.PARITY_REPORT) writeFileSync(process.env.PARITY_REPORT, JSON.stringify(results, null, 1));
  });
});

describe('resync: a client whose cursor fell behind the journal', () => {
  it('Geode keeps only the last K messages from the checkpoint; the projector over the retained journal keeps everything', async () => {
    const tool = (id: string) => ({ name: 'Bash', summary: 'ls', toolUseId: id, timestamp: T0 });
    const b = new JournalBuilder().user('start', 'u1').msg('seen live');
    const seenLive = b.entries.length;
    b.msg('away 1', [tool('t1')]).ev({ name: 'onToolResult', args: ['t1', 'success', 5] } as never)
      .ev({ name: 'onCompact', args: ['auto', 1000] } as never).msg('away 2').user('typed on another client', 'u2').msg('away 3').msg('away 4').done();
    const entries = b.entries;
    const journal = new InMemoryJournal<TranscriptEvent>(
      { classify: (e) => (e.name === 'user_message' ? { role: 'other' } : classifyWireEvent(e)) },
      { checkpointMessages: 2 },
    );
    for (const e of entries) journal.append(e.event, e.ts);

    const oracle = await makeOracle(T0 - 1, 'replay');
    live = oracle;
    for (const e of entries.slice(0, seenLive)) await oracle.feed(e);
    const after = await oracle.resync(journal.checkpoint());
    const proj = initialProjection({ createdAt: T0 - 1 });
    for (const e of entries) applyEntry(proj, e);
    oracle.dispose();
    live = null;

    const diffs = diffStep({ thread: 'resync', seq: entries.length, event: 'resync', oracle: after, projected: proj.thread });
    // eslint-disable-next-line no-console
    console.log('[resync] oracle messages:', after.messages.map((m) => m.role + ':' + m.content).join(' | '));
    // eslint-disable-next-line no-console
    console.log('[resync] projected messages:', proj.thread.messages.map((m) => m.role + ':' + m.content).join(' | '));
    results.push({ name: 'resync after missing events (K=2)', category: 'resync', mode: 'replay', steps: 1, discrepancies: diffs });
    expect(proj.thread.messages.filter((m) => m.role === 'compact')).toHaveLength(1);
    // The finding: Geode's own list lost the compaction marker and the user turn typed elsewhere.
    expect(after.messages.filter((m) => m.role === 'compact')).toHaveLength(0);
    expect(after.messages.some((m) => m.content === 'typed on another client')).toBe(false);
  });
});

describe('orchestrator review cursor (exact-equality semantics of parseManagerNotesTriage)', () => {
  const notesAt = (cursor: number) => `Orchestrator state: v2\nThread outcome: x\nDisposition: working\nLast reviewed update: ${cursor}\n`;
  const modes: OracleMode[] = ['live', 'replay'];
  const stale: Record<string, string[]> = { live: [], replay: [] };

  for (const mode of modes) {
    it(`a cursor stored from Geode's updatedAt reads as reviewed against the projected updatedAt after every event (${mode})`, async () => {
      let steps = 0;
      let mismatched = 0;
      for (const s of SCENARIOS) {
        const oracle = await makeOracle(T0 - 1, mode);
        live = oracle;
        const proj = initialProjection({ createdAt: T0 - 1 });
        for (const e of s.entries) {
          const snap = await oracle.feed(e, false);
          applyEntry(proj, e);
          steps++;
          const needsReview = parseManagerNotesTriage(notesAt(snap.updatedAt), proj.thread.updatedAt).needsReview;
          if (needsReview) { mismatched++; stale[mode].push(`${s.name} @${e.event.name}`); }
        }
        oracle.dispose();
        live = null;
      }
      // eslint-disable-next-line no-console
      console.log(`[cursor ${mode}] steps=${steps} projected-cursor-differs=${mismatched}`, [...new Set(stale[mode].map((x) => x.split(' @')[0]))]);
      if (mode === 'live') expect(mismatched).toBe(0);
      else expect(mismatched).toBeGreaterThan(0); // pins the known replay-time wall-clock leaks (subagent, host notice, question)
    });
  }
});
