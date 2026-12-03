/**
 * @vitest-environment jsdom
 *
 * Main-panel transcript windowing: a long thread draws only its tail plus a
 * "Show earlier messages" row, without changing what short threads render.
 */
import '../setup/obsidian-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThreadsView } from '../../src/ThreadsView';
import { MAIN_WINDOW_ROWS, computeWindowStart } from '../../src/messageWindow';
import type { ChatMessage } from '../../src/types';

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0));
}

function makeMessages(n: number, pattern: (i: number) => ChatMessage['role'] = i => (i % 2 === 0 ? 'user' : 'assistant')): ChatMessage[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    timestamp: 1000 + i,
    role: pattern(i),
    content: `message ${i} with **bold** text`,
  }));
}

function makeView(messages: ChatMessage[]) {
  const view = Object.create(ThreadsView.prototype) as ThreadsView & Record<string, any>;
  const thread = { id: 't1', noteFile: 'Threads/t1.md', messages };
  const counters = { getThread: 0, find: 0 };
  const origFind = messages.find.bind(messages);
  (messages as any).find = (...a: Parameters<ChatMessage[]['find']>) => { counters.find++; return origFind(...a); };
  view.app = { vault: { adapter: { basePath: '/v' }, getAbstractFileByPath: () => null }, workspace: {} };
  view.plugin = {
    settings: { enableInlineVisualizations: false, toolCallStyle: 'pills' },
    isConversationFirst: () => false,
    daemonRegistry: { clientFor: () => undefined },
    inProcessSummarizer: { summarizeMessage: async () => '' },
  };
  view.manager = { getThread: () => { counters.getThread++; return thread; }, getThreads: () => [thread], isRunning: () => false, getAgentRuns: () => [] };
  view.activeThreadId = 't1';
  view.newConv = null;
  view.messageContentController = new AbortController();
  view.messageContentManager = { reset: () => {}, hydrate: async () => {} };
  view.visualizeManager = { hydrate: () => {} };
  view.compressedView = false;
  view.summaryTextEls = new Map();
  view.browserRowEls = new Map();
  view.browser = undefined;
  view.expandedToolGroups = new Set();
  view.userCollapsedToolGroups = new Set();
  view.liveExpandedToolGroups = new Set();
  view.expandedOuterToolWrap = new Set();
  view.liveExpandedOuterToolWrap = new Set();
  view.groupSummaryCache = new Map();
  view.summaryQueue = Promise.resolve();
  view.summaryGeneration = 0;
  view.streamingBuffers = new Map();
  view.pendingPermissions = new Map();
  view.pendingQuestions = new Map();
  view.pendingMainScroll = null;
  view.renderWindowRows = MAIN_WINDOW_ROWS;
  view.renderWindowThreadId = null;
  view.renderWindowStart = 0;
  view.olderRowEl = null;
  view.loadingEarlier = false;
  view.bulkRendering = false;
  view.attachUserMessageMenu = () => {};
  view.formatShortTime = (t: number) => `t${t}`;
  view.scrollToBottom = () => {};
  view.clearStreamingState = () => {};
  view.renderAgentPill = () => {};
  view.resolveAgentViewId = () => undefined;
  view.setRunningState = () => {};
  view.leaveNewConversationUi = () => {};
  const messagesEl = document.createElement('div');
  document.body.appendChild(messagesEl);
  view.messagesEl = messagesEl;
  return { view, messagesEl, counters };
}

const rowEls = (el: HTMLElement) => Array.from(el.querySelectorAll(':scope > .ct-message'));

beforeEach(() => { document.body.innerHTML = ''; });

describe('computeWindowStart', () => {
  const rows = (roles: string) => Array.from(roles).map(c => ({ role: c === 'u' ? 'user' : 'assistant' }));
  it('shows everything at or below the cap', () => {
    expect(computeWindowStart(rows('uauau'), 5, false)).toBe(0);
    expect(computeWindowStart(rows('uauau'), 10, true)).toBe(0);
  });
  it('takes the last N rows in expanded view', () => {
    expect(computeWindowStart(rows('uaaaau'), 3, false)).toBe(3);
  });
  it('compressed view snaps forward off an assistant run', () => {
    // last 4 = 'aaua'... start index 2 is mid-run (rows 1..3 are assistant), snap to the user at 4.
    expect(computeWindowStart(rows('uaaaua'), 4, true)).toBe(4);
  });
  it('compressed view starts at a user row when the cut already lands on one', () => {
    expect(computeWindowStart(rows('aauaa'), 3, true)).toBe(2);
  });
  it('compressed view widens backwards when the whole window is one assistant run', () => {
    expect(computeWindowStart(rows('uaaaaaa'), 3, true)).toBe(1);
  });
});

describe('ThreadsView windowed transcript', () => {
  it('renders every row of a thread at or below the cap with no earlier row', async () => {
    const { view, messagesEl } = makeView(makeMessages(MAIN_WINDOW_ROWS));
    await view.renderMessagesBody();
    expect(rowEls(messagesEl)).toHaveLength(MAIN_WINDOW_ROWS);
    expect(messagesEl.querySelector('.ct-messages-older')).toBeNull();
  });

  it('renders only the last N rows plus an earlier row for a long thread', async () => {
    const { view, messagesEl } = makeView(makeMessages(500));
    await view.renderMessagesBody();
    await flush();
    const rows = rowEls(messagesEl);
    expect(rows).toHaveLength(MAIN_WINDOW_ROWS);
    expect(messagesEl.firstElementChild?.classList.contains('ct-messages-older')).toBe(true);
    expect(messagesEl.querySelector('.ct-messages-older-btn')?.textContent).toContain('440');
    expect(rows.at(-1)?.textContent).toContain('message 499');
    expect(rows[0].textContent).toContain('message 440');
  });

  it('keeps the window across a same-thread re-render and resets it for another thread', async () => {
    const { view, messagesEl } = makeView(makeMessages(300));
    await view.renderMessagesBody();
    await view.loadEarlierMessages();
    expect(rowEls(messagesEl)).toHaveLength(MAIN_WINDOW_ROWS * 2);
    await view.renderMessagesBody();
    expect(rowEls(messagesEl)).toHaveLength(MAIN_WINDOW_ROWS * 2);
    view.activeThreadId = 't2';
    view.manager.getThread = () => ({ id: 't2', noteFile: 'x', messages: makeMessages(300) });
    await view.renderMessagesBody();
    expect(rowEls(messagesEl)).toHaveLength(MAIN_WINDOW_ROWS);
  });

  it('load-earlier prepends the previous chunk in order and preserves scroll position', async () => {
    const { view, messagesEl } = makeView(makeMessages(200));
    await view.renderMessagesBody();
    // jsdom has no layout: model scrollHeight as 10px per element child.
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, get: () => messagesEl.children.length * 10 });
    messagesEl.scrollTop = 25;
    const before = messagesEl.scrollHeight;
    await view.loadEarlierMessages();
    const rows = rowEls(messagesEl);
    expect(rows).toHaveLength(MAIN_WINDOW_ROWS * 2);
    expect(rows[0].textContent).toContain('message 80');
    expect(rows.at(-1)?.textContent).toContain('message 199');
    expect(messagesEl.querySelector('.ct-messages-earlier-stage')).toBeNull();
    expect(messagesEl.scrollTop).toBe(25 + (messagesEl.scrollHeight - before));
    // Last chunk removes the earlier row.
    await view.loadEarlierMessages();
    await view.loadEarlierMessages();
    expect(messagesEl.querySelector('.ct-messages-older')).toBeNull();
    expect(rowEls(messagesEl)).toHaveLength(200);
    expect(messagesEl.firstElementChild?.textContent).toContain('message 0');
  });

  it('compressed view never starts the window inside an assistant run', async () => {
    // u a a a a ... runs of 5 assistant rows between user rows.
    const msgs = makeMessages(400, i => (i % 6 === 0 ? 'user' : 'assistant'));
    const { view, messagesEl } = makeView(msgs);
    view.compressedView = true;
    await view.renderMessagesBody();
    const first = rowEls(messagesEl)[0];
    expect(first.classList.contains('ct-message-user')).toBe(true);
  });

  it('bounds thread lookups and transcript scans for a large thread', async () => {
    const { view, counters } = makeView(makeMessages(3000));
    await view.renderMessagesBody();
    await flush();
    expect(counters.find).toBeLessThanOrEqual(MAIN_WINDOW_ROWS);
    expect(counters.getThread).toBeLessThanOrEqual(2 * MAIN_WINDOW_ROWS);
  });

  it('timing: 3000-row thread, windowed render vs full render', async () => {
    const full = makeView(makeMessages(3000));
    full.view.renderWindowRows = 1e9;
    full.view.renderWindowThreadId = 't1';
    const t0 = performance.now();
    await full.view.renderMessagesBody();
    const fullMs = performance.now() - t0;
    const win = makeView(makeMessages(3000));
    const t1 = performance.now();
    await win.view.renderMessagesBody();
    const winMs = performance.now() - t1;
    // eslint-disable-next-line no-console
    console.log(`[perf] 3000 rows: full=${fullMs.toFixed(0)}ms/${full.counters.find} find, windowed=${winMs.toFixed(0)}ms/${win.counters.find} find, rows ${rowEls(full.messagesEl).length} -> ${rowEls(win.messagesEl).length}`);
    expect(rowEls(win.messagesEl)).toHaveLength(MAIN_WINDOW_ROWS);
    expect(winMs).toBeLessThan(fullMs);
  });
});
