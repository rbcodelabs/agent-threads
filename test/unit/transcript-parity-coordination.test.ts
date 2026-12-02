/**
 * Phase 0 parity harness, re-run against journals the REAL `ThreadHost` writes with `coordination.enabled` (so
 * `user_message`, stamped message ids, `thread.meta` and `notice` are the daemon's own, not synthesized). The projector must
 * agree with what Geode builds after every event, modulo ids (Geode mints random UUIDs; the daemon's are stamped).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyEntry, initialProjection, projectTranscript, type TranscriptEntry } from '../../src/protocol/transcript';
import type { TestDaemon } from '../helpers/daemonTestClient';
import { diffStep, type Discrepancy } from '../helpers/transcriptDiff';
import { installThreadSessionMock, makeOracle, type Oracle } from '../helpers/transcriptOracle';

installThreadSessionMock();
// The daemon pulls in the real ThreadSession through its Claude driver. Import it only AFTER the mock is installed, or the oracle's
// ThreadManager would be handed the real session (and try to start a Claude binary).
const { updateConfigFile } = await import('../../daemon/config');
const { SPEC, TestClient, sleep, startTestDaemon } = await import('../helpers/daemonTestClient');

let oracle: Oracle | null = null;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { oracle?.dispose(); oracle = null; while (cleanups.length) await cleanups.pop()!(); });

async function daemon(): Promise<TestDaemon> {
  const dataDir = mkdtempSync(join(tmpdir(), 'parity-coord-'));
  updateConfigFile(dataDir, { coordination: { enabled: true } });
  const td = await startTestDaemon({ dataDir, hostToolGraceMs: 20, hostToolTimeoutMs: 300 });
  cleanups.push(async () => { await td.cleanup(); rmSync(dataDir, { recursive: true, force: true }); });
  return td;
}

const nonId = (d: Discrepancy[]) => [...new Set(d.filter((x) => x.category !== 'identity').map((x) => `${x.category}|${x.field}`))].sort();

describe('projector vs Geode on a real coordination-enabled daemon journal', () => {
  it('echo, tokens, interrupt, error recovery, record writes and a journaled notice', async () => {
    const td = await daemon();
    const c = await TestClient.connect(td.daemon.url, td.adminToken);
    const tool = { name: 'read', description: 'd', inputSchema: { type: 'object' }, requiresApproval: false, server: 'google-docs' };
    await c.cmd('session.open', { threadId: 'p1', spec: { ...SPEC, hostTools: [tool] } });
    await c.cmd('attach', { ch: 't:p1', afterSeq: 0 });
    const run = async (text: string, id: string) => {
      const n = c.events().filter((e) => e.name === 'onDone' || e.name === 'onInterrupted').length;
      await c.cmd('session.send', { threadId: 'p1', text, userMessageUuid: id });
      await c.waitFor(() => c.events().filter((e) => e.name === 'onDone' || e.name === 'onInterrupted').length > n, 10_000, id);
      await sleep(30);
    };
    await run('hello world', 'u1');
    await run('/tokens 12 size=8', 'u2');
    await c.cmd('session.setModel', { threadId: 'p1', model: 'opus' });
    await c.cmd('thread.meta', { threadId: 'p1', field: 'goal', value: 'ship' });
    await c.cmd('thread.meta', { threadId: 'p1', field: 'autoTitle', value: 'Greeting' });
    await c.cmd('thread.meta', { threadId: 'p1', field: 'title', value: 'Renamed' });
    await c.cmd('session.send', { threadId: 'p1', text: '/hang', userMessageUuid: 'u3' });
    await c.waitFor((f) => f.type === 'event' && f.name === 'onToken' && f.args[0] === 'working... ', 5000, 'hang token');
    await c.cmd('session.interrupt', { threadId: 'p1' });
    await c.waitFor((f) => f.type === 'event' && f.name === 'onInterrupted', 5000, 'interrupted');
    await run('after the interrupt', 'u4');
    await c.close(); // no client: the host tool cannot be served, so the daemon journals the notice
    td.daemon.threads.send('p1', '/mcp google-docs read {}', 'u5');
    const journal = td.daemon.threads.journalFor('p1')!;
    const all = () => (journal.replay(0) as { entries: TranscriptEntry[] }).entries;
    for (let i = 0; i < 100 && !all().some((e) => e.event.name === 'notice'); i++) await sleep(30);
    for (let i = 0; i < 100 && all().filter((e) => e.event.name === 'onDone').length < 4; i++) await sleep(30);

    const entries = all();
    expect(entries.some((e) => e.event.name === 'user_message')).toBe(true);
    expect(entries.some((e) => e.event.name === 'thread.meta')).toBe(true);
    expect(entries.some((e) => e.event.name === 'notice')).toBe(true);

    // The last turn is driven with `/mcp ...`, which only the fake harness understands (Geode's own composer treats /mcp as a command),
    // so the oracle replays the journal up to it; the notice that turn produced is checked on the projector below.
    const lastTurnAt = entries.findIndex((e) => e.event.name === 'user_message' && e.event.args.messageId === 'u5');
    expect(lastTurnAt).toBeGreaterThan(0);
    const comparable = entries.slice(0, lastTurnAt);
    const createdAt = entries[0].ts - 1;
    oracle = await makeOracle(createdAt, 'live');
    const proj = initialProjection({ createdAt });
    const diffs: Discrepancy[] = [];
    for (const e of comparable) {
      const snap = await oracle.feed(e);
      applyEntry(proj, e);
      diffs.push(...diffStep({ thread: 'real', seq: e.seq, event: e.event.name, oracle: snap, projected: proj.thread }));
    }
    // eslint-disable-next-line no-console
    console.log(`[coordination] ${comparable.length} real journal events compared, non-id discrepancies: ${JSON.stringify(nonId(diffs))}`);
    // Show the first real discrepancies in the failure message itself (this runs on a queue worker too).
    expect(diffs.filter((d) => d.category !== 'identity').slice(0, 5).map((d) => `${d.seq} ${d.event} ${d.field} oracle=${JSON.stringify(d.oracle)} projected=${JSON.stringify(d.projected)}`)).toEqual([]);

    // The ids are the daemon's: user rows carry the send key, the others are the stamped UUIDs.
    const t = projectTranscript(entries, { createdAt });
    expect(t.messages.filter((m) => m.role === 'user').map((m) => m.id).slice(0, 2)).toEqual(['u1', 'u2']);
    expect(t.messages.filter((m) => m.role !== 'user').every((m) => /^[0-9a-f-]{36}$/.test(m.id))).toBe(true);
    expect(t.messages.filter((m) => m.role === 'notice')).toHaveLength(1);
    expect(t.messages.filter((m) => m.role === 'notice')[0].content).toContain('Host tools unavailable: google-docs/read');
    expect(t.meta).toMatchObject({ goal: 'ship', autoTitle: 'Greeting', title: 'Renamed', model: 'opus' });
  }, 30_000);
});
