import './obsidian-mock'; // must be first — sets up HTMLElement.prototype
import { ClaudeThreadsSettingTab, RemoteDaemonModal, RequestSecretModal } from '../../src/SettingsTab';
import { DEFAULT_SETTINGS, type PluginSettings, type Project, type ScheduledItem, type WatchedDocument } from '../../src/types';
import { mockApp } from './obsidian-mock';
import { McpRegistrationModal } from '../../src/confirmModal';
import { secretStorageKey } from '../../src/secretUtils';
import type { LimitsReply } from '../../src/protocol';
import { LIMITS_TOO_OLD, type LimitsLoad, type RemoteLimitsSource } from '../../src/remote/limits';
import { McpSyncEngine, type McpSyncTransport } from '../../src/remote/mcpSync';
import { CODEX_VERSION, MANAGED_HARNESS_TARGETS } from '../../src/localDaemon/spec';
import { snap as localDaemonSnapshot } from '../helpers/localDaemonSnap';
import type { CodexUpdatePreview } from '../../src/localDaemon/controller';

(window as any).__openMcpRegistration = (type: 'stdio' | 'http' = 'stdio') => {
  (window as any).__mcpRegistrationResult = undefined;
  const entry = type === 'stdio'
    ? { name: 'example-tools', type, command: 'npx', args: ['-y', '@example/mcp-server'], env: { API_TOKEN: '${EXAMPLE_TOKEN}' } }
    : { name: 'example-tools', type, url: 'https://mcp.example.com/agent/tools', headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' } };
  new McpRegistrationModal(mockApp as any, entry, result => { (window as any).__mcpRegistrationResult = result; }).open();
};
(window as any).__getSettingsSecret = (name: string) => mockApp.secretStorage.getSecret(secretStorageKey(name));

const harnessFixture = new URLSearchParams(location.search).get('localDaemonHarnesses');
const harnessStartingVersion = '0.1.0';
let harnessVersion = harnessStartingVersion;
const harnessUpdates: CodexUpdatePreview[] = [];
(window as any).__harnessUpdates = harnessUpdates;
const readHarnessSnapshot = async () => {
  if (harnessFixture === 'mixed') {
    return localDaemonSnapshot({
      harnessProbe: {
        claude: { cli: true, signedIn: true, version: '2.0.0' },
        antigravity: { cli: true, signedIn: true },
      },
    }, {
      harnesses: ['claude', 'antigravity'],
      codexUpdate: {
        from: '2.0.0', to: MANAGED_HARNESS_TARGETS.claude, availability: 'idle',
        versions: [
          { harness: 'claude', from: '2.0.0', to: MANAGED_HARNESS_TARGETS.claude },
          { harness: 'antigravity', from: 'unknown', to: MANAGED_HARNESS_TARGETS.antigravity },
        ],
      },
    });
  }
  if (harnessFixture !== 'idle' && harnessFixture !== 'busy') throw new Error('harness: no container runtime');
  const codexUpdate: CodexUpdatePreview | undefined = harnessVersion === harnessStartingVersion
    ? { from: harnessVersion, to: CODEX_VERSION, availability: harnessFixture } : undefined;
  return localDaemonSnapshot({ harnessProbe: { codex: { cli: true, signedIn: true, version: harnessVersion } } }, {
    harnesses: ['codex'], ...(codexUpdate ? { codexUpdate } : {}),
  });
};

const fixtureProjects: Project[] = [
  {
    id: 'proj-1',
    name: 'Acme Webapp',
    vaultFolder: 'Work/Acme',
    cwdOverride: '/Users/mock/projects/acme-webapp',
    description: 'Next.js app. Prefer server components; run pnpm test before pushing.',
    createdAt: 1700000000000,
  },
  {
    id: 'proj-2',
    name: 'Personal Notes',
    vaultFolder: 'Personal',
    createdAt: 1700000100000,
  },
];

const FIXTURE_NOW = new Date('2026-08-29T14:00:00-04:00').getTime();
Date.now = () => FIXTURE_NOW;

const fixtureScheduled: ScheduledItem[] = [
  {
    id: 'sched-1',
    name: 'Morning inbox triage',
    prompt: 'Triage my email inbox and summarize anything urgent.',
    schedule: { type: 'daily', timeOfDay: '09:00', activeHours: { start: '07:00', end: '18:00' } },
    enabled: true,
    cwd: '/Users/mock/work/acme',
    projectId: 'proj-1',
    lastRun: FIXTURE_NOW - 24 * 60 * 60_000,
    nextRun: FIXTURE_NOW - 5 * 60_000,
    lastThreadId: 'thread-morning',
    gate: { command: 'test -s inbox/pending.txt', timeoutSeconds: 15 },
    runHistory: [
      { ts: FIXTURE_NOW - 48 * 60 * 60_000, outcome: 'skipped-gate', gateExitCode: 1 },
      { ts: FIXTURE_NOW - 24 * 60 * 60_000, outcome: 'fired' },
      // A cycle dropped because the previous run was still in flight, so the
      // run-history list renders the 'Skipped (still running)' label.
      { ts: FIXTURE_NOW - 12 * 60 * 60_000, outcome: 'skipped-busy', threadId: 'thread-morning' },
    ],
  },
  {
    id: 'sched-2',
    name: 'Weekly PR sweep',
    prompt: 'Review and triage all open PRs.',
    schedule: { type: 'weekly', daysOfWeek: [1], timeOfDay: '08:30' },
    enabled: false,
  },
  {
    id: 'sched-3',
    name: 'Project pulse',
    prompt: 'Summarize project progress.',
    schedule: { type: 'interval', intervalSeconds: 4 * 60 * 60 },
    enabled: true,
    nextRun: FIXTURE_NOW + 42 * 60_000,
    projectId: 'proj-1',
  },
  {
    id: 'loop-1',
    name: 'Loop: watch CI',
    prompt: 'Check whether CI has finished.',
    schedule: { type: 'interval', intervalSeconds: 10 * 60 },
    enabled: true,
    nextRun: FIXTURE_NOW + 8 * 60_000,
    targetThreadId: 'thread-ci',
  },
  {
    id: 'wakeup-1',
    name: 'Wakeup: deployment check',
    prompt: 'Resume and inspect the deployment.',
    schedule: { type: 'once', fireAt: FIXTURE_NOW + 20 * 60_000 },
    enabled: true,
    nextRun: FIXTURE_NOW + 20 * 60_000,
    targetThreadId: 'thread-deploy',
    origin: 'wakeup',
  },
  {
    id: 'heartbeat-1',
    name: 'Thread Orchestrator heartbeat',
    prompt: 'Review threads.',
    schedule: { type: 'interval', intervalSeconds: 60 * 60 },
    enabled: true,
    nextRun: FIXTURE_NOW + 5 * 60_000,
    targetThreadId: 'thread-orchestrator',
    isOrchestratorHeartbeat: true,
  },
];

// Two watches for the Settings → Scheduled tab's "Watched documents" card:
// one with a live owning thread and a recorded alert, one whose owning
// thread no longer exists (covers the "Thread no longer exists" label and
// the missing "Open owning thread" button).
const fixtureWatchedDocuments: WatchedDocument[] = [
  {
    id: 'watch-1',
    path: 'Reports/Weekly Report.md',
    threadId: 'thread-doc-watch',
    enabled: true,
    createdAt: FIXTURE_NOW - 3 * 24 * 60 * 60_000,
    lastStamp: '1700000000000:2048',
    lastAlertedAt: FIXTURE_NOW - 90 * 60_000,
  },
  {
    id: 'watch-2',
    path: 'Specs/Orphaned Watch.md',
    threadId: 'thread-gone',
    enabled: true,
    createdAt: FIXTURE_NOW - 10 * 24 * 60 * 60_000,
  },
];

// One server per transport for the Settings → MCP tab screenshot. `compass`
// references ${COMPASS_API_KEY}, which is deliberately NOT in secretEnvKeys
// below, so the baseline also captures the "will be skipped" warning that
// replaced silently injecting a blank Authorization header.
const fixtureMcpServers: PluginSettings['mcpServers'] = {
  obsidian_notes: {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@example/obsidian-notes-mcp'],
    env: { NOTES_API_TOKEN: '${NOTES_API_TOKEN}' },
  },
  compass: {
    type: 'http',
    url: 'https://compass.rbcodelabs.com/api/mcp',
    headers: { Authorization: 'Bearer ${COMPASS_API_KEY}' },
  },
  team_events: {
    type: 'sse',
    url: 'https://events.example.com/sse',
  },
};

// Three OAuth MCP servers for the Settings → MCP tab's "OAuth MCP servers"
// panel, covering the visually distinct statuses `describeOAuthMcpStatus`
// renders: a healthy 'connected' server (green dot, live countdown), an
// 'error' server (red dot, plus the inline warning line), and a
// client_credentials server, whose countdown reads "renews in" rather than
// "expires in" because it re-mints unattended from the keychain secret. The
// countdown is a fixed offset from FIXTURE_NOW (not Date.now()) so "expires in
// 2h 45m" renders identically on every run — using the real clock would make
// the screenshot's text drift and fail the pixel-diff a few minutes later.
const fixtureOAuthMcpServers: PluginSettings['oauthMcpServers'] = {
  vercel: {
    url: 'https://mcp.vercel.com/',
    scopes: 'read write',
    authorizationServerUrl: 'https://mcp.vercel.com/',
  },
  figma: {
    url: 'https://mcp.figma.com/',
    authorizationServerUrl: 'https://mcp.figma.com/',
  },
  bankrate: {
    url: 'https://products-mcp.bankrate.com/mcp',
    authorizationServerUrl: 'https://auth.bankrate.com/',
    clientId: 'm2m-client-bankrate',
    hasClientSecret: true,
    grantType: 'client_credentials',
    audience: 'bankrate-api',
  },
};

const fixtureOAuthMcpState: PluginSettings['oauthMcpState'] = {
  vercel: {
    serverName: 'vercel',
    clientId: 'dcr-client-vercel',
    asMetadataUrl: 'https://mcp.vercel.com/',
    proxyPort: 51231,
    status: 'connected',
    accessTokenExpiresAt: FIXTURE_NOW + 165 * 60_000, // -> "expires in 2h 45m"
    hasRefreshToken: true,
    tokenEndpoint: 'https://mcp.vercel.com/oauth/token',
  },
  figma: {
    serverName: 'figma',
    clientId: 'dcr-client-figma',
    asMetadataUrl: 'https://mcp.figma.com/',
    proxyPort: 0,
    status: 'error',
    errorMessage: 'Refresh failed: invalid_grant — re-authorize this server.',
    hasRefreshToken: false,
    tokenEndpoint: 'https://mcp.figma.com/oauth/token',
  },
  // No refresh token, by construction: RFC 6749 §4.4.3 says the
  // client_credentials grant SHOULD NOT issue one. The row must still read as
  // healthy — treating the absence as breakage is the bug this fixture guards.
  bankrate: {
    serverName: 'bankrate',
    clientId: 'm2m-client-bankrate',
    hasClientSecret: true,
    grantType: 'client_credentials',
    asMetadataUrl: 'https://auth.bankrate.com/',
    proxyPort: 51232,
    status: 'connected',
    accessTokenExpiresAt: FIXTURE_NOW + 1440 * 60_000, // -> "renews in 24h 0m"
    hasRefreshToken: false,
    tokenEndpoint: 'https://auth.bankrate.com/oauth/token',
  },
};

const settings: PluginSettings = {
  ...DEFAULT_SETTINGS,
  claudeBinaryPath: '/opt/homebrew/bin/claude',
  defaultModel: 'sonnet',
  secretEnvKeys: ['STRIPE_SECRET_KEY', 'NOTES_API_TOKEN'],
  mcpServers: fixtureMcpServers,
  oauthMcpServers: fixtureOAuthMcpServers,
  oauthMcpState: fixtureOAuthMcpState,
  alwaysAllowedTools: ['Bash', 'Read', 'mcp__obsidian__obsidian_search_vault'],
  escalationEnabled: true,
  summarizationEnabled: true,
  projects: fixtureProjects,
  scheduledItems: fixtureScheduled,
  watchedDocuments: fixtureWatchedDocuments,
};

const scheduledCreateCalls: {
  dispatches: Array<{ prompt: string; title: string | undefined }>;
  openedThreadIds: string[];
  updatedItemIds: string[];
  deletedItemIds: string[];
} = {
  dispatches: [],
  openedThreadIds: [],
  updatedItemIds: [],
  deletedItemIds: [],
};

const mockPlugin = {
  app: mockApp,
  manifest: { version: localDaemonSnapshot().pluginVersion },
  daemonMcpStatus: new Map(),
  settings,
  claudeCliInfo: undefined,
  getClaudeCliProblems: () => (window as any).__cliProblems ?? [],
  refreshClaudeCliInfo: async () => {},
  discoveredModelsByHarness: {
    claude: [],
    codex: [{ value: 'gpt-5.6-codex', displayName: 'GPT-5.6 Codex' }],
    opencode: [{ value: 'anthropic/claude-sonnet-4-5', displayName: 'Anthropic: Claude Sonnet 4.5' }],
    antigravity: [
      { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
      { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
    ],
  },
  refreshHarnessModels: async (harness: 'claude' | 'codex' | 'opencode' | 'antigravity') => {
    const hook = (window as any).__mockRefreshModels as ((h: string) => Promise<Array<{ value: string; displayName: string }>>) | undefined;
    const models = hook ? await hook(harness) : (mockPlugin.discoveredModelsByHarness[harness] ?? []);
    if (models.length > 0) {
      mockPlugin.discoveredModelsByHarness[harness] = [...models] as any;
      settings.discoveredModelsCache = { ...(settings.discoveredModelsCache ?? {}), [harness]: [...models] };
      await mockPlugin.saveSettings();
    }
    return models;
  },
  manager: {
    getProjects: () => settings.projects,
    getProject: (id: string) => settings.projects.find((project) => project.id === id),
    getProjectCwd: (project: Project) => project.cwdOverride ?? `/Users/mock/vault/${project.vaultFolder}`,
    updateProject: (id: string, updates: Partial<Project>) => {
      const project = settings.projects.find((candidate) => candidate.id === id);
      if (project) Object.assign(project, updates);
    },
    getThreadsByProject: (id: string) => id === 'proj-1'
      ? [{ id: 'thread-1' }, { id: 'thread-2' }]
      : [{ id: 'thread-3' }],
    deleteProject: (id: string) => { settings.projects = settings.projects.filter(project => project.id !== id); },
    createProject: (name: string, vaultFolder: string, description?: string, cwdOverride?: string, overviewPath?: string) => {
      const project = { id: `proj-${settings.projects.length + 1}`, name, vaultFolder, description, cwdOverride, overviewPath, orchestratorEnabled: true, createdAt: Date.now() };
      settings.projects.push(project);
      return project;
    },
    updateSettings: () => {},
    getThread: (id: string) => {
      if (id === 'thread-morning') return { id, title: 'Morning inbox triage run' };
      if (id === 'thread-ci') return { id, title: 'CI watcher', agentHarness: 'codex', model: 'gpt-5.6-codex' };
      if (id === 'thread-doc-watch') return { id, title: 'Weekly report review' };
      return undefined;
    },
  },
  scheduler: {
    updateItem: async (id: string, patch: Partial<ScheduledItem>) => {
      scheduledCreateCalls.updatedItemIds.push(id);
      const item = settings.scheduledItems.find((candidate) => candidate.id === id);
      if (item) Object.assign(item, patch);
    },
    deleteItem: async (id: string) => {
      scheduledCreateCalls.deletedItemIds.push(id);
      settings.scheduledItems = settings.scheduledItems.filter((candidate) => candidate.id !== id);
    },
    getEffectiveCwd: (item: ScheduledItem) => item.cwd ?? (item.projectId
      ? (settings.projects.find((project) => project.id === item.projectId)?.cwdOverride ?? `/Users/mock/vault/${settings.projects.find((project) => project.id === item.projectId)?.vaultFolder}`)
      : '/Users/mock/vault'),
  },
  oauthMcpRegistry: {
    status: (name: string) => settings.oauthMcpState[name],
    reauthorize: async () => ({ success: true, status: 'registered', message: 'ok' }),
    disconnect: async (name: string) => {
      delete settings.oauthMcpServers[name];
      delete settings.oauthMcpState[name];
    },
  },
  wakeLock: { setEnabled: () => {} },
  // Stand-in for the daemon limits source: answers after a short delay so the "Loading…" row is rendered (and given its
  // help icon) before the real text arrives (test/browser/local-daemon-limits-row.spec.ts).
  remoteLimits: {
    canSet: () => false,
    get: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: { maxConcurrentTurns: 3, source: 'default', default: 3, turnsInFlight: 2, maxLiveSessions: 8, min: 1, max: 64 } }), 150)),
    set: async () => ({ ok: false, reason: 'no-admin-token', detail: 'no' }),
  },
  // Minimal stand-in for the managed local daemon controller (Settings -> Remote -> Local daemon block, desktop only).
  // No container runtime exists in the harness, so its status snapshot is a rejection the block must tolerate.
  localDaemon: {
    snapshot: readHarnessSnapshot,
    updateHarnesses: async (preview: CodexUpdatePreview) => {
      harnessUpdates.push(preview);
      harnessVersion = preview.to;
    },
    subscribe: () => () => {},
    cancel: () => {},
    signIn: async () => {},
  },
  relayClient: null,
  initDesktopRelayClient: () => {},
  initMobileRelayClient: () => {},
  saveSettings: async () => {},
  ensureProjectOrchestratorThread: async () => {},
  isOrchestratorManagedByPlugin: () => false,
  deleteProject: async (id: string) => { settings.projects = settings.projects.filter(project => project.id !== id); },
  offerDaemonUpdateIfMountsChanged: async () => {},
  getView: () => null,
  getEffectiveCwd: () => '/Users/mock/vault',
  dispatchNewThread: async (prompt: string, _images: unknown, title: string | undefined) => {
    scheduledCreateCalls.dispatches.push({ prompt, title });
    return 'thread-created';
  },
  openThreadInChatView: async (threadId: string) => {
    scheduledCreateCalls.openedThreadIds.push(threadId);
  },
  unwatchDocument: async (threadId: string, opts: { id?: string; path?: string }) => {
    const before = settings.watchedDocuments.length;
    settings.watchedDocuments = settings.watchedDocuments.filter((w) => {
      if (w.threadId !== threadId) return true;
      if (opts.id && w.id === opts.id) return false;
      if (opts.path && w.path === opts.path) return false;
      return true;
    });
    return { removed: before - settings.watchedDocuments.length };
  },
};

// Settings → MCP "Runs on" (?mcpSync=1). The engine is the real one; only its transport (a recording fake that
// accepts everything, so no socket) and the daemons' abilities are stand-ins.
const mcpSyncCalls: { creds: Array<{ daemonId: string; kind: string; fields: string[]; ttlSec: number }>; servers: Array<{ daemonId: string; names: string[] }> } = { creds: [], servers: [] };
let mcpSyncReady: Promise<void> = Promise.resolve();
if (new URLSearchParams(location.search).get('mcpSync')) {
  const caps: Record<string, string[]> = {
    homelab: ['mcp.sync', 'mcp.sync.stdio', 'creds.push'],
    'old-box': ['creds.push'],
    'plain-box': ['mcp.sync', 'creds.push'],
  };
  settings.remoteDaemons = [
    { id: 'homelab', name: 'Homelab', url: 'wss://homelab.tailnet.ts.net:8443', tokenSecretName: 'T1' },
    { id: 'old-box', name: 'Old box', url: 'wss://old.tailnet.ts.net:8443', tokenSecretName: 'T2' },
    { id: 'plain-box', name: 'Plain box', url: 'wss://plain.tailnet.ts.net:8443', tokenSecretName: 'T3' },
  ];
  const transportFor = (daemonId: string): McpSyncTransport => ({
    pushCreds: async (kind, fields, ttlSec) => { mcpSyncCalls.creds.push({ daemonId, kind, fields: Object.keys(fields), ttlSec }); },
    syncServers: async (servers) => {
      mcpSyncCalls.servers.push({ daemonId, names: Object.keys(servers) });
      return { accepted: Object.keys(servers), rejected: [], requiredCreds: [], shadowed: [] };
    },
  });
  const engine = new McpSyncEngine({
    daemons: () => settings.remoteDaemons ?? [],
    settings: () => settings,
    readSecret: (name) => (settings.secretEnvKeys?.includes(name) ? `value-of-${name}` : undefined),
    capabilitiesOf: (id) => caps[id],
    transportFor: (daemon) => transportFor(daemon.id),
    saveSettings: async () => {},
  });
  (mockPlugin as any).mcpSync = engine;
  (mockPlugin as any).daemonMcpStatus = {
    get: (id: string) => id === 'homelab'
      ? { at: FIXTURE_NOW, servers: [
        { name: 'team_events', status: 'connected' },
        { name: 'obsidian_notes', status: 'failed', error: 'missing credential mcpsync-global.NOTES_API_TOKEN' },
      ] }
      : undefined,
  };
  (mockPlugin as any).onMcpSyncInputsChanged = () => engine.onSettingsChanged();
  // Homelab already runs two servers (the user confirmed them earlier); nothing else is opted in.
  const home = settings.remoteDaemons[0];
  home.mcpSync = {
    obsidian_notes: { enabled: true, confirmedHash: engine.evaluate('obsidian_notes')!.hash },
    team_events: { enabled: true, confirmedHash: engine.evaluate('team_events')!.hash },
  };
  mcpSyncReady = engine.sync('homelab', 'force').then(() => { mcpSyncCalls.creds.length = 0; mcpSyncCalls.servers.length = 0; });
  (window as any).__mcpSyncCalls = mcpSyncCalls;
}

const fixedSection = new URLSearchParams(location.search).get('section') as any;
const tab = new ClaudeThreadsSettingTab(mockApp as any, mockPlugin as any, fixedSection || undefined);
const container = document.getElementById('app')!;
if (new URLSearchParams(location.search).get('host') === 'geode') {
  document.body.classList.add('geode-settings-host');
  // Host chrome mirrors the approved Geode Ivory mock; all content is synthetic.
  const nav = document.createElement('nav');
  nav.className = 'geode-settings-nav';
  nav.setAttribute('aria-label', 'Geode settings');
  for (const name of ['Appearance', 'Hotkeys', 'Daily Notes', 'Core plugins', 'Community plugins & themes', 'Sync', 'Advanced', 'Project folders', 'Performance', 'PLUGIN OPTIONS', 'Agent Threads', 'Calendar (Beta)', 'Google Docs Sync', 'Terminal']) {
    const item = document.createElement('div');
    item.textContent = name;
    if (name === 'Agent Threads') item.className = 'is-selected';
    if (name === 'PLUGIN OPTIONS') item.className = 'geode-settings-group';
    nav.appendChild(item);
  }
  container.appendChild(nav);
}
container.appendChild(tab.containerEl);
void mcpSyncReady.then(() => tab.display());

// Expose for Playwright
(window as any).__settingsTab = tab;
(window as any).__settings = settings;
(window as any).__settingsPlugin = mockPlugin;
(window as any).__scheduledCreateCalls = scheduledCreateCalls;

/**
 * Opens a RequestSecretModal and resolves when the user saves or cancels.
 * Used by the request-secret-modal screenshot spec.
 */
(window as any).__openRequestSecretModal = (force: boolean): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const modal = new RequestSecretModal(
      mockApp as any,
      'MY_API_KEY',
      'to authenticate with the My API service',
      (saved) => resolve(saved),
      force,
    );
    modal.open();
  });

/**
 * Opens the Remote daemons edit dialog (remote-thread.spec.ts). `advertise` says what the stand-in daemon
 * answers to Test connection: its workspaces, or that it is too old to list them.
 */
type LimitsScenario = 'loaded' | 'loading' | 'too-old' | 'no-admin' | 'error' | 'flag' | 'env' | 'set-fails' | 'recovers';

/** A stand-in for the daemon's `limits.*` commands (test/browser/daemon-limits.spec.ts); every set call is recorded in `__limitsSetCalls`. */
function mockLimitsSource(scenario: LimitsScenario): RemoteLimitsSource {
  const state: LimitsReply = {
    maxConcurrentTurns: 3, source: scenario === 'flag' ? 'flag' : scenario === 'env' ? 'env' : 'default', default: 3,
    turnsInFlight: 1, maxLiveSessions: 8, min: 1, max: 64,
  };
  (window as any).__limitsFailNext = scenario === 'error';
  return {
    canSet: () => scenario !== 'no-admin',
    get: async () => {
      if (scenario === 'loading') return new Promise<LimitsLoad>(() => {});
      if (scenario === 'too-old') return { ok: false, reason: 'unsupported', detail: LIMITS_TOO_OLD };
      if ((window as any).__limitsFailNext) return { ok: false, reason: 'error', detail: 'connection refused' };
      return { ok: true, value: { ...state } };
    },
    set: async (_id, n) => {
      (window as any).__limitsSetCalls.push(n);
      if (scenario === 'set-fails') return { ok: false, reason: 'error', detail: 'config.json is read-only' };
      state.maxConcurrentTurns = n;
      if (state.source === 'default') state.source = 'file';
      return { ok: true, value: { ...state, ...(scenario === 'flag' || scenario === 'env' ? { persistedButOverridden: true } : {}) } };
    },
  };
}

(window as any).__openRemoteDaemonModal = (opts: { advertise?: 'workspaces' | 'old'; saved?: boolean; url?: string; hostTools?: any; pushedSecrets?: string[]; limits?: LimitsScenario } = {}): void => {
  const advertise = opts.advertise ?? 'workspaces';
  const existing = {
    id: 'my-server', name: 'my-server', url: opts.url ?? 'wss://my-server.tailnet-name.ts.net:8443', tokenSecretName: 'T',
    ...(opts.hostTools ? { hostTools: opts.hostTools } : {}),
    ...(opts.pushedSecrets ? { pushedSecrets: opts.pushedSecrets } : {}),
    ...(opts.saved ? { defaultCwdRoot: '/home/user/projects', vaultMapping: { remoteRoot: '/home/user/vault' } } : {}),
  };
  new RemoteDaemonModal(mockApp as any, existing, [existing], '/Users/me/Documents/vault', {
    test: async () => advertise === 'old'
      ? { tone: 'ok' as const, text: 'Connected: agent-threads 0.1.0, protocol 1', discovery: { unsupported: true as const } }
      : {
        tone: 'ok' as const,
        text: 'Connected: agent-threads 0.1.0, protocol 1',
        discovery: {
          list: [
            { path: '/home/user/projects', name: 'projects', readOnly: false, kind: 'folder' as const, isDefault: true },
            { path: '/home/user/vault', name: 'vault', readOnly: false, kind: 'vault' as const, isDefault: false },
          ],
        },
      },
    save: async (config: any) => { (window as any).__savedDaemon = config; },
    ...(opts.limits ? { limits: mockLimitsSource(opts.limits) } : {}),
    proxiedServers: () => ['google-docs', 'hiptrip-new', 'vercel'],
    ownServers: () => ['docs', 'search'],
    pushableSecrets: () => ({
      envNames: ['GH_TOKEN', 'PATH'],
      keychain: [{ name: 'NPM_TOKEN', projectIds: ['proj'] }, { name: 'LINEAR_API_KEY', projectIds: [] }, { name: 'OTHER_KEY', projectIds: [] }],
      projectName: (id: string) => (id === 'proj' ? 'proj' : undefined),
    }),
  }).open();
};
