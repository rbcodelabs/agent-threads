/**
 * Phase 1 additions to the transcript projector (src/protocol/transcript.ts): daemon-minted message ids,
 * journaled notices, `thread.meta` cursor rules and adoption seeding. The Phase 0 parity tests keep covering
 * everything that was already journaled.
 */
import { describe, expect, it } from 'vitest';
import { applyEntry, initialProjection, projectTranscript, type TranscriptEntry } from '../../src/protocol/transcript';
import { metaBumpsCursor } from '../../src/protocol';

const T0 = 1_000_000;
let seq = 0;
const at = (ts: number, event: TranscriptEntry['event']): TranscriptEntry => ({ seq: ++seq, ts, event });
const fresh = () => { seq = 0; };

describe('daemon-minted message ids', () => {
  it('uses the messageId stamped on assistant, compact and notice rows', () => {
    fresh();
    const entries: TranscriptEntry[] = [
      at(T0 + 1, { name: 'user_message', args: { messageId: 'u1', text: 'hi' } }),
      at(T0 + 2, { name: 'onMessage', args: ['hello', []], messageId: 'a-uuid' } as TranscriptEntry['event']),
      at(T0 + 3, { name: 'onCompact', args: ['auto', 100], messageId: 'c-uuid' } as TranscriptEntry['event']),
      at(T0 + 4, { name: 'notice', args: { messageId: 'n-uuid', status: 'failed', text: 'tool gone' } }),
    ];
    const t = projectTranscript(entries, { createdAt: T0 });
    expect(t.messages.map((m) => [m.role, m.id])).toEqual([['user', 'u1'], ['assistant', 'a-uuid'], ['compact', 'c-uuid'], ['notice', 'n-uuid']]);
    expect(t.messages[3]).toMatchObject({ content: 'tool gone', noticeStatus: 'failed', timestamp: T0 + 4 });
  });

  it('falls back to the seq-derived id for rows journaled before the plane existed', () => {
    fresh();
    const t = projectTranscript([at(T0 + 1, { name: 'onMessage', args: ['old', []] })], { createdAt: T0 });
    expect(t.messages[0].id).toBe('m1');
  });

  it('a journaled notice replaces the notice a tool.unavailable would have synthesized', () => {
    fresh();
    const t = projectTranscript([
      at(T0 + 1, { name: 'tool.unavailable', args: { callId: 'c', server: 's', tool: 't', reason: 'detached', noticed: true } as never }),
      at(T0 + 2, { name: 'notice', args: { messageId: 'n1', status: 'failed', text: 'x' } }),
    ], { createdAt: T0 });
    expect(t.messages.filter((m) => m.role === 'notice')).toHaveLength(1);
  });
});

describe('thread.meta and the review cursor', () => {
  it('control-plane writes bump updatedAt; auto-title and auto-summary do not', () => {
    fresh();
    const t = projectTranscript([
      at(T0 + 10, { name: 'thread.meta', args: { field: 'goal', value: 'ship it', bumpsCursor: true } }),
      at(T0 + 20, { name: 'thread.meta', args: { field: 'autoTitle', value: 'Ship it', bumpsCursor: false } }),
      at(T0 + 30, { name: 'thread.meta', args: { field: 'autoSummary', value: 'summary', bumpsCursor: false } }),
    ], { createdAt: T0 });
    expect(t.updatedAt).toBe(T0 + 10);
    expect(t.meta).toEqual({ goal: 'ship it', autoTitle: 'Ship it', autoSummary: 'summary' });
  });

  it('a user rename bumps, and the daemon rule matches the projector for every field', () => {
    fresh();
    const t = projectTranscript([at(T0 + 5, { name: 'thread.meta', args: { field: 'title', value: 'New', bumpsCursor: true } })], { createdAt: T0 });
    expect(t.updatedAt).toBe(T0 + 5);
    expect(['goal', 'project', 'cwd', 'model', 'permissionMode', 'title', 'harness'].every((f) => metaBumpsCursor(f as never))).toBe(true);
    expect(metaBumpsCursor('autoTitle')).toBe(false);
    expect(metaBumpsCursor('autoSummary')).toBe(false);
  });

  it('trusts the event flag, not the field name (the daemon already decided)', () => {
    fresh();
    const t = projectTranscript([at(T0 + 5, { name: 'thread.meta', args: { field: 'goal', value: 'g', bumpsCursor: false } })], { createdAt: T0 });
    expect(t.updatedAt).toBe(T0);
  });
});

describe('adoption seeds updatedAt', () => {
  it('projected updatedAt = max(seed, projected)', () => {
    fresh();
    const seedHigh = projectTranscript([
      at(T0 + 1, { name: 'thread.adopted', args: { homeEpoch: 1, seed: { updatedAt: T0 + 9_000 } } }),
      at(T0 + 2, { name: 'user_message', args: { messageId: 'u', text: 'hi' } }),
      at(T0 + 3, { name: 'onMessage', args: ['x', []] }),
    ], { createdAt: T0 });
    expect(seedHigh.updatedAt).toBe(T0 + 9_000);
    expect(seedHigh.homeEpoch).toBe(1);
    fresh();
    const seedLow = projectTranscript([
      at(T0 + 1, { name: 'thread.adopted', args: { homeEpoch: 1, seed: { updatedAt: T0 + 2 } } }),
      at(T0 + 50, { name: 'onMessage', args: ['x', []] }),
    ], { createdAt: T0 });
    expect(seedLow.updatedAt).toBe(T0 + 50);
  });

  it('user_message assignment can never drop updatedAt below the seed', () => {
    fresh();
    const st = initialProjection({ createdAt: T0 });
    applyEntry(st, at(T0 + 1, { name: 'thread.adopted', args: { homeEpoch: 2, seed: { updatedAt: T0 + 500, title: 'Old' } } }));
    applyEntry(st, at(T0 + 2, { name: 'user_message', args: { messageId: 'u', text: 'hi' } }));
    expect(st.thread.updatedAt).toBe(T0 + 500);
  });

  it('a replayed seq is still ignored', () => {
    fresh();
    const st = initialProjection({ createdAt: T0 });
    const e = at(T0 + 1, { name: 'thread.adopted', args: { homeEpoch: 1, seed: { updatedAt: T0 + 7 } } });
    applyEntry(st, e);
    applyEntry(st, e);
    expect(st.thread.updatedAt).toBe(T0 + 7);
  });
});
