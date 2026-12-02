/**
 * Synthetic, minimized journals for the Phase 0 transcript-parity spike. One scenario per behavior the
 * ADR names; each is the smallest event sequence that exercises it. No real thread content.
 *
 * `user_message` entries are SYNTHESIZED: the journal has no user-side event today, so each one stands in
 * for the `session.send` command (its `messageId` is the command's `messageId`).
 */
import type { TranscriptEntry, TranscriptEvent } from '../../../src/protocol/transcript';

export const T0 = 1_800_000_000_000;

export class JournalBuilder {
  private seq = 0;
  private t = T0;
  readonly entries: TranscriptEntry[] = [];
  /** Advance the clock by `dt` ms and append. */
  ev(event: TranscriptEvent, dt = 250): this {
    this.t += dt;
    this.entries.push({ seq: ++this.seq, ts: this.t, event });
    return this;
  }
  user(text: string, messageId: string, images?: Array<{ mediaType: string; base64: string; name?: string }>, dt = 1_000): this {
    return this.ev({ name: 'user_message', args: { messageId, text, ...(images ? { images: images as never } : {}) } }, dt);
  }
  tokens(...ts: string[]): this { for (const x of ts) this.ev({ name: 'onToken', args: [x] } as never, 20); return this; }
  msg(content: string, toolCalls: unknown[] = []): this { return this.ev({ name: 'onMessage', args: [content, toolCalls] } as never); }
  done(cost = 0, sessionId = 'sess-1', meta?: unknown): this { return this.ev({ name: 'onDone', args: meta ? [sessionId, cost, 1, meta] : [sessionId, cost, 1] } as never); }
  state(turnInFlight: boolean): this { return this.ev({ name: 'session.state', args: { turnInFlight, hasPendingPermission: false, hostAttached: false } } as never, 5); }
}

export interface Scenario { name: string; category: string; entries: TranscriptEntry[] }

const tool = (name: string, summary: string, id: string) => ({ name, summary, toolUseId: id, timestamp: T0 });

export const SCENARIOS: Scenario[] = [
  {
    name: 'plain turn with streaming deltas',
    category: 'streaming',
    entries: new JournalBuilder().user('hi', 'u1').state(true).tokens('Hel', 'lo ', 'there').msg('Hello there').done(0.01).state(false).entries,
  },
  {
    name: 'tool calls, results and a tool-only message',
    category: 'tools',
    entries: new JournalBuilder().user('list files', 'u1').state(true)
      .ev({ name: 'onToolUse', args: [tool('Bash', 'ls', 'tu1')] } as never)
      .msg('', [tool('Bash', 'ls', 'tu1')])
      .ev({ name: 'onToolResult', args: ['tu1', 'success', 420] } as never)
      .ev({ name: 'onToolUse', args: [tool('Read', 'a.txt', 'tu2')] } as never)
      .msg('Reading', [tool('Read', 'a.txt', 'tu2')])
      .ev({ name: 'onToolResult', args: ['tu2', 'error', 12] } as never)
      .tokens('done').msg('All done').done(0.5).state(false).entries,
  },
  {
    name: 'tool result arrives for an old call (late settle)',
    category: 'tools',
    entries: new JournalBuilder().user('go', 'u1').msg('a', [tool('Bash', 'sleep', 'tu1')]).msg('b').msg('c')
      .ev({ name: 'onToolResult', args: ['tu1', 'success', 9000] } as never).done().entries,
  },
  {
    name: 'permission request opened and resolved',
    category: 'requests',
    entries: new JournalBuilder().user('rm -rf x', 'u1').state(true)
      .ev({ name: 'permission_request', args: { requestId: 'r1', toolName: 'Bash', detail: 'rm -rf x' } } as never)
      .ev({ name: 'request_resolved', args: { requestId: 'r1', by: 'client-a', outcome: 'resolved' } } as never, 4_000)
      .msg('removed').done().state(false).entries,
  },
  {
    name: 'question card opened, resolved by another client',
    category: 'requests',
    entries: new JournalBuilder().user('ask me', 'u1').state(true)
      .ev({ name: 'question_request', args: { requestId: 'q1', questions: [{ question: 'Pick?', header: 'Pick', options: [{ label: 'a', description: 'd' }], multiSelect: false }] } } as never)
      .ev({ name: 'request_resolved', args: { requestId: 'q1', outcome: 'resolved' } } as never, 3_000)
      .msg('ok').done().entries,
  },
  {
    name: 'plan card opened and the turn finishes',
    category: 'requests',
    entries: new JournalBuilder().user('plan it', 'u1').state(true)
      .ev({ name: 'plan_ready', args: { requestId: 'p1', planText: '1. do the thing' } } as never)
      .ev({ name: 'request_resolved', args: { requestId: 'p1', outcome: 'resolved' } } as never, 2_000)
      .msg('planned').done().entries,
  },
  {
    name: 'compaction between turns',
    category: 'compaction',
    entries: new JournalBuilder().user('one', 'u1').msg('r1').done()
      .ev({ name: 'onCompact', args: ['auto', 150000] } as never, 5_000)
      .user('two', 'u2').msg('r2').done().entries,
  },
  {
    name: 'interrupt rolls back the unanswered user message',
    category: 'interrupt',
    entries: new JournalBuilder().user('long task', 'u1').state(true).tokens('start').ev({ name: 'onInterrupted', args: ['sess-1'] } as never, 2_000).state(false)
      .user('again', 'u2').msg('fine').done().entries,
  },
  {
    name: 'two queued user messages, then interrupt',
    category: 'interrupt',
    entries: new JournalBuilder().user('first', 'u1').state(true).user('second', 'u2', undefined, 500).ev({ name: 'onInterrupted', args: ['sess-1'] } as never, 800).state(false).entries,
  },
  {
    name: 'queued turn: done with queuedTurnCount keeps the user message pending',
    category: 'interrupt',
    entries: new JournalBuilder().user('first', 'u1').user('second', 'u2', undefined, 300).msg('answer to first')
      .done(0, 'sess-1', { queuedTurnCount: 1, userMessageUuid: 'u1' }).msg('answer to second').done().entries,
  },
  {
    name: 'error ends the turn and keeps the user message',
    category: 'errors',
    entries: new JournalBuilder().user('boom', 'u1').state(true).tokens('x')
      .ev({ name: 'onError', args: [{ name: 'Error', message: 'API Error 500' }] } as never, 1_000).state(false).entries,
  },
  {
    name: 'auth required then retry from a new user turn',
    category: 'errors',
    entries: new JournalBuilder().user('hello', 'u1')
      .ev({ name: 'onAuthRetry', args: ['expired'] } as never)
      .ev({ name: 'onAuthRequired', args: ['Please sign in'] } as never, 1_000)
      .user('hello again', 'u2', undefined, 60_000).msg('hi').done().entries,
  },
  {
    name: 'reconnecting and rate-limit retry, cleared by progress',
    category: 'errors',
    entries: new JournalBuilder().user('go', 'u1').state(true)
      .ev({ name: 'onReconnecting', args: ['socket closed'] } as never)
      .ev({ name: 'onToken', args: ['back'] } as never, 3_000)
      .ev({ name: 'onRateLimitRetry', args: [1, 3, 5000] } as never, 1_000)
      .ev({ name: 'onStatus', args: ['requesting'] } as never, 5_000)
      .msg('ok').done().entries,
  },
  {
    name: 'images: user attachment and tool-result images attach to the next assistant message',
    category: 'images',
    entries: new JournalBuilder().user('look', 'u1', [{ mediaType: 'image/png', base64: 'AAAA', name: 'a.png' }]).state(true)
      .ev({ name: 'onToolResultImages', args: [[{ mediaType: 'image/png', data: 'BBBB' }]] } as never)
      .msg('I see it').done().entries,
  },
  {
    name: 'subagent task lifecycle',
    category: 'subagents',
    entries: new JournalBuilder().user('delegate', 'u1').state(true)
      .ev({ name: 'onTaskStarted', args: ['task1', 'explore', false, 'subagent', undefined, 'Explore'] } as never)
      .ev({ name: 'onTaskProgress', args: ['task1', 'reading', 'Read'] } as never, 4_000)
      .ev({ name: 'onTaskNotification', args: ['task1', 'completed', 'found it'] } as never, 4_000)
      .msg('delegated').done().entries,
  },
  {
    name: 'background (non-agent) task and usage',
    category: 'subagents',
    entries: new JournalBuilder().user('bg', 'u1')
      .ev({ name: 'onTaskStarted', args: ['bg1', 'npm test', true] } as never)
      .ev({ name: 'onUsage', args: [{ fake: 1 }] } as never, 2_000)
      .msg('started').done().entries,
  },
  {
    name: 'host tool unavailable notice (once per turn)',
    category: 'host-notices',
    entries: new JournalBuilder().user('use tool', 'u1').state(true)
      .ev({ name: 'tool.unavailable', args: { callId: 'c1', server: 'vault', tool: 'search', reason: 'detached' } } as never)
      .ev({ name: 'tool.unavailable', args: { callId: 'c2', server: 'vault', tool: 'search', reason: 'detached' } } as never)
      .msg('carried on').done().entries,
  },
  {
    name: 'background task notification on an idle thread becomes a notice row (src/main.ts), not while running',
    category: 'host-notices',
    entries: new JournalBuilder().user('bg', 'u1').state(true)
      .ev({ name: 'onTaskStarted', args: ['bg1', 'npm test', true] } as never)
      .ev({ name: 'onTaskNotification', args: ['bg1', 'completed', 'during turn'] } as never, 1_000)
      .msg('ok').done().state(false)
      .ev({ name: 'onTaskNotification', args: ['bg2', 'failed', 'after the turn'] } as never, 30_000).entries,
  },
  // ── Phase 1: the events the coordination plane journals ──────────────────────────────────────────────
  {
    name: 'coordination: daemon-minted ids, and the journaled notice is the only notice row',
    category: 'coordination',
    entries: new JournalBuilder().user('use tool', 'u1').state(true)
      .ev({ name: 'tool.unavailable', args: { callId: 'c1', server: 'vault', tool: 'search', reason: 'detached', noticed: true } } as never)
      .ev({ name: 'notice', args: { messageId: 'n-1', status: 'failed', text: 'Host tools unavailable: vault/search needs Geode, which was not connected, so the remote agent carried on without it. Open Geode on this computer and ask again.' } } as never)
      .ev({ name: 'onMessage', args: ['carried on', []], messageId: 'a-1' } as never).done().state(false)
      .ev({ name: 'onCompact', args: ['auto', 90000], messageId: 'c-1' } as never, 5_000).entries,
  },
  {
    name: 'coordination: control-plane writes bump the cursor, auto-title and auto-summary do not',
    category: 'coordination',
    entries: new JournalBuilder().user('hi', 'u1').msg('hello').done().state(false)
      .ev({ name: 'thread.meta', args: { field: 'goal', value: 'ship phase 1', bumpsCursor: true } } as never, 10_000)
      .ev({ name: 'thread.meta', args: { field: 'autoTitle', value: 'Phase 1', bumpsCursor: false } } as never, 10_000)
      .ev({ name: 'thread.meta', args: { field: 'autoSummary', value: 'shipping', bumpsCursor: false } } as never, 10_000)
      .ev({ name: 'thread.meta', args: { field: 'title', value: 'Renamed by a person', bumpsCursor: true } } as never, 10_000)
      .ev({ name: 'thread.meta', args: { field: 'model', value: 'opus', bumpsCursor: true } } as never, 10_000)
      .ev({ name: 'thread.meta', args: { field: 'permissionMode', value: 'acceptEdits', bumpsCursor: true } } as never, 10_000).entries,
  },
  {
    name: 'coordination: adoption seeds updatedAt (the previous home touched the thread after the last journaled event)',
    category: 'coordination',
    // Journal history, then a person renamed/reviewed the thread in Geode (updatedAt moved past every journaled event), then it was
    // adopted with that updatedAt as the seed. Without the seed the projection would fall back to the last event's time.
    entries: new JournalBuilder().user('earlier', 'u1').msg('reply').done().state(false)
      .ev({ name: 'thread.adopted', args: { homeEpoch: 1, seed: { updatedAt: T0 + 1_000 + 250 + 250 + 250 + 5 + 40_000, title: 'From Geode' } } } as never, 60_000)
      .user('continue', 'u2', undefined, 30_000).msg('ok').done().entries,
  },
  {
    name: 'assistant cost recorded on the last assistant message only',
    category: 'cost',
    entries: new JournalBuilder().user('x', 'u1').msg('a').msg('b').done(1.25).entries,
  },
  {
    name: 'idle gap: user message long after the last event (updatedAt assignment, not max)',
    category: 'cursor',
    entries: new JournalBuilder().user('early', 'u1').msg('a').done().user('much later', 'u2', undefined, 86_400_000).msg('b').done().entries,
  },
];
