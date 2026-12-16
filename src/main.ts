import type { AgentHarness, RemoteDaemonConfig, StorageAllocationOptions } from './types';
import { disposeOrchestratorChip, removeStrayOrchestratorPopovers } from './orchestratorChip';
import { resolveManagedClonePaths, skillSourcesForPersistence } from './skillSourcePersistence';
import { saveThenAck } from './remote/persistAck';
import { DaemonMcpStatusStore } from './mcpStatus';
import { Plugin, ItemView, WorkspaceLeaf, App, FileSystemAdapter, Notice, Platform, normalizePath, TFile, Modal, type EventRef, type Menu } from 'obsidian';
import { checkClaudeCli, createDefaultCliProbeDeps, describeCliProblems, findMissingKnownModels, type CliInfo, type CliProblem } from './cliVersion';
import { CLAUDE_FAMILY_ALIASES } from './modelOptions';
import { createClaudeThreadsApiV1, ClaudeThreadsApiError, type ClaudeThreadsApiService, type ClaudeThreadsApiV1, type CreateThreadInput, type OrchestratorSnapshot, type OrchestratorTarget } from './PublicApi';
import { createPublicThreadLifecycle } from './publicThreadLifecycle';
import { promptConfirm } from './confirmModal';
import { createConstrainedQueryRunner } from './ConstrainedRun';
import { ArtifactProviderRegistry } from './ArtifactContributions';
import { MessageContentProviderRegistry } from './MessageContent';
import { createLegacyDesignArtifactContribution } from './legacyDesignArtifactProvider';
import { createArtifactStore } from './artifactStore';
import { AgentToolRegistry, type AgentToolHost } from './AgentToolContributions';
import { HelpProviderRegistry } from './help/HelpRegistry';
import { registerAgentThreadsDocs } from './help/bundledDocs';
import { SlashCommandRegistry } from './SlashCommandContributions';
import { THREAD_BUILTIN_COMMANDS, DISPATCH_BUILTIN_COMMANDS, escalationCommand } from './slashCommands';
export { createClaudeThreadsApiV1 } from './PublicApi';
export type { ClaudeThreadsApiV1 } from './PublicApi';
// Desktop-only modules: type-only imports so their module-level code never runs on mobile.
// Obsidian Mobile's require() returns null for Node.js built-ins; those modules call
// require('fs') / require('child_process') etc. at the top level, which would crash.
// The actual classes are loaded via lazy require() inside onloadDesktop() instead.
import type { ThreadsView } from './ThreadsView';
import type { AgentDashboard } from './AgentDashboard';
import type { KanbanView } from './KanbanView';
import { orchestratorDockCommand } from './orchestratorDockCommand';
import type { ThreadManager } from './ThreadManager';
import type { VaultPersistence } from './VaultPersistence';
import type { InProcessSummarizer } from './InProcessSummarizer';
import type { WakeLockService } from './WakeLockService';
import type { createClaudeThreadsMcpServers, CronCreateParams, ProjectSnapshot, ProjectUpdatePatch } from './ObsidianTools';
import { createLoopbackMcpSource } from './remote/hostMcpClient';
import { RemoteHostTools } from './remote/hostTools';
import type { ContextPanelController } from './ContextPanelController';
import type { WebViewerFeedbackDisposable } from './webViewerFeedback/registerWebViewerFeedback';
import { detectHostName } from './hostEnvironment';
import { GithubCredentialBroker, resolveGithubBridge } from './githubCredentials';
import { GithubHostDelivery } from './githubHostDelivery';
import { setGitAuthProvider } from './gitClient';
import { createGithubGitAuth } from './skillSourceGithubAuth';
import { createRequestUrlFetch } from './requestUrlFetch';
import { obsidianHttpFetch, obsidianYamlParser } from './host/obsidianHost';
import { canvasThumbnailGenerator } from './thumbnailGenerator';
import { AttachmentWriter } from './AttachmentWriter';
import { DOCUMENT_CHAT_LABEL, isChattableDocument } from './documentChat';
import {
  HandoffDebouncer,
  WEB_VIEWER_EVENT_NAME,
  handleWebViewerEvent,
  type HandoffHost,
} from './compassHandoff';
import { isWatchableDocument, watchMenuLabel } from './documentWatch';
import { mergeMcpServers } from './mcpServerMerge';
import { clientSecretVariableName, createMcpRegistration, mcpRegistrationSchema, type McpRegistrationResult } from './mcpServerStore';
import { McpRegistrationModal } from './confirmModal';
import { redactGithubSecrets } from './githubCredentials';
import { hostExecPrefixesForDaemon, matchesHostExecPrefix, normalizeRemoteHostExecPrefixes } from './hostExecPrefix';
import { canAlwaysAllow } from './permissionDetail';
import { normalizeRemoteAlwaysAllowed, recordAlwaysAllow } from './remoteAlwaysAllow';
import { openOAuthConsentUrl, type ExternalShellLike } from './linkUtils';
import type { SkillsManagerView } from './SkillsManagerView';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
// Shared / mobile-safe modules (no Node.js built-in calls at module level)
import {
  type PluginSettings,
  DEFAULT_SETTINGS,
  effectiveExtraEnv,
  parseExtraEnv,
  type Project,
  type ImageAttachment,
  type ScheduledItem,
  type WatchedDocument,
  type SkillSource,
  type Thread,
} from './types';
import { serializeThreadForSave } from './imageExternalization';
import type { HostExecHooks } from './hostExec';
import { mapDaemonFileToHost, mapLocalToRemote, mapRemoteToLocal, suggestRemoteCwd } from './remote/vaultMapping';
import { hostToGuestPath } from './remote/mountPaths';
import { gateHarness } from './remote/harnessSupport';
import { normalizeRemoteCwd, resolveDefaultRunOn, RUN_ON_LOCAL_TARGET, type RunOnRemote } from './remote/runOn';
import { visibleDaemons } from './localDaemon/registration';
import { stripLegacySandboxSettings } from './legacySandboxVm';
import {
  migrateHarnessSettings,
  normalizeCatalogEntries,
  resolveDefaultPermissionMode,
  updateCatalogEntries,
  type CachedHarnessModel,
} from './harnessSettings';
import { selectIdleThreadsForArchive } from './autoArchive';
import { createDeferredThreadArchiver } from './deferredThreadArchive';
import { getVaultBridgesAPI, findBridgesForFiles, type BridgeInfo } from './bridgeUtils';
import { execEnv } from './dashboardUtils';
import { createGateRunner, makeGateEnvironment, type GateExec } from './gateRunner';
import { ClaudeThreadsSettingTab, SETTINGS_SECTIONS, isWebViewerEnabled, RequestSecretModal, type SettingsTabId } from './SettingsTab';
import { RelayClient } from './RelayClient';
import { MobileThreadStore } from './MobileThreadStore';
import { MobileView, MOBILE_VIEW_TYPE } from './MobileView';
import { setDebugLogging, debugLog, getLogRing } from './logger';
import { DaemonRegistry, warmClient } from './remote/DaemonRegistry';
import { DaemonClient, daemonWsUrl } from './remote/DaemonClient';
import { adminTokenSecretNameFor, remoteOAuthTokenSecretNameFor } from './remote/daemonConfig';
import { RemoteSecretPush, assertSecureTransportForPush } from './remote/secretPush';
import { AUTH_SIGNIN_CAPABILITY } from './protocol/commands';
import { runRemoteSignIn, type RemoteSignInHandlers } from './remote/remoteSignIn';
import { manualRemoteSignInHint } from './remote/signInFlow';
import type { SignInResult } from './claudeAuthCli';
import { McpSyncEngine, normalizeDaemonMcpSync, wireTransport, type McpSyncTransport } from './remote/mcpSync';
import { LOCAL_DAEMON_ID } from './localDaemon/spec';
import {
  LOCAL_DAEMON_ONBOARDING_STEP_ID,
  LOCAL_DAEMON_SETUP_COMMAND_ID,
  LOCAL_DAEMON_SETUP_COMMAND_NAME,
  canOfferLocalDaemon,
  isLocalDaemonReady,
  priorityWithLocalDaemonFirst,
} from './localDaemon/setupFlow';
import {
  ManagedPolicyService, ManagedPolicyError, assertLaunchAllowed, daemonUseDenial, evaluateLaunch, hostExecState, mobileRemoteAccessAllowed, policyTargetOfDaemon, resolvePolicyBridge,
  type HostExecPolicyAccess, type ThreadExecutionPolicy,
} from './managedPolicy';
import { createRemoteFolderSource, type RemoteFolderSource } from './remote/folderSource';
import { createRemoteReposSource, type RemoteReposSource } from './remote/repos';
import { createRemoteLimitsSource, type RemoteLimitsSource } from './remote/limits';
import { RemoteSkillsSync, resolveSkillsSyncMode } from './remote/skillsSync';
import { createPluginWebSocketFactory } from './remote/pluginWebSocket';
import { redactForStorage, setKnownSecretsProvider } from './secretRedaction';
import { telemetry, buildDiagnosticsReport, type DiagnosticsInput } from './telemetry';
import { secretStorageKey, isSecretVisibleToProject, pruneSecretEnvScopesForProject } from './secretUtils';
import { scheduleVaultThreadRecovery } from './vaultThreadRecovery';
import { resolveProjectVaultRoot } from './projectPaths';
import { stripLegacyOrchestratorHeartbeats } from './legacyHeartbeats';
import { assertProposalOwnership, authorizeProjectAssignment, authorizeThreadAccess, canWriteManagerNotes, explainManagerNotesDenial, explainThreadAccessDenial, OUT_OF_SCOPE_MESSAGE, repairStaleProjectOrchestrators, resolveCoordinationRole } from './coordinationScope';
import { resolveOrchestratorLedgerPath } from './orchestratorCharter';
import {
  sharedPersistenceWriterFence,
  type PersistenceWriterToken,
} from './PersistenceWriterFence';
import { mergeDisallowedTools, withCreatorToolRestrictions } from './toolRestrictions';
import { registerDispatchQuickSwitcher } from './quickSwitcherDispatch';
import { DIAGNOSTICS_FOLDER,mergePersistedSettings, selectWelcomeGuidePath } from './productIdentity';
import {
  CHIEF_OF_STAFF_COMMAND_ID,
  CHIEF_OF_STAFF_COMMAND_NAME,
  chooseChiefOfStaffHarness,
  decideFirstRun,
  describeChiefOfStaffFailure,
  isBinaryResolvable,
  isFreshInstallData,
  setUpChiefOfStaff,
  withChiefOfStaffPointer,
  type ChiefOfStaffResult,
} from './chiefOfStaffOnboarding';

// View-type string constants. Must match the values exported by each view module.
// Defined here as literals so both desktop and mobile code can reference them without
// triggering a static import of the desktop-only view modules.
const VIEW_TYPE = 'claude-threads:chat';
const AGENT_VIEW_TYPE = 'claude-threads:agents';
const KANBAN_VIEW_TYPE = 'claude-threads:kanban';
const SKILLS_VIEW_TYPE = 'claude-threads:skills';
// Literal rather than an import: main.ts is bundle-init on every platform, and
// value-importing the view would drag its module into eager scope.
// Kept in sync with AGENT_BROWSER_VIEW_TYPE in agentBrowser/AgentBrowserPreviewView.ts.
const AGENT_BROWSER_VIEW_TYPE = 'claude-threads:browser-preview';

export { CROSS_PROJECT_SPAWN_TOOL, createAgentThreadCallback } from './agentThreadCreation';
import { createAgentThreadCallback } from './agentThreadCreation';

/** Builds the persistence boundary behind the agent-facing Project update tool. */
export function createAgentProjectUpdateCallback(deps: {
  getProject: (id: string) => Project | undefined;
  updateProject: (id: string, patch: ProjectUpdatePatch) => Project;
  getProjectCwd: (project: Project) => string;
  saveSettings: () => Promise<void>;
}): (projectId: string, patch: ProjectUpdatePatch) => Promise<ProjectSnapshot> {
  let transactionQueue: Promise<void> = Promise.resolve();
  const runUpdate = async (projectId: string, patch: ProjectUpdatePatch): Promise<ProjectSnapshot> => {
    const current = deps.getProject(projectId);
    if (!current) throw new Error(`Project not found: ${projectId}`);
    const patchKeys = Object.keys(patch) as Array<keyof ProjectUpdatePatch>;
    const changed = patchKeys
      .some(key => current[key] !== patch[key]);
    if (!changed) throw new Error('Update does not change Project settings.');
    const previous: ProjectUpdatePatch = {};
    for (const key of patchKeys) previous[key] = current[key];
    const updated = deps.updateProject(projectId, patch);
    const applied: ProjectUpdatePatch = {};
    for (const key of patchKeys) applied[key] = updated[key];
    try {
      await deps.saveSettings();
    } catch (error) {
      const latest = deps.getProject(projectId);
      const rollback: ProjectUpdatePatch = {};
      if (latest) {
        for (const key of patchKeys) {
          if (latest[key] === applied[key]) rollback[key] = previous[key];
        }
      }
      if (Object.keys(rollback).length > 0) deps.updateProject(projectId, rollback);
      throw error;
    }
    return {
      id: updated.id,
      name: updated.name,
      description: updated.description,
      vaultFolder: updated.vaultFolder,
      overviewPath: updated.overviewPath,
      cwdOverride: updated.cwdOverride,
      effectiveCwd: deps.getProjectCwd(updated),
      orchestratorThreadId: updated.orchestratorThreadId,
    };
  };
  return (projectId, patch) => {
    const transaction = transactionQueue.then(() => runUpdate(projectId, patch));
    transactionQueue = transaction.then(() => undefined, () => undefined);
    return transaction;
  };
}

// Welcome guide content — written to vault on first install
const WELCOME_GUIDE = `# Getting Started with Agent Threads

Welcome! Agent Threads turns Obsidian into a multi-agent workspace powered by Claude Code and OpenAI Codex.

## The three panels

| Panel | Location | What it does |
|---|---|---|
| **Chat** | Left sidebar | Full conversation history for each thread |
| **Agents List** | Left sidebar | Dispatch tasks, track running agents, review results |
| **This guide** | Center | You're reading it — save it anywhere in your vault |

Reopen the panels any time from the ribbon icons (left edge of the window) or via the command palette (\`Cmd+P\`).

## Starting your first task

1. Click the **Agents List** ribbon icon or press \`Cmd+P\` → "Open Agents List"
2. Type a task in the **dispatch box** at the top — e.g. \`Summarize the README in my project folder\`
3. Hit **Enter** — your selected agent starts a new thread and begins working
4. Watch progress in the Agents List; click any thread row to open the full conversation in Chat

## Tips

- **Projects**: Group threads by folder. Create a project in the Agents List to scope Claude's working directory.
- **Permission mode**: Set to "Accept Edits" in Settings → Agent Threads to let your agent edit files without prompting.
- **Multiple threads**: Run several agents in parallel — each gets its own row in the Agents List.
- **Keyboard shortcuts**: \`Cmd+]\` / \`Cmd+[\` to cycle threads in Chat; \`Cmd+1–9\` to jump to a specific thread.
- **Interrupt**: Use "Interrupt active thread" from the command palette to stop a running agent mid-task.

## Settings

Open **Settings → Agent Threads** to configure:
- Claude binary path (auto-detected from Homebrew/PATH)
- Default working directory
- Vault folder for saving thread notes
- Summarization and auto-compact options
- Remote access (pair with Obsidian Mobile)
`;

// Electron renderer uses Chromium's AbortSignal which is missing Node.js's internal
// Symbol.for('nodejs.event_target') marker. Node's isEventTarget() checks
// obj?.constructor?.[kIsNodeEventTarget], i.e. AbortSignal[symbol] (the constructor,
// not the prototype), causing ERR_INVALID_ARG_TYPE when events.once(signal, 'abort') is called.
// Desktop/Electron only — mobile does not need this patch.
if (!Platform.isMobile) {
  const kNodeEventTarget = Symbol.for('nodejs.event_target');
  if (!(AbortSignal as unknown as Record<symbol, unknown>)[kNodeEventTarget]) {
    Object.defineProperty(AbortSignal, kNodeEventTarget, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
}

/**
 * A scheduled ScheduleWakeup entry awaiting fire, tracked per thread. Backed
 * by a durable one-shot Scheduler item (schedule.type 'once', origin
 * 'wakeup') rather than a volatile in-memory timer — see
 * ClaudeThreadsPlugin.getPendingWakeups, which derives these from
 * this.scheduler.listItems() so they survive a plugin reload/restart.
 */
export interface PendingWakeup {
  /** Wall-clock epoch ms at which the wake-up will fire. Drives the UI countdown. */
  fireAt: number;
  /** Agent-supplied reason for the wake-up, surfaced in the dashboard and banner. */
  reason: string;
}

/**
 * Persist AgentRun snapshots as they change, rather than waiting for the
 * owning turn to settle. This is deliberately a small exported seam so the
 * crash-recovery contract can be covered without constructing an Obsidian App.
 */
export function subscribeAgentRunPersistence(
  manager: Pick<ThreadManager, 'subscribe'>,
  persist: () => void,
): () => void {
  return manager.subscribe((_threadId, event) => {
    if (event.type === 'agent_runs_changed') persist();
  });
}

export default class ClaudeThreadsPlugin extends Plugin {
  private settingTab?: ClaudeThreadsSettingTab;
  private settingSectionTabs = new Map<SettingsTabId, ClaudeThreadsSettingTab>();
  private projectsSectionId?: string;
  private remoteSectionId?: string;
  private secretsSectionId?: string;
  /** Stable peer-plugin entry point. Its v1 generation is revoked on unload. */
  api!: { readonly v1: ClaudeThreadsApiV1 };
  settings!: PluginSettings;
  manager!: ThreadManager;
  /** Connections to the remote agent-threads daemons (Settings -> Remote daemons). */
  daemonRegistry: DaemonRegistry | null = null;
  /** Pushes allowlisted secrets to remote daemons (`RemoteDaemonConfig.pushedSecrets`); see src/remote/secretPush.ts. */
  remoteSecretPush: RemoteSecretPush | null = null;
  /** Warnings already shown, so a missing admin token is reported once, not on every send. */
  private readonly shownSecretPushWarnings = new Set<string>();
  /** Last MCP server status each remote daemon reported (shown in Settings, Remote). */
  readonly daemonMcpStatus = new DaemonMcpStatusStore();
  /** Syncs the Settings MCP servers the user opted in for each remote daemon (see remote/mcpSync.ts). */
  mcpSync: McpSyncEngine | null = null;
  private localMcpTransport: McpSyncTransport | null = null;
  /** The managed daemon in a container on this Mac (desktop only; see src/localDaemon/). */
  localDaemon: import('./localDaemon/controller').LocalDaemonController | null = null;
  /** Delivers the Geode GitHub connection to the managed daemon (desktop with a Geode GitHub bridge only). */
  localDaemonGithub: import('./localDaemon/githubDelivery').LocalDaemonGithubDelivery | null = null;
  /** Environment, skills and AWS credentials for threads on the managed daemon (see localDaemon/sessionPrep.ts). */
  localDaemonPrep: import('./localDaemon/sessionPrep').LocalDaemonSessionPrep | null = null;
  private remoteSkillsSync: RemoteSkillsSync | null = null;
  private readonly localDaemonExtras = new Map<string, { envKind?: string; pluginPaths?: string[] }>();
  /** What the Run on picker asks for a daemon's folders (advertised workspaces, subfolders). */
  remoteFolders: RemoteFolderSource | null = null;
  /** Repositories each remote daemon keeps cloned (Settings, Remote, edit daemon). */
  remoteRepos: RemoteReposSource | null = null;
  /** The daemon's concurrent-turn cap (Settings, Remote daemons). Changing it uses a short-lived admin connection. */
  remoteLimits: RemoteLimitsSource | null = null;
  persistence!: VaultPersistence;
  inProcessSummarizer!: InProcessSummarizer;
  wakeLock!: WakeLockService;
  scheduler!: import('./Scheduler').Scheduler;
  statusLine: import('./StatusLineService').StatusLineService | null = null;
  gitDiff: import('./GitDiffService').GitDiffService | null = null;
  documentWatch: import('./DocumentWatchService').DocumentWatchService | null = null;
  agentBrowser: import('./agentBrowser/AgentBrowserPool').AgentBrowserPool | null = null;
  private webViewerFeedbackCleanup: (() => void) | null = null;
  /**
   * Shared login-handoff state (ADR-0014) for the Agent Browser pane and the
   * chat's browser session card. Null whenever the agent browser is off.
   */
  loginHandoff: import('./agentBrowser/LoginHandoffController').LoginHandoffController | null = null;
  contextPanel!: ContextPanelController;
  googleWorkspaceMcp?: import('./GoogleWorkspaceMcp').GoogleWorkspaceMcp;
  /** Geode GitHub connection (undefined bridge on Obsidian / Geode < 0.25). */
  githubBroker?: import('./githubCredentials').GithubCredentialBroker;
  githubHost?: import('./githubHostDelivery').GithubHostDelivery;
  oauthMcpRegistry?: import('./OAuthMcpRegistry').OAuthMcpRegistry;
  /**
   * Collapses a double-clicked Compass "Send to Agent" into one thread. Owned
   * by the plugin instance so it is discarded with the plugin on unload — a
   * module-level singleton would survive a disable/enable cycle and keep
   * suppressing handoffs the freshly-enabled plugin has never seen.
   */
  private readonly compassHandoffDebouncer = new HandoffDebouncer();
  /**
   * Shared MCP-registration state, promoted from `onloadDesktop()` locals so
   * both the agent-tool factory (per-thread) and the peer-plugin public API
   * (`initializePublicApi()`, no calling thread) can drive the exact same
   * confirm-then-save transaction and host-availability guard.
   */
  private mcpRegistrationModals = new Set<McpRegistrationModal>();
  private mcpRegistrationAvailable = true;
  private registerMcpServerFn?: ReturnType<typeof createMcpRegistration>;

  /**
   * MCP-server warnings already shown as a Notice this plugin load, so a
   * persistent misconfiguration doesn't re-notify on every single thread start.
   *
   * Deliberately not cleared on saveSettings(): that is the plugin's general
   * persistence path (threads, projects, scheduler state), so clearing there
   * would re-arm the notice several times a minute. Each distinct message is
   * shown once per load; the durable surface is Settings → MCP, which
   * recomputes the warning every time the tab is drawn.
   */
  private reportedMcpWarnings = new Set<string>();

  /**
   * Managed `threadExecution` policy (docs/managed-policy.md). Reads go to the host every time (`read()`); `peek()` is
   * only for advisory UI and for synchronous spots whose caller has just read it. Fails open without a host bridge.
   */
  managedPolicy: ManagedPolicyService = new ManagedPolicyService({
    bridge: () => resolvePolicyBridge(window as unknown as { geode?: { getEffectivePolicy?: unknown } }),
  });

  /** Why the administrator's policy forbids connecting to / pushing to this daemon, or undefined. Uses the last snapshot. */
  daemonPolicyDenial = (daemon: RemoteDaemonConfig): string | undefined =>
    daemonUseDenial(this.managedPolicy.peek(), policyTargetOfDaemon(daemon, LOCAL_DAEMON_ID));

  // Remote access (desktop and mobile)
  relayClient: RelayClient | null = null;
  mobileStore: MobileThreadStore | null = null;

  /**
   * Models discovered from the Claude Code CLI via the SDK capabilities query.
   * Populated after the first session starts; used by SettingsTab to build
   * dynamic model dropdowns. Deduplicated by model value across sessions.
   */
  discoveredModels: import('@anthropic-ai/claude-agent-sdk').ModelInfo[] = [];
  /** Model catalogs are distinct: a Codex model ID must never populate a Claude picker (or vice versa). */
  discoveredModelsByHarness: Record<AgentHarness, import('@anthropic-ai/claude-agent-sdk').ModelInfo[]> = {
    claude: [],
    codex: [],
    opencode: [],
    antigravity: [],
  };


  // Tracks background-task-monitor timeout IDs keyed by threadId (one timer per thread at a time).
  private pendingBgTaskTimers = new Map<string, number>();
  private persistenceWriterToken?: PersistenceWriterToken;
  private publicApiService?: ClaudeThreadsApiService;
  /**
   * Host-owned artifact provider registry. Built-in Design registers into it
   * through the public `extensions.registerArtifactProvider` surface, exactly
   * as a peer plugin would (ADR-0008).
   */
  readonly artifactProviders = new ArtifactProviderRegistry({
    fallbacks: [createLegacyDesignArtifactContribution()],
  });
  readonly messageContentProviders = new MessageContentProviderRegistry();
  /**
   * Host-owned agent tool registry. Read by `mcpServerFactory` each time a
   * session's MCP servers are built; peers write into it only through
   * `extensions.registerAgentTool` (ADR-0008).
   *
   * Reserved names are resolved lazily and memoized: the built-in catalog is
   * fixed for a given host, and computing it eagerly during field
   * initialisation would run before `this.app` is usable.
   */
  readonly agentTools = new AgentToolRegistry({ reservedNames: () => this.reservedAgentToolNames() });
  /**
   * Providers behind the `agent_threads_help` tool. Peers write into it only through `extensions.registerHelpProvider`;
   * the built-in `agent-threads.docs` provider is registered in onload. A peer's `docRoots` may only point into its
   * own plugin directory or the vault.
   */
  readonly helpProviders = new HelpProviderRegistry({
    host: () => detectHostName(window as unknown as { geode?: unknown }) === 'Geode' ? 'geode' : 'obsidian',
    allowedRootBases: (owner) => {
      const root = this.manager?.vaultRoot;
      if (!root) return [];
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pathNode = require('path') as typeof import('path');
      return [root, pathNode.join(root, this.app.vault.configDir, 'plugins', owner.pluginId)];
    },
  });
  readonly slashCommands = new SlashCommandRegistry({ reservedNames: () => [
    ...THREAD_BUILTIN_COMMANDS.map(command => command.name),
    ...DISPATCH_BUILTIN_COMMANDS.map(command => command.name),
    'fork',
    ...(this.settings && escalationCommand(this.settings) ? [escalationCommand(this.settings)!.name] : []),
  ] });
  private reservedAgentToolNamesCache?: readonly string[];

  private reservedAgentToolNames(): readonly string[] {
    // Built with default options deliberately. The optional tools (Web Viewer,
    // agent browser) are the *narrower* set, so reserving the full catalog
    // means a contribution can never collide with a built-in that happens to
    // be switched off right now and switched on later.
    if (!this.reservedAgentToolNamesCache) {
      try {
        // Lazily required like every other ObsidianTools use in this file: the
        // module pulls in Node built-ins and the Agent SDK, so a static import
        // would break the mobile bundle.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { builtInMcpToolNames } = require('./ObsidianTools') as typeof import('./ObsidianTools');
        this.reservedAgentToolNamesCache = builtInMcpToolNames(this.app);
      } catch {
        // A host that cannot build MCP servers runs no agent tools either, so
        // there is nothing to collide with.
        this.reservedAgentToolNamesCache = [];
      }
    }
    return this.reservedAgentToolNamesCache;
  }

  /** Maximum number of poll attempts per thread before giving up on background task monitoring. */
  private static readonly BG_TASK_MAX_POLLS = 10;
  /** How long to wait between background task poll attempts. */
  private static readonly BG_TASK_POLL_INTERVAL_MS = 30_000;

  /** Forwards the managed daemon container's loopback ports to this Mac, for the browser tools (desktop only). */
  private daemonPortForwarder: import('./localDaemon/portForward').DaemonPortForwarder | null = null;

  private async resolveDaemonLoopbackUrl(threadId: string, url: string): Promise<import('./loopbackUrl').DaemonUrlResolution> {
    const remote = this.manager.getThread(threadId)?.remote;
    const daemon = remote ? (this.settings.remoteDaemons ?? []).find((d) => d.id === remote.daemonId) : undefined;
    const adapter = this.app.vault.adapter;
    if (daemon?.managed !== 'local-container' || Platform.isMobile || !(adapter instanceof FileSystemAdapter)) return { kind: 'passthrough' };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseLoopbackHttpUrl } = require('./loopbackUrl') as typeof import('./loopbackUrl');
    if (!parseLoopbackHttpUrl(url)) return { kind: 'passthrough' };
    if (!this.daemonPortForwarder) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createDaemonPortForwarder } = require('./localDaemon/portForward') as typeof import('./localDaemon/portForward');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { containerNameFor } = require('./localDaemon/spec') as typeof import('./localDaemon/spec');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createDefaultVmCommandRunner } = require('./containerCli') as typeof import('./containerCli');
      const base = adapter.getBasePath();
      this.daemonPortForwarder = createDaemonPortForwarder({ containerName: () => containerNameFor(base), runner: () => createDefaultVmCommandRunner() });
    }
    return this.daemonPortForwarder.resolve(url);
  }

  /** Geode-only: connected external roots. Undefined on Obsidian / older Geode -> no extras. */
  private async listExternalMountRoots() {
    const host = (this.app as unknown as {
      host?: { externalRoots?: { listMountRoots?: () => Promise<Array<{ rootId: string; label: string; path: string; projectId?: string }>> } };
    }).host;
    return host?.externalRoots?.listMountRoots?.();
  }

  async onload(): Promise<void> {
    // Claim persistence before any awaited startup work. Obsidian may construct
    // this generation before the prior instance's async onunload has finished.
    const fence = sharedPersistenceWriterFence();
    this.persistenceWriterToken = fence.claim();
    await fence.drain();
    // Built-in Lucide icon names need no registration. Never register a raw
    // 24×24 Lucide fragment via addIcon(): it wraps content in a 100×100
    // viewBox, so the glyph renders as a tiny dot in the top-left corner, and a
    // custom icon shadows the built-in of the same name everywhere. Custom
    // brand marks live in harnessBrandIcons.ts, pre-scaled to 100×100.

    await this.loadSettings();

    // Apply debug logging preference before any subsystems start.
    setDebugLogging(this.settings.debugLogging ?? false);

    // Apply the local-only telemetry preference. Counter bumps and the perf
    // sampler are gated on this (and on desktop). Sampler wiring happens later in
    // onloadDesktop() once the workspace views exist.
    telemetry.setEnabled(this.settings.telemetryEnabled ?? true);

    // Enable SDK verbose debug logging when debug mode is on.
    // The SDK checks process.env.DEBUG_SDK lazily via a memoized fn — set it before any SDK call.
    // Desktop only: process.env is a Node.js global not available on mobile.
    if (!Platform.isMobile && this.settings.debugLogging && !process.env.DEBUG_SDK) {
      process.env.DEBUG_SDK = '1';
      process.env.CLAUDE_CODE_DEBUG_LOGS_DIR = `${process.env.HOME}/.claude/debug/claude-threads`;
      debugLog('[ClaudeThreads] SDK debug logging enabled → ~/.claude/debug/claude-threads/');
    }

    if (Platform.isMobile) {
      try {
        await this.onloadMobile();
      } catch (err) {
        console.error('[ClaudeThreads] Mobile initialization failed:', err);
        new Notice('Agent Threads failed to load on mobile. Check the developer console for details.');
      }
    } else {
      await this.onloadDesktop();
    }

    // Geode's global quick switcher (Cmd+O) lets plugins add rows; real Obsidian
    // has no such API, so this is a no-op there. Dispatch is desktop-only and
    // mirrors the dispatch input: default project/cwd, then open the new thread.
    if (!Platform.isMobile) {
      registerDispatchQuickSwitcher(this, (text) => {
        void this.dispatchNewThread(text)
          .then((threadId) => this.openThreadInChatView(threadId))
          .catch((err) => {
            console.error('[ClaudeThreads] Quick switcher dispatch failed:', err);
            new Notice('Could not start a new conversation. Check the developer console for details.');
          });
      });
    }

    // Diagnostics command (both platforms). Desktop-gated inside the handler so
    // it's discoverable on mobile but shows a "desktop only" Notice there.
    this.addCommand({
      id: 'generate-diagnostics-report',
      name: 'Generate diagnostics report',
      callback: () => {
        void this.runDiagnosticsReport();
      },
    });

    // Settings tab (both platforms)
    // On hosts that support it (Geode), register each section so it lists in the
    // host Settings sidebar. Obsidian (and mobile) keep the single tabbed pane.
    const host = this as unknown as {
      addSettingSection?: (s: { id: string; name: string; tab: ClaudeThreadsSettingTab }) => string;
    };
    if (!Platform.isMobile && typeof host.addSettingSection === 'function') {
      for (const section of SETTINGS_SECTIONS) {
        const tab = new ClaudeThreadsSettingTab(this.app, this, section.id);
        const tabId = host.addSettingSection({ id: section.id, name: section.label, tab });
        this.settingSectionTabs.set(section.id, tab);
        if (section.id === 'projects') this.projectsSectionId = tabId;
        if (section.id === 'remote') this.remoteSectionId = tabId;
        if (section.id === 'secrets') this.secretsSectionId = tabId;
      }
    } else {
      this.settingTab = new ClaudeThreadsSettingTab(this.app, this);
      this.addSettingTab(this.settingTab);
    }
  }

  private async onloadDesktop(): Promise<void> {
    // Lazy-load desktop-only modules. Because these are declared as `import type`
    // at the top of the file, esbuild does not run their module-level code until
    // the require() below is first called — which only happens on desktop.
    // (On mobile we never reach this function, so Node.js built-ins are never required.)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ThreadsView } = require('./ThreadsView') as typeof import('./ThreadsView');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AgentDashboard } = require('./AgentDashboard') as typeof import('./AgentDashboard');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { KanbanView } = require('./KanbanView') as typeof import('./KanbanView');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ThreadManager } = require('./ThreadManager') as typeof import('./ThreadManager');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { VaultPersistence } = require('./VaultPersistence') as typeof import('./VaultPersistence');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { InProcessSummarizer } = require('./InProcessSummarizer') as typeof import('./InProcessSummarizer');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { WakeLockService } = require('./WakeLockService') as typeof import('./WakeLockService');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Scheduler } = require('./Scheduler') as typeof import('./Scheduler');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createClaudeThreadsMcpServers, computeUiStatus } = require('./ObsidianTools') as typeof import('./ObsidianTools');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { SkillsManagerView } = require('./SkillsManagerView') as typeof import('./SkillsManagerView');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ContextPanelController } = require('./ContextPanelController') as typeof import('./ContextPanelController');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const skillManager = require('./skillManager') as typeof import('./skillManager');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { StatusLineService } = require('./StatusLineService') as typeof import('./StatusLineService');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { GitDiffService } = require('./GitDiffService') as typeof import('./GitDiffService');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { resolveMcpServers } = require('./mcpServerStore') as typeof import('./mcpServerStore');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const skillPaths = require('./skillPaths') as typeof import('./skillPaths');

    const { GoogleWorkspaceMcp } = require('./GoogleWorkspaceMcp') as typeof import('./GoogleWorkspaceMcp');
    this.settings.googleWorkspaceBindings ??= {};
    this.googleWorkspaceMcp = new GoogleWorkspaceMcp(() =>
      (this.app as unknown as { plugins?: { getPlugin(id: string): unknown } }).plugins?.getPlugin('obsidian-gdocs-sync'), undefined, undefined,
      { bindings: this.settings.googleWorkspaceBindings, save: () => this.saveSettings() },
      // Large-file Drive tools may only touch the thread's working directory and the vault.
      (threadId) => [this.manager.getThread(threadId)?.cwd, this.manager.vaultRoot].filter((root): root is string => !!root));
    // A new listening origin invalidates every URL/capability sessions were built with.
    this.googleWorkspaceMcp.onOriginChange = () => { this.manager?.requestAllSessionsRestart(); };
    await this.googleWorkspaceMcp.configure(this.settings.googleWorkspaceMcp ?? {});
    this.register(() => this.googleWorkspaceMcp?.close());

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { OAuthMcpRegistry } = require('./OAuthMcpRegistry') as typeof import('./OAuthMcpRegistry');
    this.settings.oauthMcpServers ??= {};
    this.settings.oauthMcpState ??= {};
    this.oauthMcpRegistry = new OAuthMcpRegistry({
      getSettings: () => this.settings,
      save: () => this.saveSettings(),
      secretStorage: this.app.secretStorage,
      // Consent goes to the SYSTEM browser, deliberately NOT the in-app Web
      // Viewer: registration runs behind a modal confirmation dialog, so an
      // in-app tab would render behind it and be unclickable, and consent
      // usually needs the SSO session / passkey / password manager that only
      // exists in the real browser. See openOAuthConsentUrl for the full
      // rationale and why the 127.0.0.1 callback still works.
      openUrl: async (url: string) => {
        const target = await openOAuthConsentUrl(url, {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          resolveShell: () => (require('electron') as { shell?: ExternalShellLike }).shell,
          fallbackOpen: (u) => { window.open(u, '_blank'); },
        });
        return { target };
      },
      // New proxies mean new capability tokens/ports; rebuild sessions holding the old ones.
      onCapabilityLayerChanged: () => { this.manager?.requestAllSessionsRestart(); },
    });
    await this.oauthMcpRegistry.configure();
    this.register(() => this.oauthMcpRegistry?.close());

    // Resolve the skill roots before anything reads them. Everything the plugin
    // installs goes under <vault>/<plugin-dir>/skills/; ~/.claude/ is scanned
    // but never written.
    {
      const adapter = this.app.vault.adapter;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const osNode = require('os') as typeof import('os');
      const vaultRoot = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
      skillPaths.setSkillRoots(
        { ...skillPaths.computeSkillRoots(vaultRoot, this.manifest?.dir ?? '', osNode.homedir()), localRoot: this.getLocalSkillsRoot() },
      );
    }

    this.detectClaudeBinary();
    void this.refreshClaudeCliInfo();
    this.detectCodexBinary();
    this.detectOpenCodeBinary();
    this.detectAntigravityBinary();
    this.resolveSkillSourceClonePaths();
    this.scheduleGithubSourceClonePass();
    this.registerInterval(window.setInterval(() => { void this.runSkillSourceAutoUpdate(); }, 6 * 60 * 60 * 1000));

    // Mask stored secret values in every log sink (console, ring, raw JSONL).
    setKnownSecretsProvider(() => this.collectSecretValues());
    this.register(() => setKnownSecretsProvider(null));
    // Images are externalized through the vault API / Geode bridge (ADR-0003);
    // core only sees the AttachmentStore interface. App and vaultFolder are read
    // lazily because settings load and app wiring finish after construction.
    this.manager = new ThreadManager(
      this.settings,
      new AttachmentWriter(() => this.app, () => this.settings.vaultFolder),
      canvasThumbnailGenerator,
    );
    this.manager.startIdleReaper();
    this.register(() => this.manager?.stopIdleReaper());
    // The orchestrator chip's popover lives on <body>; a reload must not leave the old generation's nodes behind.
    // Unconditional on purpose: it is not part of the optional agent-browser feature.
    removeStrayOrchestratorPopovers();
    this.register(() => disposeOrchestratorChip());
    // Remote daemons: one client per configured daemon, tokens read from the keychain at each (re)connect.
    this.daemonRegistry = new DaemonRegistry({
      getDaemons: () => this.settings.remoteDaemons ?? [],
      getToken: (daemon) => this.app.secretStorage.getSecret(secretStorageKey(daemon.tokenSecretName)) || undefined,
      createSocket: createPluginWebSocketFactory(),
      clientVersion: this.manifest.version,
      getInstanceId: () => this.settings.remoteClientId,
      policy: this.managedPolicy,
      localDaemonId: LOCAL_DAEMON_ID,
      getMounts: (daemonId) => (this.localDaemon && daemonId === LOCAL_DAEMON_ID ? this.localDaemon.currentMounts() : undefined),
      getMcpSync: (daemonId) => (this.mcpSync ? { synced: this.mcpSync.syncedNamesOf(daemonId), reasonFor: (name) => this.mcpSync?.unsyncedReasonOf(daemonId, name) } : undefined),
      log: (message) => debugLog(message),
    });
    this.remoteSecretPush = new RemoteSecretPush({
      daemons: () => this.settings.remoteDaemons ?? [],
      // A separate, optional admin token: `creds.push` needs admin scope, the everyday token is control.
      adminToken: (daemon) => this.app.secretStorage.getSecret(secretStorageKey(adminTokenSecretNameFor(daemon.id))) || undefined,
      // The Claude token "Sign in to Claude" minted on that daemon: always pushed, to that daemon only.
      managedClaudeToken: (daemon) => this.app.secretStorage.getSecret(secretStorageKey(remoteOAuthTokenSecretNameFor(daemon.id))) || undefined,
      // What a host session would get: Extra environment variables, then the keychain secrets visible to the project.
      resolveEnv: (projectId) => ({ ...parseExtraEnv(effectiveExtraEnv(this.settings)), ...(this.manager.secretEnvResolver?.(projectId) ?? {}) }),
      createClient: (daemon, adminToken) => this.createAdminDaemonClient(daemon, adminToken),
      policyDenial: this.daemonPolicyDenial,
      log: (message) => debugLog(message),
    });
    // Quit: re-push without the secrets (bounded, best effort); the daemon's TTL deletes whatever this cannot reach.
    this.register(() => { void this.remoteSecretPush?.stop(); });
    // Keeps pushed kinds from lapsing between messages (reconcile re-pushes only kinds older than half the TTL), so a
    // daemon-side session restart with no send from here still finds its environment.
    this.registerInterval(window.setInterval(() => { void this.remoteSecretPush?.reconcile(); }, 10 * 60 * 1000));
    this.remoteFolders = createRemoteFolderSource(this.daemonRegistry);
    this.remoteRepos = createRemoteReposSource(this.daemonRegistry);
    this.remoteLimits = createRemoteLimitsSource(this.daemonRegistry, {
      adminToken: (id) => {
        const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === id);
        return daemon ? this.app.secretStorage.getSecret(secretStorageKey(adminTokenSecretNameFor(daemon.id))) || undefined : undefined;
      },
      createClient: (id, adminToken) => {
        const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === id);
        if (!daemon) throw new Error('This daemon is no longer configured.');
        return this.createAdminDaemonClient(daemon, adminToken, { reconnect: false });
      },
      warm: (client, timeoutMs) => warmClient(client as DaemonClient, timeoutMs),
    });
    this.register(() => { this.daemonRegistry?.disposeAll(); });
    this.manager.remoteDaemons = this.daemonRegistry;
    this.manager.managedPolicy = this.managedPolicy;
    // Prime the snapshot (advisory UI, the registry's synchronous guard) and keep it from going stale: every send also
    // re-reads, this covers idle time. Reads are cheap IPC calls; the file is read by the host.
    void this.managedPolicy.read();
    this.registerInterval(window.setInterval(() => { void this.managedPolicy.read(); }, 30_000));
    this.registerDomEvent(window, 'focus', () => { void this.managedPolicy.read(); });
    this.manager.daemonMcpStatus = this.daemonMcpStatus;
    this.setUpLocalDaemon();
    this.setUpMcpSync();
    this.warmRunOnPriorityDaemons();
    // Lets the manager detect sessions holding stale Google/OAuth proxy configs (per-send check).
    this.manager.proxyMcpServersForThread = (threadId) => ({
      ...(this.googleWorkspaceMcp?.serversForThread(threadId) ?? {}),
      ...(this.oauthMcpRegistry?.serversForThread(threadId) ?? {}),
    });
    this.contextPanel = new ContextPanelController(this.app, () =>
      this.app.workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null,
      () => this.settings.conversationCompanionMarker,
      async (marker) => {
        if (marker) this.settings.conversationCompanionMarker = marker;
        else delete this.settings.conversationCompanionMarker;
        await this.saveSettings();
      },
    );
    this.register(() => { void this.contextPanel.dispose(); });
    const deferredThreadArchiver = createDeferredThreadArchiver(
      this.manager,
      async (id) => {
        await this.archiveThreadById(id);
        await this.saveSettings();
      },
    );
    this.register(() => deferredThreadArchiver.dispose());
    this.manager.hostName = detectHostName(window as unknown as { geode?: unknown });
    this.register(registerAgentThreadsDocs(this.helpProviders).dispose);
    // One callback instance means one transaction queue across every per-thread
    // MCP server. Project updates from separate threads cannot overlap saves or
    // rollbacks against the shared manager state.
    const updateProjectFromAgent = createAgentProjectUpdateCallback({
      getProject: id => this.manager.getProject(id),
      updateProject: (id, patch) => this.manager.updateProject(id, patch),
      getProjectCwd: project => this.manager.getProjectCwd(project),
      saveSettings: () => this.saveSettings(),
    });
    // Use a per-thread factory so the set_working_directory tool can close over the
    // correct threadId without shared mutable state across concurrent sessions.
    this.register(() => {
      this.mcpRegistrationAvailable = false;
      for (const modal of this.mcpRegistrationModals) modal.close();
    });
    this.registerMcpServerFn = createMcpRegistration({
      getSettings: () => this.settings,
      save: () => this.saveSettings(),
      confirm: entry => new Promise<boolean>((resolve, reject) => {
        if (!this.mcpRegistrationAvailable) { reject(new Error('Host unavailable')); return; }
        const modal = new McpRegistrationModal(this.app, entry, accepted => {
          this.mcpRegistrationModals.delete(modal);
          resolve(accepted);
        });
        this.mcpRegistrationModals.add(modal);
        try { modal.open(); }
        catch (error) { this.mcpRegistrationModals.delete(modal); reject(error); }
      }),
    });
    const buildBuiltInMcpServers = (threadId: string, initialCwd: string, hostExec?: HostExecHooks, forDaemon = false) =>
        createClaudeThreadsMcpServers(this.app, {
          ...(hostExec ? { hostExec } : {}),
          // A thread on a daemon is told only saved or cancelled by request_secret (see requestSecretForDaemonThread).
          ...(forDaemon ? { minimalSecretResult: true } : {}),
          // Contributed agent tools, bound to this thread here — the host does
          // the binding so a peer never reaches the factory (ADR-0008). Built-in
          // Design arrives through this list like any other contribution; there
          // is no privileged onEnterDesignMode option any more.
          //
          // Bound at construction, so a tool registered before this session was
          // built is present and one registered after is not. Retrofitting a
          // live session is deliberately not attempted: the agent's tool
          // catalog is already fixed for the turn in flight.
          contributedTools: this.agentTools.bindAll(threadId, this.agentToolHost(threadId)),
          helpProviders: this.helpProviders,
          harness: (h => h === 'claude' || h === 'codex' ? h : undefined)(this.manager.getThread(threadId)?.agentHarness),
          onWatchDocument: path => this.watchDocument(threadId, path),
          onUnwatchDocument: opts => this.unwatchDocument(threadId, opts),
          onListWatchedDocuments: () => this.listWatchedDocuments(threadId),
          onRegisterMcpServer: input => {
            const caller = this.manager.getThread(threadId);
            const interactive = this.mcpRegistrationAvailable && !!caller && !caller.scheduledItemId;
            return this.registerExternalMcpServer(input, interactive);
          },
          enableOpenUrl: (this.settings.enableWebViewerTool ?? true) && isWebViewerEnabled(this.app),
          // Undefined when the pool is off or the host cannot support guests, in
          // which case the browser_* tools are not registered at all. `capable`
          // is checked here rather than inside the tools so an unsupported host
          // costs nothing per turn instead of advertising tools that only refuse.
          browser: this.agentBrowser?.capable ? this.createThreadBrowser(threadId) : undefined,
          openContextualFile: async (file) => {
            if (!this.isConversationFirst()) return false;
            await this.contextPanel.openFile(file);
            return true;
          },
          openContextualUrl: async (url) => {
            if (!this.isConversationFirst()) return false;
            const reusedTab = await this.contextPanel.setViewState({
              type: 'webviewer', active: true, state: { url },
            });
            return { reusedTab };
          },
          initialCwd,
          onSetCwd: (newCwd: string, originRepoPath?: string | null) => {
            this.manager.setThreadCwd(threadId, newCwd, originRepoPath);
            this.saveSettings().catch(console.error);
          },
          // Read lazily so changing the setting takes effect on the next
          // enter_worktree call rather than requiring a session restart.
          getWorktreeRoot: () => this.settings.worktreeRoot,
          githubBroker: this.githubBroker,
          isGithubConnectionEnabled: () => this.settings.githubConnectionEnabled !== false,
          getGithubCommitEmail: () => this.settings.githubCommitEmail,
          onScheduleWakeup: async (delayMs: number, prompt: string, reason: string) => {
            // Durable one-shot Scheduler item instead of a bare window.setTimeout:
            // the old implementation tracked wake-ups only in an in-memory Map
            // that onunload() wiped on every plugin reload/restart/quit, and a
            // Mac sleep could drop the timer entirely with no record it ever
            // existed. Routing through the same Scheduler that backs the Cron
            // tools means this item is persisted to disk immediately, survives
            // a reload, and — if the fire time is missed entirely (app closed,
            // machine asleep) — still catches up shortly after the next load
            // instead of silently vanishing. See Scheduler.fire()'s 'once'
            // branch: it self-deletes after firing instead of rearming, and
            // getPendingWakeups/hasPendingWakeup/cancelWakeups below read this
            // same durable state rather than a separate volatile registry.
            const sourceThread = this.manager.getThread(threadId);
            await this.scheduler.createItem({
              name: `Wakeup: ${reason}`,
              prompt,
              schedule: { type: 'once', fireAt: Date.now() + delayMs },
              enabled: true,
              targetThreadId: threadId,
              cwd: sourceThread?.cwd,
              projectId: sourceThread?.projectId,
              origin: 'wakeup',
            });
            this.manager.notifyWakeupChanged(threadId);
            debugLog(`[ClaudeThreads] ScheduleWakeup registered for thread ${threadId} in ${delayMs}ms — ${reason}`);
          },
          createThread: createAgentThreadCallback({
            sourceThreadId: threadId,
            getThread: id => this.manager.getThread(id),
            createThread: (title, cwd, projectId, runOn) => this.createThreadFromAgent(threadId, title, cwd, projectId, runOn),
            saveSettings: () => this.saveSettings(),
            sendMessage: (id, prompt) => this.manager.sendMessage(id, prompt),
            requestApproval: (toolName, detail) => this.manager.requestToolApproval(threadId, toolName, detail),
            getProjectName: id => this.manager.getProject(id)?.name,
            authorizeProject: (projectId, elevatedProjectId) => {
              const caller = this.manager.getThread(threadId);
              if (!caller) return false;
              const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, this.manager.getProjects());
              return authorizeThreadAccess(role, projectId, elevatedProjectId);
            },
          }),
          threadId,
          getOrchestratorThreadId: () => this.settings.orchestratorThreadId,
          isOrchestratorThread: (id) => id === this.settings.orchestratorThreadId || this.manager.getProjects().some(project => project.orchestratorThreadId === id),
          authorizeThread: (targetId, elevatedProjectId, operation) => {
            const caller = this.manager.getThread(threadId);
            const target = this.manager.getThread(targetId);
            if (!caller || !target) return false;
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            if (operation === 'notes') return canWriteManagerNotes(role, target.projectId, elevatedProjectId, projects);
            return authorizeThreadAccess(role, target.projectId, elevatedProjectId);
          },
          explainAccessDenial: (targetId, elevatedProjectId) => {
            const caller = this.manager.getThread(threadId);
            const target = this.manager.getThread(targetId);
            if (!caller || !target) return undefined;
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            return explainThreadAccessDenial(role, target.projectId, elevatedProjectId);
          },
          explainProjectDenial: (projectId, elevatedProjectId) => {
            const caller = this.manager.getThread(threadId);
            if (!caller) return undefined;
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            return explainThreadAccessDenial(role, projectId, elevatedProjectId);
          },
          explainNotesDenial: (targetId, elevatedProjectId) => {
            const caller = this.manager.getThread(threadId);
            const target = this.manager.getThread(targetId);
            if (!caller || !target) return undefined;
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            return explainManagerNotesDenial(role, target.projectId, elevatedProjectId, projects);
          },
          authorizeProjectDestination: (projectId, elevatedProjectId, targetThreadId) => {
            const caller = this.manager.getThread(threadId);
            if (!caller) return false;
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, this.manager.getProjects());
            return authorizeProjectAssignment(role, projectId, { isSelf: targetThreadId === threadId, elevatedProjectId });
          },
          getThreadDetail: (id: string) => {
            const t = this.manager.getThread(id);
            if (!t) return undefined;
            const nonCompact = t.messages.filter((m: { role: string }) => m.role !== 'compact');
            const isRunning = this.manager.isRunning(id);
            return {
              id: t.id,
              title: t.title,
              status: t.status ?? 'waiting',
              uiStatus: computeUiStatus({
                isRunning,
                hasActiveBackgroundTasks: this.manager.hasActiveBackgroundTasks(id),
                lastError: t.lastError,
                messageCount: nonCompact.length,
                reviewed: t.reviewed,
              }),
              isRunning,
              lastError: t.lastError,
              reviewed: t.reviewed,
              projectId: t.projectId,
              ...(t.goal ? { goal: t.goal } : {}),
              cwd: t.cwd,
              originRepoPath: t.originRepoPath,
              projectNameOverride: t.projectNameOverride,
              prUrl: t.prUrl,
              scheduledItemId: t.scheduledItemId,
              scheduledItemName: t.scheduledItemName,
              updatedAt: t.updatedAt,
              messageCount: nonCompact.length,
              rawLogPath: t.rawLogPath,
              managerNotes: t.managerNotes,
              managerNotesSourceThreadId: t.managerNotesSourceThreadId,
              managerNotesUpdatedAt: t.managerNotesUpdatedAt,
              proposedReply: t.proposedReply,
              pendingDecisions: t.pendingDecisions,
              messages: nonCompact.map((m: { id: string; role: string; content: string; timestamp: number }) => ({
                id: m.id,
                role: m.role,
                content: m.content,
                timestamp: m.timestamp,
              })),
            };
          },
          openThread: (id: string) => this.openThreadInChatView(id),
          authorizeOrchestratorManagement: () => {
            const caller = this.manager.getThread(threadId);
            if (!caller) return false;
            return resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, this.manager.getProjects()).kind === 'portfolio';
          },
          listOrchestrators: () => this.listPublicOrchestrators(),
          setProjectOrchestratorEnabled: (projectId: string, enabled: boolean) => this.setPublicOrchestratorEnabled({ id: `project:${projectId}` }, enabled),
          getAllThreads: () => this.manager.getThreads().map((t: { id: string; title: string; status?: string; lastError?: string; reviewed?: boolean; projectId?: string; cwd?: string; originRepoPath?: string; projectNameOverride?: string; prUrl?: string; scheduledItemId?: string; scheduledItemName?: string; updatedAt: number; rawLogPath?: string; managerNotes?: string; proposedReply?: { text: string; generatedAt: number; sourceThreadId?: string }; pendingDecisions?: import("./types").PendingDecision[]; messages: Array<{ role: string }> }) => {
            const isRunning = this.manager.isRunning(t.id);
            const messageCount = t.messages.filter((m: { role: string }) => m.role !== 'compact').length;
            return {
              id: t.id,
              title: t.title,
              status: t.status ?? 'waiting',
              uiStatus: computeUiStatus({
                isRunning,
                hasActiveBackgroundTasks: this.manager.hasActiveBackgroundTasks(t.id),
                lastError: t.lastError,
                messageCount,
                reviewed: t.reviewed,
              }),
              isRunning,
              lastError: t.lastError,
              reviewed: t.reviewed,
              projectId: t.projectId,
              cwd: t.cwd,
              originRepoPath: t.originRepoPath,
              projectNameOverride: t.projectNameOverride,
              prUrl: t.prUrl,
              scheduledItemId: t.scheduledItemId,
              scheduledItemName: t.scheduledItemName,
              updatedAt: t.updatedAt,
              messageCount,
              rawLogPath: t.rawLogPath,
              managerNotes: t.managerNotes,
              managerNotesSourceThreadId: (t as typeof t & { managerNotesSourceThreadId?: string }).managerNotesSourceThreadId,
              managerNotesUpdatedAt: (t as typeof t & { managerNotesUpdatedAt?: number }).managerNotesUpdatedAt,
              proposedReply: t.proposedReply,
              pendingDecisions: t.pendingDecisions,
            };
          }),
          getAllProjects: () => this.manager.getProjects().map((p: Project) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            vaultFolder: p.vaultFolder,
            overviewPath: p.overviewPath,
            cwdOverride: p.cwdOverride,
            effectiveCwd: this.manager.getProjectCwd(p),
            orchestratorThreadId: p.orchestratorThreadId,
          })),
          createProject: (name, vaultFolder, description, cwdOverride, overviewPath) => {
            const p = this.manager.createProject(name, vaultFolder, description, cwdOverride, overviewPath);
            this.saveSettings().catch(console.error);
            return { id: p.id, name: p.name, description: p.description, vaultFolder: p.vaultFolder, overviewPath: p.overviewPath, cwdOverride: p.cwdOverride, effectiveCwd: this.manager.getProjectCwd(p) };
          },
          updateProject: updateProjectFromAgent,
          setThreadProject: (threadId, projectId, alignCwd) => {
            this.manager.setThreadProject(threadId, projectId, alignCwd);
            this.saveSettings().catch(console.error);
          },
          readThreadLog: (id: string, opts: { limit?: number; type?: string }) => this.manager.readRawLog(id, opts),
          isThreadRunning: (id: string) => this.manager.isRunning(id),
          sendMessageToThread: (id: string, message: string) => this.manager.sendMessage(id, message),
          archiveThread: async (id: string) => {
            await this.archiveThreadById(id);
            await this.saveSettings();
          },
          requestDeferredArchive: (id: string) => deferredThreadArchiver.request(id),
          setThreadNotes: (id: string, notes: string) => {
            const thread = this.manager.getThread(id);
            if (!thread) throw new Error(`Thread not found: ${id}`);
            if (notes) {
              thread.managerNotes = notes;
              thread.managerNotesSourceThreadId = threadId;
              thread.managerNotesUpdatedAt = Date.now();
            } else {
              delete thread.managerNotes;
              delete thread.managerNotesSourceThreadId;
              delete thread.managerNotesUpdatedAt;
            }
            this.manager.notifyManagerNotesChanged(id);
            this.saveSettings().catch(console.error);
          },
          getOrchestratorLedger: async (params) => {
            const caller = this.manager.getThread(threadId);
            if (!caller) throw new Error('Target is outside coordination scope.');
            const targetProjectId = params.projectId === null
              ? undefined
              : params.projectId !== undefined
                ? params.projectId.trim()
                : caller.projectId;
            if (params.projectId !== undefined && params.projectId !== null && !targetProjectId) {
              throw new Error('Target is outside coordination scope.');
            }
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            if (!authorizeThreadAccess(role, targetProjectId, params.elevatedProjectId)) {
              throw new Error(explainThreadAccessDenial(role, targetProjectId, params.elevatedProjectId) ?? OUT_OF_SCOPE_MESSAGE);
            }
            const project = targetProjectId !== undefined ? this.manager.getProject(targetProjectId) : undefined;
            if (targetProjectId !== undefined && !project) {
              throw new Error('Target is outside coordination scope.');
            }
            const ledgerPath = normalizePath(resolveOrchestratorLedgerPath(project ? project.name : null));
            const existing = this.app.vault.getAbstractFileByPath(ledgerPath);
            if (!(existing instanceof TFile)) {
              return { path: ledgerPath, exists: false, content: '' };
            }
            const content = await this.app.vault.read(existing);
            return { path: ledgerPath, exists: true, content };
          },
          setOrchestratorLedger: async (params) => {
            const caller = this.manager.getThread(threadId);
            if (!caller) throw new Error('Target is outside coordination scope.');
            const targetProjectId = params.projectId === null
              ? undefined
              : params.projectId !== undefined
                ? params.projectId.trim()
                : caller.projectId;
            if (params.projectId !== undefined && params.projectId !== null && !targetProjectId) {
              throw new Error('Target is outside coordination scope.');
            }
            const projects = this.manager.getProjects();
            const role = resolveCoordinationRole(threadId, this.settings.orchestratorThreadId, caller.projectId, projects);
            const notesDenial = explainManagerNotesDenial(role, targetProjectId, params.elevatedProjectId, projects);
            if (notesDenial) {
              throw new Error(notesDenial);
            }
            const project = targetProjectId !== undefined ? this.manager.getProject(targetProjectId) : undefined;
            if (targetProjectId !== undefined && !project) {
              throw new Error('Target is outside coordination scope.');
            }
            const ledgerPath = normalizePath(resolveOrchestratorLedgerPath(project ? project.name : null));
            const redacted = redactForStorage(params.content);
            const existing = this.app.vault.getAbstractFileByPath(ledgerPath);
            if (existing && !(existing instanceof TFile)) {
              throw new Error(`Ledger path is occupied by a folder: ${ledgerPath}`);
            }
            if (existing instanceof TFile) {
              await this.app.vault.modify(existing, redacted);
            } else if (redacted.length > 0) {
              const parts = ledgerPath.split('/').slice(0, -1);
              let currentDir = '';
              for (const part of parts) {
                currentDir = currentDir ? `${currentDir}/${part}` : part;
                if (!this.app.vault.getAbstractFileByPath(currentDir)) {
                  try {
                    await this.app.vault.createFolder(currentDir);
                  } catch {
                    // Folder may have been created concurrently.
                  }
                }
              }
              await this.app.vault.create(ledgerPath, redacted);
            }
            return { path: ledgerPath, bytes: new TextEncoder().encode(redacted).length };
          },
          setThreadProposedReply: (id: string, text: string) => {
            const thread = this.manager.getThread(id);
            if (!thread) throw new Error(`Thread not found: ${id}`);
            assertProposalOwnership(thread.proposedReply, threadId);
            thread.proposedReply = { text, generatedAt: Date.now(), sourceThreadId: threadId };
            this.manager.notifyProposedReplyChanged(id);
            this.saveSettings().catch(console.error);
          },
          clearThreadProposedReply: (id: string) => {
            const thread = this.manager.getThread(id);
            if (!thread) throw new Error(`Thread not found: ${id}`);
            delete thread.proposedReply;
            this.manager.notifyProposedReplyChanged(id);
            this.saveSettings().catch(console.error);
          },
          postThreadDecision: (id, input) => {
            const decision = this.manager.postDecision(id, threadId, input);
            this.saveSettings().catch(console.error);
            return decision.id;
          },
          clearThreadDecision: (id, decisionId) => {
            const cleared = this.manager.clearDecision(id, threadId, decisionId);
            if (cleared) this.saveSettings().catch(console.error);
            return cleared;
          },
          onCronCreate: (params) => this.createCronItemFromThread(threadId, params),
          onCronList: () => this.scheduler.listItems(),
          onCronUpdate: (id, patch) => this.scheduler.updateItem(id, patch),
          onCronDelete: (id) => this.scheduler.deleteItem(id),
          onSkillsListInstalled: async () => {
            const skills = await skillManager.listInstalledSkills(this.settings.skillSources ?? [], this.getManagedSkillRoots());
            return skills.map(({ content: _content, ...rest }) => rest);
          },
          onSkillsSearch: async (query, limit) => {
            const installed = await skillManager.listInstalledSkills(this.settings.skillSources ?? [], this.getManagedSkillRoots());
            return skillManager.searchMarketplaceSkills(query, limit ?? 15, installed, obsidianHttpFetch);
          },
          onSkillsGet: (identifier) => skillManager.getSkillDetail(identifier, this.settings.skillSources ?? [], this.getManagedSkillRoots(), obsidianHttpFetch),
          onSkillsListSources: () => skillManager.listSkillSources(this.settings.skillSources ?? []),
          onSkillsCheckUpdates: async () => {
            const results = await skillManager.checkAllSourcesForUpdates(this.settings.skillSources ?? []);
            let changed = false;
            for (const result of results) {
              if (result.error) continue;
              const source = (this.settings.skillSources ?? []).find((s) => s.id === result.id);
              if (!source) continue;
              source.behindCount = result.behindCount;
              source.lastFetched = result.lastFetched;
              changed = true;
            }
            if (changed) await this.saveSettings();
            return results;
          },
          // Agent-driven installs land in the vault like UI installs do. The
          // uninstall guard lives in skillManager (not here) because
          // ObsidianTools already converts a rejection into { error, isError }.
          onSkillsInstall: (params) => skillManager.installSkillFromMarketplace(params, {
            installRoot: this.getPluginSkillsRoot(),
          }),
          onSkillsCreateLocal: params => {
            const { createLocalSkill } = require('./localSkills') as typeof import('./localSkills');
            return createLocalSkill(this.getLocalSkillsRoot(), params, obsidianYamlParser);
          },
          onSkillsUpdateLocal: params => {
            const { updateLocalSkill } = require('./localSkills') as typeof import('./localSkills');
            return updateLocalSkill(this.getLocalSkillsRoot(), params, obsidianYamlParser);
          },
          onSkillsUninstall: (name) => skillManager.uninstallSkillByName(name, this.settings.skillSources ?? [], this.getManagedSkillRoots()),
          onSkillsUpdate: async (sourceId) => {
            const source = (this.settings.skillSources ?? []).find((s) => s.id === sourceId);
            if (!source) {
              throw new Error(`No skill source configured with id "${sourceId}"`);
            }
            const result = await skillManager.pullGithubSourceUpdates(source);
            source.behindCount = result.behindCount;
            source.lastFetched = result.lastFetched;
            await this.saveSettings();
            return result;
          },
          onRequestSecret: (secretName: string, reason: string, force?: boolean) =>
            this.requestSecretForThread(threadId, secretName, reason, force),
        });
    this.manager.mcpServerFactory = (threadId: string, initialCwd: string) => {
      try {
        const mcpServers = buildBuiltInMcpServers(threadId, initialCwd);
        const mcpDebug = Object.fromEntries(Object.entries(mcpServers).map(([key, server]) => [key, {
          type: (server as unknown as Record<string, unknown>).type,
          name: (server as unknown as Record<string, unknown>).name,
          hasInstance: 'instance' in server,
        }]));
        debugLog(`[ClaudeThreads] Built-in MCP servers created for thread ${threadId}:`, mcpDebug);

        // Merge the user's own external MCP servers (Settings → MCP, stored in
        // this plugin's data.json) so every thread — including scheduled and
        // looped ones — gets the same roster. ThreadManager feeds this single
        // result to BOTH harnesses: `claude.mcpServers` for the Agent SDK and,
        // after shape translation, `codex.mcpServers` for the Codex app-server.
        //
        // Secrets from the OS keychain expand the ${VAR_NAME} placeholders in
        // those configs. A server whose placeholders don't resolve is dropped
        // rather than injected with blanks — see resolveMcpServers.
        const projectId = this.manager.getThread(threadId)?.projectId;
        const resolvedSecrets = this.manager.secretEnvResolver?.(projectId) ?? {};
        const { servers: externalMcps, warnings } = resolveMcpServers(
          this.settings.mcpServers,
          { ...(process.env as Record<string, string>), ...resolvedSecrets },
        );
        const externalCount = Object.keys(externalMcps).length;
        if (externalCount > 0) {
          debugLog(`[ClaudeThreads] Merging ${externalCount} external MCP server(s) from plugin settings:`, Object.keys(externalMcps));
        }
        this.reportMcpWarnings(warnings);

        const googleMcps = this.googleWorkspaceMcp?.serversForThread(threadId) ?? {};
        if (Object.values(this.settings.googleWorkspaceMcp ?? {}).some(Boolean) && !Object.keys(googleMcps).length) {
          this.reportMcpWarnings([this.googleWorkspaceMcp?.status() ?? 'Google Workspace is unavailable. Check Settings → MCP.']);
        }
        const oauthMcps = this.oauthMcpRegistry?.serversForThread(threadId) ?? {};
        return mergeMcpServers<import('@anthropic-ai/claude-agent-sdk').McpServerConfig>(
          mergeMcpServers<import('@anthropic-ai/claude-agent-sdk').McpServerConfig>(
            mergeMcpServers<import('@anthropic-ai/claude-agent-sdk').McpServerConfig>(mcpServers, googleMcps), externalMcps), oauthMcps);
      } catch (err) {
        console.error('[ClaudeThreads] Failed to create built-in MCP servers:', err);
        return {} as Record<string, McpServerConfig>;
      }
    };
    // Tools a remote (daemon-hosted) thread may call back into on this computer: the thread's own built-in
    // vault/workspace/threads/... handlers plus the Google and OAuth brokers, filtered by toolRouting.ts and the
    // daemon's own settings. Only tool names, schemas and results ever leave; the broker URLs and their capability
    // headers stay in the sources created here.
    this.manager.remoteHostToolsFactory = (threadId: string, thread: Thread, hostExecPolicy: HostExecPolicyAccess) => {
      const daemonConfig = thread.remote ? this.settings.remoteDaemons?.find(d => d.id === thread.remote!.daemonId) : undefined;
      const daemonSettings = daemonConfig?.hostTools;
      // host_exec is enabled by default for the managed local daemon, and opt-in per daemon for remote daemons.
      // The app shows its Allow once / Always allow `<prefix>` / Deny card before ANY proxied call that needs approval,
      // so the handler's own prompt is satisfied by that card.
      let hostExec: HostExecHooks | undefined;
      let preApprove: ((tool: string, input: Record<string, unknown>) => boolean) | undefined;
      let builtInCwd = thread.cwd;
      // Managed policy: with host_exec disabled the handler is never built, so the tool does not exist for the session.
      // (RemoteHostTools and HostToolExecutor re-check on every manifest and call, so a later change also applies.)
      const hostExecOptedIn = !!daemonConfig && (
        daemonConfig.managed === 'local-container'
        || (daemonSettings?.enabled === true && (daemonSettings.routes?.exec === 'host' || daemonSettings.routes?.host_exec === 'host'))
      );
      if (hostExecOptedIn && !Platform.isMobile && hostExecPolicy.initial.enabled) {
        const execScope = { daemonId: daemonConfig.id, isManagedLocal: daemonConfig.managed === 'local-container' };
        hostExec = {
          isInteractive: () => this.mcpRegistrationAvailable && !this.manager.getThread(threadId)?.scheduledItemId,
          requestApproval: async () => true,
          redact: redactGithubSecrets,
        };
        // Scoped standing approval, the only one host_exec has (never alwaysAllowedTools): a saved command prefix
        // matched on whole tokens of a plain command, scoped per daemon. Read per call so a revoke in Settings applies
        // at once; scheduled or headless threads get none. The executor asks this only for a call it is about to show a card for.
        preApprove = (tool, input) =>
          tool === 'host_exec'
          && !this.manager.getThread(threadId)?.scheduledItemId
          && typeof input.command === 'string'
          && matchesHostExecPrefix(input.command, hostExecPrefixesForDaemon(this.settings, execScope));
        // The thread's cwd is a path on the daemon machine (or inside the local container); its default on this host
        // is the mapped vault folder, then the host vault root, then os.homedir() — never the remote thread.cwd.
        const mapping = daemonConfig.vaultMapping;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const osNode = require('os') as typeof import('os');
        builtInCwd = (mapping && thread.remote ? mapRemoteToLocal(mapping, this.manager.vaultRoot, thread.remote.remoteCwd) : undefined)
          ?? this.manager.vaultRoot ?? osNode.homedir();
      }
      const builtIn = buildBuiltInMcpServers(threadId, builtInCwd, hostExec, true).claude_threads.harnessTools;
      // Peer-contributed tools are already in `builtIn` (bound at session construction); name them so routing can tell
      // them from a built-in. Only those registered before this session was built are present in `builtIn`.
      const contributedTools = new Set(this.agentTools.list().map(t => t.name));
      const brokers: Record<string, { type?: string; url?: string; headers?: Record<string, string> }> = {
        ...(this.googleWorkspaceMcp?.serversForThread(threadId) ?? {}),
        ...(this.oauthMcpRegistry?.serversForThread(threadId) ?? {}),
      } as never;
      const mcpSources = Object.fromEntries(Object.entries(brokers)
        .filter(([, c]) => c.type === 'http' && typeof c.url === 'string')
        .map(([name, c]) => [name, createLoopbackMcpSource(c.url!, c.headers ?? {})]));
      // The managed local daemon can opt in to tools that write, schedule or touch secrets (off by default). Read
      // here, so a change in Settings applies to the next session that is opened.
      const optionalIds = daemonConfig?.managed === 'local-container' ? this.settings.localDaemon?.optionalTools : undefined;
      let routes = daemonSettings?.routes;
      // The managed local daemon is this user's own machine: contributed plugin tools default on there (the user can
      // name `plugins: 'absent'` to turn them off). Any other daemon needs an explicit `plugins: 'host'`.
      if (daemonConfig?.managed === 'local-container' && routes?.plugins === undefined) routes = { ...(routes ?? {}), plugins: 'host' };
      let optionalTools: ReadonlySet<string> | undefined;
      if (optionalIds?.length) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const opt = require('./localDaemon/optionalTools') as typeof import('./localDaemon/optionalTools');
        routes = opt.withOptionalRoutes(routes, optionalIds);
        optionalTools = opt.optionalToolsFor(optionalIds);
      }
      return new RemoteHostTools({ builtIn, mcpSources, overrides: routes, hostExecPolicy, contributedTools, ...(optionalTools ? { optionalTools } : {}), ...(preApprove ? { preApprove } : {}), log: m => debugLog(m) });
    };
    // Project vaultFolder paths are anchored to the vault itself. defaultCwd may
    // intentionally point at a repository outside the vault and must not affect
    // that derivation.
    this.manager.vaultRoot = resolveProjectVaultRoot(this.app.vault.adapter);
    // Absolute path to this plugin's installed dist/ dir, used to resolve the
    // peer-contributed skills (see ThreadManager.peerSkills).
    {
      const adapter = this.app.vault.adapter;
      if (adapter instanceof FileSystemAdapter) {
        this.manager.pluginResourceDir = require('path').join(adapter.getBasePath(), this.manifest.dir!);
      }
    }
    // Resolve secret env vars from the OS keychain at session start. Values are
    // never stored in settings — only the key names live in data.json.
    this.manager.secretEnvResolver = (projectId?: string) => {
      const result: Record<string, string> = {};
      for (const varName of this.settings.secretEnvKeys ?? []) {
        if (!isSecretVisibleToProject(this.settings.secretEnvScopes, varName, projectId)) continue;
        const val = this.app.secretStorage.getSecret(secretStorageKey(varName));
        if (val) result[varName] = val;
      }
      return result;
    };
    this.setUpGithubConnection();
    this.persistence = new VaultPersistence(this.app, this.settings.vaultFolder);
    this.inProcessSummarizer = new InProcessSummarizer();
    this.inProcessSummarizer.spawnGuard = () => this.assertClaudeMayRunOnThisComputer();

    // Wake lock — keep computer awake while sessions are processing
    this.wakeLock = new WakeLockService({ enabled: this.settings.wakeLockEnabled });
    const statusBarItem = this.addStatusBarItem();
    statusBarItem.style.display = 'none';
    statusBarItem.setText('☕');
    statusBarItem.title = 'Agent Threads: keeping computer awake during active sessions';
    this.wakeLock.onChange((isActive) => {
      statusBarItem.style.display = isActive ? 'inline-block' : 'none';
    });
    const unsubWakeLock = this.manager.subscribe((_threadId, event) => {
      if (event.type === 'streaming_start') {
        this.wakeLock.acquire();
      } else if (event.type === 'done' || event.type === 'error') {
        this.wakeLock.release();
      }
    });
    this.register(unsubWakeLock);

    // Persist status changes to vault for all threads (including background ones
    // not covered by the per-view save on 'message').
    const unsubStatus = this.manager.subscribe((threadId, event) => {
      if (!this.settings.saveThreadsToVault) return;
      if (event.type !== 'done' && event.type !== 'error') return;
      const thread = this.manager.getThread(threadId);
      if (thread) {
        this.persistence?.saveThread(thread).catch(console.error);
      }
    });
    this.register(unsubStatus);
    this.register(this.manager.subscribe(() => {
      this.googleWorkspaceMcp?.retainThreads(new Set(this.manager.getThreads().filter(thread => thread.status !== 'archived').map(thread => thread.id)));
      this.oauthMcpRegistry?.retainThreads(new Set(this.manager.getThreads().filter(thread => thread.status !== 'archived').map(thread => thread.id)));
    }));
    this.register(this.manager.subscribe((threadId, event) => {
      if (event.type !== 'capabilities_discovered' || event.models.length === 0) return;
      const harness = this.manager.getThread(threadId)?.agentHarness ?? 'claude';
      this.recordDiscoveredModels(harness, event.models, 'merge');
    }));

    // AgentRun state is a crash-recovery record, so persist every lifecycle
    // projection while the parent turn is still active. Waiting for done/error
    // would lose in-flight agents if Obsidian or the host process exits.
    const unsubAgentRuns = subscribeAgentRunPersistence(this.manager, () => {
      this.saveSettings().catch(console.error);
    });
    this.register(unsubAgentRuns);

    // Persist cwd repairs to data.json. repairStaleCwds() (called below at load
    // time) already calls saveSettings() directly, but the session-start safety-net
    // in ThreadManager also emits cwd_changed — catch those here so the repaired
    // path survives the next plugin reload.
    const unsubCwdRepair = this.manager.subscribe((_threadId, event) => {
      if (event.type === 'cwd_changed') {
        this.saveSettings().catch(console.error);
      }
    });
    this.register(unsubCwdRepair);

    // Persist pending plan text and orchestrator decision updates so cards survive a reload/crash.
    const unsubPendingPlan = this.manager.subscribe((_threadId, event) => {
      if (
        event.type === 'pending_plan_changed' ||
        event.type === 'permission_mode_changed' ||
        event.type === 'pending_decisions_changed'
      ) {
        this.saveSettings().catch(console.error);
      }
    });
    this.register(unsubPendingPlan);

    // Background task monitoring: when a session ends with unresolved background
    // tasks, schedule an automatic poll to check completion.
    const unsubBgTasks = this.manager.subscribe((threadId, event) => {
      if (event.type === 'background_tasks_pending') {
        this.scheduleBgTaskPoll(threadId, event.tasks);
      } else if (event.type === 'task_notification') {
        // A background task resolved. If no tasks remain, cancel the poll timer.
        const remaining = this.manager.getPendingBackgroundTasks(threadId);
        if (remaining.length === 0) {
          this.cancelBgTaskPoll(threadId);
        }
        // Append a persisted notice message to the thread's transcript when the
        // notification arrives on an idle thread (the ThreadsView task-pill
        // handles it when the thread is actively streaming). Persisting it into
        // thread.messages means it survives reload and scroll-back, instead of a
        // transient global toast.
        if (!this.manager.isRunning(threadId)) {
          this.manager.addNoticeMessage(threadId, event.status, event.summary);
        }
        // Persist the updated (cleared) pending task list.
        this.saveSettings().catch(console.error);
      }
    });
    this.register(unsubBgTasks);

    // Bridge-aware repo edits: when a turn writes files that live inside a
    // Vault Bridge's source repo (rather than the synced vault copy), trigger
    // a bridge pull at end of turn so the vault copies refresh immediately.
    const pendingBridgeEdits = new Map<string, Set<string>>();
    const bridgeSyncsInFlight = new Set<string>();
    const unsubBridgeSync = this.manager.subscribe((threadId, event) => {
      if (event.type === 'tool_use') {
        if (event.record.name === 'Write' || event.record.name === 'Edit') {
          const filePath = event.record.summary.replace(/^[^:]+: /, '');
          if (filePath) {
            let set = pendingBridgeEdits.get(threadId);
            if (!set) {
              set = new Set();
              pendingBridgeEdits.set(threadId, set);
            }
            set.add(filePath);
          }
        }
        return;
      }
      if (event.type !== 'done' && event.type !== 'error') return;
      const files = pendingBridgeEdits.get(threadId);
      pendingBridgeEdits.delete(threadId);
      if (!files || files.size === 0) return;
      const api = getVaultBridgesAPI(this.app);
      if (!api) return;
      let bridges: BridgeInfo[];
      try {
        bridges = api.getBridges();
      } catch (err) {
        console.error('[Agent Threads] could not read vault bridges:', err);
        return;
      }
      for (const bridge of findBridgesForFiles(files, bridges)) {
        if (bridgeSyncsInFlight.has(bridge.id)) continue;
        bridgeSyncsInFlight.add(bridge.id);
        api
          .syncBridge(bridge.id)
          .then(() => new Notice(`Vault bridge pulled: ${bridge.name}`))
          .catch((err: unknown) => {
            console.error('[Agent Threads] bridge sync failed:', err);
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(`Vault bridge sync failed: ${bridge.name}: ${msg}`, 8000);
          })
          .finally(() => bridgeSyncsInFlight.delete(bridge.id));
      }
    });
    this.register(unsubBridgeSync);

    // Load persisted projects + threads
    this.manager.loadProjects(this.settings.projects ?? []);
    const savedThreads = this.settings.threads ?? [];
    this.manager.loadThreads(savedThreads);
    // A remote turn that was running when Geode last quit is still running (or finished) on the daemon:
    // re-attach so its transcript completes without anyone opening the thread.
    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        // Fresh policy: a thread whose daemon is now disallowed is not re-attached (it keeps its pending turn).
        const resumed = this.manager.resumeRemoteTurns({ policy: await this.managedPolicy.read() });
        if (resumed.length > 0) debugLog(`[ClaudeThreads] re-attached ${resumed.length} remote turn(s)`);
      })();
    });
    // Remote transcripts are persisted as soon as a turn produces something durable, not only when a
    // view happens to save, and each save tells the daemon how much of its replay buffer can go (ack).
    this.register(this.manager.subscribe((threadId, event) => {
      if (event.type !== 'message' && event.type !== 'done' && event.type !== 'error' && event.type !== 'interrupted' && event.type !== 'remote_pending_changed') return;
      if (!this.manager.getThread(threadId)?.remote) return;
      saveThenAck(this.manager, threadId, () => this.saveSettings()).catch(console.error);
    }));
    const repairedOrchestrators = repairStaleProjectOrchestrators(
      this.manager.getProjects(),
      id => this.manager.getThread(id)?.projectId,
      this.settings.scheduledItems ?? (this.settings.scheduledItems = []),
      this.settings.orchestratorThreadId,
    );
    if (repairedOrchestrators) this.manager.loadProjects(this.manager.getProjects());
    // Orchestrator heartbeats now belong to the Threads Orchestrator plugin. Drop any hourly
    // heartbeat items an older core created; nothing recreates them, so this is a one-time cleanup.
    const legacyHeartbeats = stripLegacyOrchestratorHeartbeats(this.settings.scheduledItems ?? []);
    if (legacyHeartbeats.removed > 0) this.settings.scheduledItems = legacyHeartbeats.items;

    // Initialize the built-in scheduler
    this.scheduler = new Scheduler({
      getItems: () => this.settings.scheduledItems ?? [],
      saveItem: async (item) => {
        if (!this.settings.scheduledItems) this.settings.scheduledItems = [];
        const idx = this.settings.scheduledItems.findIndex((i) => i.id === item.id);
        if (idx >= 0) this.settings.scheduledItems[idx] = item;
        else this.settings.scheduledItems.push(item);
        await this.saveSettings();
      },
      removeItem: async (id) => {
        this.settings.scheduledItems = (this.settings.scheduledItems ?? []).filter((i) => i.id !== id);
        await this.saveSettings();
      },
      saveItems: async (items) => {
        const previous = this.settings.scheduledItems;
        this.settings.scheduledItems = items;
        try {
          await this.saveSettings();
        } catch (error) {
          this.settings.scheduledItems = previous;
          throw error;
        }
      },
      createThread: (title, cwd, projectId, scheduledItemId) => this.createScheduledThread(title, cwd, projectId, scheduledItemId),
      sendMessage: (threadId, prompt) => this.manager.sendMessage(threadId, prompt),
      // Pre-check against this computer + default harness (the thread's own send re-checks the real target); refuse it (as a run error on the item)
      // when the administrator's policy forbids that, instead of creating a thread that can never run.
      assertCanLaunchNewThread: () => this.manager.assertLaunchAllowedNow({ kind: 'machine' }, this.settings.agentHarness ?? 'claude'),
      getDefaultCwd: () => this.getEffectiveCwd(),
      getProjectCwd: (projectId) => {
        const project = this.manager.getProject(projectId);
        return project ? this.manager.getProjectCwd(project) : undefined;
      },
      threadExists: (threadId) => !!this.manager.getThread(threadId),
      isThreadBusy: (threadId) => this.manager.isRunning(threadId),
      // Resolve the PATH-augmented base env and keychain values once per gate
      // evaluation. The bundle is passed only to the subprocess and diagnostic
      // redactor; Scheduler never stores it on a scheduled item.
      getGateBaseEnv: Platform.isMobile
        ? undefined
        : (projectId?: string) => makeGateEnvironment(execEnv(), this.manager.secretEnvResolver?.(projectId) ?? {}),
      // Deterministic gate runner (desktop only). Resolves — never rejects —
      // classifying the outcome so fire()'s fail-open logic can distinguish a
      // deliberate skip from exit 75, a timeout, or a spawn failure
      // (could-not-evaluate). Mirrors the StatusLineService exec wiring.
      runGate: Platform.isMobile
        ? undefined
        : (() => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const childProcess = require('child_process') as typeof import('child_process');
            return createGateRunner(childProcess.exec as GateExec);
          })(),
    });
    this.scheduler.start(this.settings.scheduledItems ?? []);
    if (repairedOrchestrators || legacyHeartbeats.removed > 0) await this.saveSettings();

    // Status-line service: polls statusLineCommand per thread cwd so every
    // thread's footer pills + derived prUrl stay fresh (desktop only).
    {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const childProcess = require('child_process') as typeof import('child_process');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const osMod = require('os') as typeof import('os');
      this.statusLine = new StatusLineService(
        this.manager,
        () => ({
          statusLineCommand: this.settings.statusLineCommand,
          statusLineIntervalMs: this.settings.statusLineIntervalMs,
          provider: this.settings.provider,
        }),
        {
          exec: childProcess.exec,
          now: () => Date.now(),
          homedir: () => osMod.homedir(),
          isMobile: Platform.isMobile,
          getDefaultCwd: () => this.getEffectiveCwd(),
          // Idle-pause interval polls when no relevant view is open and nothing runs;
          // event-triggered polls (done/cwd_changed/focus) still fire.
          shouldPoll: () => {
            const ws = this.app.workspace;
            const anyViewOpen =
              ws.getLeavesOfType(VIEW_TYPE).length > 0 ||
              ws.getLeavesOfType(AGENT_VIEW_TYPE).length > 0 ||
              ws.getLeavesOfType(KANBAN_VIEW_TYPE).length > 0;
            const anyRunning = this.manager.getThreads().some((t) => this.manager.isRunning(t.id));
            return anyViewOpen || anyRunning;
          },
        },
      );
      this.statusLine.start();
    }

    // Git diff service: computes native git plumbing (branch/base/diff-stat) per
    // thread cwd so the git diff bar + Create PR button stay fresh (desktop only).
    // No arbitrary user command here — fixed `git` subcommands via execFile.
    {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const childProcess = require('child_process') as typeof import('child_process');
      this.gitDiff = new GitDiffService(
        this.manager,
        {
          execFile: childProcess.execFile,
          now: () => Date.now(),
          isMobile: Platform.isMobile,
          getDefaultCwd: () => this.getEffectiveCwd(),
          // Idle-pause interval polls when no relevant view is open and nothing runs;
          // event-triggered polls (done/cwd_changed/focus) still fire.
          shouldPoll: () => {
            const ws = this.app.workspace;
            const anyViewOpen =
              ws.getLeavesOfType(VIEW_TYPE).length > 0 ||
              ws.getLeavesOfType(AGENT_VIEW_TYPE).length > 0 ||
              ws.getLeavesOfType(KANBAN_VIEW_TYPE).length > 0;
            const anyRunning = this.manager.getThreads().some((t) => this.manager.isRunning(t.id));
            return anyViewOpen || anyRunning;
          },
        },
      );
      this.gitDiff.start();
    }

    // Telemetry perf sampler (desktop only, self-gated on Platform.isMobile and the
    // telemetry-enabled setting). Samples renderer CPU/mem only while a plugin view
    // is open, mirroring the status-line/git-diff shouldPoll predicate.
    telemetry.init({
      isViewOpen: () => {
        const ws = this.app.workspace;
        return (
          ws.getLeavesOfType(VIEW_TYPE).length > 0 ||
          ws.getLeavesOfType(AGENT_VIEW_TYPE).length > 0 ||
          ws.getLeavesOfType(KANBAN_VIEW_TYPE).length > 0
        );
      },
    });

    // Document watch service: alerts the owning thread whenever a watched vault
    // document's content changes. Works on both desktop and mobile — vault.on()
    // events don't require child_process, unlike the desktop-only services above.
    {
      const { DocumentWatchService } = require('./DocumentWatchService') as typeof import('./DocumentWatchService');
      this.documentWatch = new DocumentWatchService({
        app: this.app,
        getWatches: () => this.settings.watchedDocuments ?? [],
        saveWatches: async (next) => {
          this.settings.watchedDocuments = next;
          await this.saveSettings();
        },
        sendMessage: (id, text) => this.manager.sendMessage(id, text),
        getThread: (id) => this.manager.getThread(id),
        onError: (err) => console.error('[ClaudeThreads] Document watch alert failed:', err),
      });
      this.documentWatch.start();
      this.register(() => this.documentWatch?.stop());
    }

    // Agent browser pool: owns every in-app browser guest and, more importantly,
    // reclaims them. Each guest is a sandboxed renderer process, so the failure
    // mode of getting this wrong is not a stale record but an app that slowly
    // runs the machine out of file descriptors — which is exactly what the
    // external browser CLI this replaces used to do.
    //
    // Desktop-only by construction: the pool refuses to create anything unless
    // the host exposes FD diagnostics, which only Geode desktop does.
    if (this.settings.enableAgentBrowser) {
      const { AgentBrowserPool } = require('./agentBrowser/AgentBrowserPool') as typeof import('./agentBrowser/AgentBrowserPool');
      this.agentBrowser = new AgentBrowserPool({
        doc: document,
        hostWindow: window,
        getMaxGuests: () => this.settings.agentBrowserMaxGuests ?? 2,
        getUrlPolicy: () => ({ allowPrivateNetwork: this.settings.agentBrowserAllowPrivateNetwork ?? false }),
        notify: (message) => { new Notice(message); },
        log: (message, meta) => { debugLog(message, meta); },
      });
      this.agentBrowser.start();

      // Login-handoff controller: owns the Geode popup bridge subscription, the
      // per-thread request/active/returned state, frame capture and input
      // forwarding, so the preview pane and the chat card show one shared truth.
      // A no-op on hosts without window.geode's popup bridge.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { LoginHandoffController } = require('./agentBrowser/LoginHandoffController') as typeof import('./agentBrowser/LoginHandoffController');
      this.loginHandoff = new LoginHandoffController({
        getPool: () => this.agentBrowser,
        notify: (message) => { new Notice(message); },
      });
      this.loginHandoff.start();
      // Signing in needs real room: the moment a handoff turns active, put the
      // browser in the main area (not the cramped sidebar) so it can be driven.
      const handoffActiveThreads = new Set<string>();
      const unsubscribeHandoff = this.loginHandoff.subscribe((threadId) => {
        const isActive = this.loginHandoff?.getSnapshot(threadId)?.phase === 'active';
        if (isActive && !handoffActiveThreads.has(threadId)) {
          handoffActiveThreads.add(threadId);
          void this.activateAgentBrowserView().then(() => {
            // Opening/revealing the tab moves focus into the pane; hand it to the login page.
            window.setTimeout(() => this.loginHandoff?.focusActiveGuest(threadId), 250);
          });
        } else if (!isActive) {
          handoffActiveThreads.delete(threadId);
        }
      });
      this.register(unsubscribeHandoff);
      this.register(() => { this.loginHandoff?.stop(); this.loginHandoff = null; });

      // Teardown goes through register() rather than onunload(): register
      // callbacks run synchronously inside Component.unload(), whereas
      // onunload() is not awaited and already sits behind an up-to-10s
      // gracefulShutdown wait. A guest must not survive that long past unload.
      this.register(() => this.agentBrowser?.destroy());
      // Pages saved by browser_save_page are scratch files in the OS temp dir.
      this.register(() => this.saveSinkModule().removeAllSavedPagesSync());

      // A deleted thread's guest goes with it. emit() dispatches to listeners
      // synchronously, so this reclaims inside deleteThread's own call stack.
      this.register(this.manager.subscribe((threadId, event) => {
        if (event.type === 'thread_deleted') {
          this.agentBrowser?.destroyForThread(threadId, 'thread-delete');
          void this.saveSinkModule().createFsSaveSink().removeDir(threadId).catch(() => undefined);
        }
      }));

      // Last-ditch: a page teardown that skips plugin unload entirely.
      this.registerDomEvent(window, 'pagehide', () => {
        this.agentBrowser?.destroyAll('unload');
      });

      // Preview pane. Registered with the pool rather than unconditionally, so
      // the view type simply does not exist when the feature is off.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { AgentBrowserPreviewView } = require('./agentBrowser/AgentBrowserPreviewView') as typeof import('./agentBrowser/AgentBrowserPreviewView');
      this.registerView(
        AGENT_BROWSER_VIEW_TYPE,
        (leaf) => new AgentBrowserPreviewView(leaf, () => this.agentBrowser, () => this.loginHandoff),
      );
      this.addCommand({
        id: 'open-agent-browser-preview',
        name: 'Open Agent Browser',
        callback: () => { void this.activateAgentBrowserView(); },
      });
    }

    // Repair any threads whose cwd points to a deleted worktree — removed by
    // exit_worktree, the worktree-cleanup skill, the Agent tool's auto-cleanup, or
    // (for legacy os.tmpdir()/claude-worktrees/ paths) wiped by an OS reboot.
    // When that happens outside the plugin, the persisted cwd becomes a dangling path
    // that causes a misleading "binary not found" ENOENT on the next message send.
    {
      const repairedCount = this.manager.repairStaleCwds();
      if (repairedCount > 0) {
        console.log(`[ClaudeThreads] Repaired ${repairedCount} thread(s) with stale working director${repairedCount === 1 ? 'y' : 'ies'}`);
        await this.saveSettings();
      }
    }

    // One-time backfill for threads orphaned before Thread.originRepoPath existed:
    // their worktree cwd was already unrecoverable, so repairStaleCwds() above can't
    // restore a project name either. Recover a display-only label from the thread's
    // PR URL instead (see backfillLegacyProjectNames() doc comment).
    {
      const backfilledCount = this.manager.backfillLegacyProjectNames();
      if (backfilledCount > 0) {
        console.log(`[ClaudeThreads] Backfilled project name for ${backfilledCount} legacy thread(s)`);
        await this.saveSettings();
      }
    }

    // Archive orphaned vault notes FIRST — before crash recovery runs.
    //
    // Notes with status:waiting that are not in data.json would be incorrectly
    // treated as "crashed" threads and resurrected if crash recovery ran first.
    // Common cause: closeThread's async vault save didn't finish before a quick
    // Obsidian restart, leaving the note with status:waiting even though the thread
    // was deliberately closed.
    //
    // By running the orphan scan synchronously first we ensure every stale
    // status:waiting note is flipped to archived before crash recovery even looks.
    // The scan uses the metadata cache for a fast pre-check (zero extra disk reads
    // for already-archived notes or notes belonging to known active threads).
    //
    // Skip once the scan has completed — the flag is reset any time crash recovery
    // loads threads so we always re-scan after a genuine data.json loss.
    if (this.settings.saveThreadsToVault && !this.settings.orphanArchiveScanComplete) {
      const activeIds = new Set(this.manager.getThreads().map((t) => t.id));
      try {
        const n = await this.persistence.archiveOrphanedNotes(activeIds);
        if (n > 0) console.log(`[ClaudeThreads] Archived ${n} orphaned thread note(s)`);
      } catch (err) {
        console.error('[ClaudeThreads] Failed to archive orphaned notes:', err);
      }
      this.settings.orphanArchiveScanComplete = true;
      await this.saveSettings();
    }

    // Crash recovery: data.json is canonical during normal startup. If it was
    // cleared, recover missing threads only from versioned JSON sidecars stored
    // beside vault notes. The Markdown body is presentation-only and is never
    // parsed back into live thread state.
    //
    // Important guards:
    //   - Skip threads whose vault note is already marked `archived` — those were
    //     deliberately closed by the user and must not be resurrected on reload.
    //     The orphan scan above ensures stale status:waiting notes are archived
    //     before we reach this point.
    //   - Reset `active` status to `waiting` — the SDK session is gone after any
    //     reload so there's nothing to resume; showing them as running would be wrong.
    //
    // Legacy notes without a supported sidecar remain readable archives but are
    // not guessed back into live state; canonical data.json remains available
    // when present, and raw JSONL remains an audit log rather than a prose parser.
    if (this.settings.saveThreadsToVault) {
      const knownIds = new Set(this.manager.getThreads().map((t) => t.id));
      const vaultFolder = this.settings.vaultFolder;
      const hasUnknownThreads = this.app.vault.getMarkdownFiles()
        .filter((f) => f.path.startsWith(vaultFolder + '/'))
        .some((f) => {
          const tid = this.app.metadataCache.getFileCache(f)?.frontmatter?.['thread_id'];
          return tid && !knownIds.has(String(tid));
        });

      if (hasUnknownThreads) {
        scheduleVaultThreadRecovery({
          knownIds,
          loadAllThreads: () => this.persistence.loadAllThreads(),
          // Emit one batch event after every recovered thread is in memory so
          // already-open views refresh once, rather than once per thread.
          loadRecoveredThreads: (threads) => this.manager.loadThreads(threads, true),
          markOrphanArchiveScanIncomplete: () => {
            this.settings.orphanArchiveScanComplete = false;
          },
          // Persist recovered state durably, but never hold up plugin startup.
          saveSettings: () => this.saveSettings(),
          logRecovered: (count) => console.log(`[ClaudeThreads] Recovered ${count} thread(s) from vault notes`),
          logError: (err) => console.error('[ClaudeThreads] Failed to recover threads from vault:', err),
        });
      }
    }

    // One-time image-externalization backfill (ADR-0003, PR 1). Walk every loaded
    // thread's inline image bytes, write each to a vault attachment file, and set
    // its `path`. Desktop-only, idempotent, crash-safe: the file is written before
    // `path` is set, so a crash just retries next launch. The saveSettings() below
    // is the write that actually shrinks data.json, because serializeThreadForSave
    // now drops base64 for any path-backed image. Never deletes base64
    // destructively. It only leaves data.json via the serialize strip.
    if (!this.settings.imageExternalizationComplete) {
      const adapter = this.app.vault.adapter;
      if (adapter instanceof FileSystemAdapter) {
        try {
          const n = await this.manager.backfillExternalizeImages();
          if (n > 0) console.log(`[ClaudeThreads] Externalized ${n} inline image(s) out of data.json`);
        } catch (err) {
          console.error('[ClaudeThreads] Image externalization backfill failed:', err);
        }
        this.settings.imageExternalizationComplete = true;
        await this.saveSettings();
      }
    }

    // Auto-archive idle `waiting` threads so finished threads stop accumulating
    // in data.json (archival was manual-only before). Run once at startup and on
    // a low-frequency interval so long-running desktop sessions still sweep. This
    // is placed AFTER the image-externalization backfill on purpose: the backfill
    // sets each image's `path`, and the archived note only embeds path-backed
    // images, so running it first means a first-launch sweep still produces notes
    // with working image embeds. The sweep self-guards when disabled.
    await this.sweepIdleThreads();
    const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
    this.registerInterval(
      window.setInterval(() => {
        void this.sweepIdleThreads();
      }, SWEEP_INTERVAL_MS),
    );

    // Resume background task monitoring for any threads that still had pending
    // tasks when the plugin was last unloaded (e.g. Obsidian restart mid-task).
    for (const thread of this.manager.getThreads()) {
      const pending = this.manager.getPendingBackgroundTasks(thread.id);
      if (pending.length > 0) {
        debugLog(`[ClaudeThreads] Resuming bg task monitoring for thread ${thread.id} (${pending.length} task(s) pending)`);
        this.scheduleBgTaskPoll(thread.id, pending);
      }
    }

    // Register the views
    this.registerView(VIEW_TYPE, (leaf) => new ThreadsView(leaf, this));
    this.registerView(AGENT_VIEW_TYPE, (leaf) => new AgentDashboard(leaf, this));
    this.registerView(KANBAN_VIEW_TYPE, (leaf) => new KanbanView(leaf, this));
    this.registerView(SKILLS_VIEW_TYPE, (leaf) => new SkillsManagerView(leaf, this));

    // Pause infinite spinner/pulse CSS animations while the window is hidden
    // (minimized, occluded, or backgrounded) — see the .ct-app-hidden rule in
    // styles.css. Prevents WindowServer from compositing frames nobody sees.
    const handleVisibilityChange = () => {
      document.body.classList.toggle('ct-app-hidden', document.hidden);
    };
    this.registerDomEvent(document, 'visibilitychange', handleVisibilityChange);
    handleVisibilityChange(); // set initial state on load

    // Ribbon icons
    this.addRibbonIcon('message-square', 'Agent Threads', () => {
      this.activateView();
    });
    this.addRibbonIcon('list', 'Agents List', () => {
      this.activateAgentView();
    });
    this.addRibbonIcon('kanban', 'Agent Board', () => {
      this.activateKanbanView();
    });
    this.addRibbonIcon('puzzle', 'Skills Manager', () => {
      this.activateSkillsView();
    });

    // Commands
    this.addCommand({
      id: 'open-claude-threads',
      name: 'Open Agent Threads',
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: 'new-private-chat',
      name: 'New private chat (not saved)',
      callback: () => {
        const thread = this.manager.createThread('Private chat', this.getEffectiveCwd(), undefined, undefined, { private: true });
        thread.titleUserSet = true;
        void this.openThreadInChatView(thread.id);
      },
    });

    this.addCommand({
      id: 'open-agent-dashboard',
      name: 'Open Agents List',
      callback: () => this.activateAgentView(),
    });

    this.addCommand({
      id: 'open-kanban-board',
      name: 'Open Agent Board',
      callback: () => this.activateKanbanView(),
    });

    this.addCommand({
      id: CHIEF_OF_STAFF_COMMAND_ID,
      name: CHIEF_OF_STAFF_COMMAND_NAME,
      callback: () => { void this.runChiefOfStaffCommand(); },
    });

    if (Platform.isDesktopApp && this.localDaemon) {
      this.addCommand({
        id: LOCAL_DAEMON_SETUP_COMMAND_ID,
        name: LOCAL_DAEMON_SETUP_COMMAND_NAME,
        callback: () => { this.openLocalDaemonSetup(); },
      });
    }

    this.addCommand({
      id: 'open-skills-manager',
      name: 'Open Skills Manager',
      callback: () => this.activateSkillsView(),
    });

    this.addCommand({
      id: 'new-claude-thread',
      name: 'New Claude Thread',
      callback: () => this.openNewConversation(),
    });

    this.addCommand({
      id: 'next-claude-thread',
      name: 'Next Claude Thread',
      callback: () => this.getView()?.navigateTab(1),
    });

    this.addCommand({
      id: 'prev-claude-thread',
      name: 'Previous Claude Thread',
      callback: () => this.getView()?.navigateTab(-1),
    });

    for (let i = 1; i <= 9; i++) {
      const n = i;
      this.addCommand({
        id: `claude-thread-${n}`,
        name: `Switch to Claude Thread ${n}`,
        callback: () => this.getView()?.switchToTabIndex(n - 1),
      });
    }

    this.addCommand({
      id: 'jump-to-latest-unreviewed',
      name: 'Jump to latest unreviewed completed agent',
      callback: () => {
        const dashboard = this.getAgentDashboard();
        if (dashboard) {
          dashboard.jumpToLatestUnreviewed();
        } else {
          // Dashboard not open — open it then jump
          this.activateAgentView().then(() => {
            this.getAgentDashboard()?.jumpToLatestUnreviewed();
          });
        }
      },
    });

    this.addCommand({
      id: 'fork-claude-thread',
      name: 'Fork current Claude thread',
      callback: async () => {
        await this.activateView();
        const view = this.getView();
        const threadId = view?.getActiveThreadId();
        if (view && threadId) view.forkThread(threadId);
      },
    });

    this.addCommand({
      id: 'interrupt-active-thread',
      name: 'Interrupt active thread',
      callback: async () => {
        const threadId = this.getView()?.getActiveThreadId();
        if (threadId) {
          await this.manager.interrupt(threadId);
        }
      },
    });

    this.addCommand({
      id: 'summarize-active-thread',
      name: 'Summarize active thread',
      callback: async () => {
        await this.activateView();
        const view = this.getView();
        const threadId = view?.getActiveThreadId();
        if (view && threadId && this.settings.summarizationEnabled) {
          await view.summarizeThread(threadId);
        } else if (!this.settings.summarizationEnabled) {
          new Notice('Thread summarization is disabled. Enable it in Settings > Agent Threads > Summarization.');
        }
      },
    });

    this.addCommand({
      id: 'refresh-thread-summary',
      name: 'Refresh thread summary (explore whole thread)',
      callback: async () => {
        if (!this.settings.summarizationEnabled) {
          new Notice('Thread summarization is disabled. Enable it in Settings > Agent Threads > Summarization.');
          return;
        }
        await this.activateView();
        const view = this.getView();
        const threadId = view?.getActiveThreadId();
        if (view && threadId) await view.refreshThreadSummary(threadId);
      },
    });

    // ── "Chat about this document" ──────────────────────────────────────────
    // Three entry points, one handler: file-explorer right-click, in-editor
    // right-click, and a command-palette entry gated on an active markdown file.
    this.addCommand({
      id: 'chat-about-active-document',
      name: DOCUMENT_CHAT_LABEL,
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!isChattableDocument(file)) return false;
        if (!checking) void this.startDocumentChat(file as TFile);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || !isChattableDocument(file)) return;
        this.addDocumentChatMenuItem(menu, file);
      }),
    );

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, info) => {
        const file = info.file;
        if (!file || !isChattableDocument(file)) return;
        this.addDocumentChatMenuItem(menu, file);
      }),
    );

    // ── "Watch with active thread" ──────────────────────────────────────────
    // Same three-entry-point pattern as "Chat about this document", funneled
    // through one shared handler (toggleDocumentWatch). Unlike document chat,
    // watching needs an already-open thread to own the alert — there is
    // nothing to create the watch's target from, so a missing active thread
    // is a Notice rather than a new-thread dispatch.
    this.addCommand({
      id: 'watch-active-document',
      name: 'Watch or stop watching this document with the active thread',
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!isWatchableDocument(file)) return false;
        if (!checking) void this.toggleDocumentWatch(file as TFile);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || !isWatchableDocument(file)) return;
        this.addDocumentWatchMenuItem(menu, file);
      }),
    );

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, info) => {
        const file = info.file;
        if (!file || !isWatchableDocument(file)) return;
        this.addDocumentWatchMenuItem(menu, file);
      }),
    );

    // ── Compass "Send to Agent" receiver ───────────────────────────────────
    // Desktop-only by construction: the Web Viewer bridge exists only in
    // desktop Geode, so this lives in onloadDesktop() rather than the shared
    // onload(). Obsidian's Workspace typings don't know `web-viewer:event`
    // (it's Geode-specific), hence the cast — kept to the `on()` call itself so
    // the handler body stays typed. Subscribing to an event the host never
    // fires is harmless, which is exactly what happens under plain Obsidian.
    this.registerEvent(
      (this.app.workspace.on as unknown as (
        name: string,
        callback: (ev: unknown) => void,
      ) => EventRef)(WEB_VIEWER_EVENT_NAME, (ev: unknown) => {
        void handleWebViewerEvent(ev, this.compassHandoffHost(), this.compassHandoffDebouncer);
      }),
    );

    // ── Geode Web Viewer Element Feedback ("Pick element" → Thread) ─────────
    // Capability-gated at runtime so plain Obsidian and older Geode builds silently no-op.
    if (
      typeof (this as unknown as { registerWebViewerFeedbackHandler?: unknown })
        .registerWebViewerFeedbackHandler === 'function'
    ) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { registerWebViewerFeedback } = require('./webViewerFeedback/registerWebViewerFeedback') as typeof import('./webViewerFeedback/registerWebViewerFeedback');
      const disposable: WebViewerFeedbackDisposable | null = registerWebViewerFeedback(
        this as unknown as Parameters<typeof registerWebViewerFeedback>[0],
      );
      if (disposable) {
        const cleanup = () => {
          disposable.dispose();
          this.webViewerFeedbackCleanup = null;
        };
        this.webViewerFeedbackCleanup = cleanup;
        this.register(cleanup);
      }
    }

    // Cmd/Ctrl+J: focus the Agent Board's Ask field. Declared in orchestratorDockCommand.ts; a normal command, so it is
    // listed (and rebindable) under Settings > Hotkeys. Falls through (explicit false) when no Board is the active view.
    this.addCommand(orchestratorDockCommand(() => {
      const view = this.app.workspace.getActiveViewOfType(ItemView);
      return view?.getViewType() === KANBAN_VIEW_TYPE ? (view as unknown as KanbanView) : null;
    }));

    this.addCommand({
      id: 'open-thread-orchestrator',
      name: 'Open Portfolio Orchestrator',
      callback: async () => {
        await this.ensureOrchestratorThread();
      },
    });

    this.addCommand({
      id: 'reset-orchestrator-session',
      name: 'Reset orchestrator session (fresh context)',
      callback: async () => {
        if (!this.manager) {
          new Notice('No active orchestrator thread found to reset.');
          return;
        }
        const activeId = this.getView()?.getActiveThreadId?.();
        const projects = this.manager.getProjects();
        const isOrch = (id: string | null | undefined): id is string =>
          !!id
          && !!this.manager.getThread(id)
          && (id === this.settings.orchestratorThreadId || projects.some(p => p.orchestratorThreadId === id));
        const activeThread = activeId ? this.manager.getThread(activeId) : undefined;
        const activeProjectOrchId = activeThread?.projectId
          ? this.manager.getProject(activeThread.projectId)?.orchestratorThreadId
          : undefined;
        const targetId = isOrch(activeId)
          ? activeId
          : isOrch(activeProjectOrchId)
            ? activeProjectOrchId
            : isOrch(this.settings.orchestratorThreadId)
              ? this.settings.orchestratorThreadId
              : undefined;
        const target = targetId ? this.manager.getThread(targetId) : undefined;
        if (!targetId || !target) {
          new Notice('No active orchestrator thread found to reset.');
          return;
        }
        if (this.manager.isRunning(targetId)) {
          new Notice(`"${target.title}" is currently running — interrupt it before resetting its session.`);
          return;
        }
        if (!this.manager.resetThreadSession(targetId)) {
          new Notice('No active orchestrator thread found to reset.');
          return;
        }
        await this.saveSettings();
        new Notice(`Reset "${target.title}" — next turn starts with a fresh context window.`);
      },
    });

    this.addCommand({
      id: 'reload-plugin-safely',
      name: 'Reload plugin (safe)',
      callback: async () => {
        if (!this.manager) {
          await this.safeReloadPlugin();
          return;
        }
        // Running remote turns are not affected by a reload (they detach), so they never block it.
        const running = this.manager.getRunningThreads().filter((t) => !t.remote);
        if (running.length === 0) {
          await this.safeReloadPlugin();
          return;
        }
        new ActiveThreadsReloadModal(this.app, running, async (action) => {
          if (action === 'cancel') return;
          if (action === 'graceful') {
            new Notice(
              `Interrupting ${running.length} thread${running.length === 1 ? '' : 's'}… waiting up to 30 s.`,
              32_000,
            );
            await this.manager!.gracefulShutdown(30_000);
          }
          await this.safeReloadPlugin();
        }).open();
      },
    });

    // Initialize relay client if remote access is enabled
    this.initDesktopRelayClient();

    // Publish only after every execution dependency (persistence, scheduler,
    // views, and relay hooks) is ready. Workspace events are synchronous, so a
    // peer may call the API from its api-ready handler immediately.
    this.initializePublicApi();

    this.registerLocalDaemonOnboardingStep();

    // First-run onboarding for brand-new installs: open the panels, then start a
    // Chief of Staff thread (or show the static guide when that is turned off or
    // fails). Migration guard: a user who already has threads is upgrading from
    // a prior version — mark hasSeenWelcome silently rather than hijacking their layout.
    const firstRun = decideFirstRun({
      hasSeenWelcome: this.settings.hasSeenWelcome,
      threadCount: this.settings.threads.length,
      offerChiefOfStaff: this.settings.offerChiefOfStaffOnFirstRun ?? true,
      isFreshInstall: this.isFreshInstall,
    });
    if (firstRun === 'chief-of-staff' || firstRun === 'static-guide') {
      this.app.workspace.onLayoutReady(() => {
        this.firstRunSetup(firstRun === 'chief-of-staff').catch(console.error);
      });
    } else if (firstRun === 'mark-seen') {
      this.settings.hasSeenWelcome = true;
      this.saveSettings().catch(console.error);
    }
  }

  /**
   * Managed policy for work that runs the `claude` binary here without being a thread (summaries, constrained peer
   * runs): treated as the `machine` target with the Claude harness, read fresh. Version probes and the sign-in CLI are
   * deliberately not gated (docs/managed-policy.md, "Not enforced").
   */
  private async assertClaudeMayRunOnThisComputer(): Promise<void> {
    assertLaunchAllowed(await this.managedPolicy.read(), { kind: 'machine' }, 'claude');
  }

  /** Thread for one run of a scheduled item (the Scheduler's createThread). */
  createScheduledThread(title: string, cwd: string, projectId?: string, scheduledItemId?: string): Thread {
    const item = scheduledItemId ? (this.settings.scheduledItems ?? []).find((i) => i.id === scheduledItemId) : undefined;
    // Per-item override wins; otherwise follow the global Run-on priority list like an interactive new thread.
    let remote: RunOnRemote | undefined;
    if (item?.runOn === RUN_ON_LOCAL_TARGET) {
      remote = undefined;
    } else if (item?.runOn) {
      const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === item.runOn);
      if (!daemon) throw new Error(`Unknown run-on target "${item.runOn}" for scheduled item "${item.name}".`);
      remote = this.remoteForDaemon(daemon, projectId);
      if (!remote) throw new Error(`No usable working directory on ${daemon.name} for scheduled item "${item.name}".`);
    } else if (this.settings.runOnPriority !== undefined) {
      remote = this.resolveDefaultRunOnRemote(projectId, item?.agentHarness);
    }
    const thread = remote
      ? this.manager.createRemoteThread(
        title,
        { daemonId: remote.daemonId, remoteCwd: remote.cwd, clientId: this.settings.remoteClientId ?? 'unknown', agentHarness: item?.agentHarness ?? this.settings.agentHarness ?? 'claude' },
        projectId,
      )
      : this.manager.createThread(title, cwd, projectId, item?.agentHarness);
    if (item?.model) this.manager.setThreadModel(thread.id, item.model);
    // Scheduled sessions should not block on permission prompts. When the
    // global permissionMode is 'default' (ask every time), override to
    // 'dontAsk' so unattended runs complete without hanging.
    if (!thread.permissionMode && resolveDefaultPermissionMode(this.settings, thread.agentHarness) === 'default') {
      thread.permissionMode = 'dontAsk';
    }
    // Record the scheduled item that created this thread, for the
    // "Scheduled: <name>" footer pill. Captured once at creation time —
    // not kept in sync with later renames of the scheduled item.
    if (scheduledItemId) {
      thread.scheduledItemId = scheduledItemId;
      thread.scheduledItemName = item?.name;
      // Denylist inherited from the thread that created the item
      // (restriction-only; see toolRestrictions.ts).
      if (item?.disallowedTools?.length) {
        thread.disallowedTools = mergeDisallowedTools(thread.disallowedTools, item.disallowedTools);
      }
    }
    return thread;
  }

  /**
   * A scheduled item created by an agent's CronCreate call. The creating
   * thread's denylist is copied onto the item, keyed by that thread's id and
   * never by the item's name, so threads the item spawns inherit it.
   */
  createCronItemFromThread(creatorThreadId: string, params: CronCreateParams): Promise<ScheduledItem> {
    return this.scheduler.createItem(withCreatorToolRestrictions(params, this.manager.getThread(creatorThreadId)));
  }

  /** A thread an agent creates via threads_create; it inherits the creator's denylist. */
  createThreadFromAgent(creatorThreadId: string, title: string, cwd?: string, projectId?: string, runOn?: string): Thread {
    const creator = this.manager.getThread(creatorThreadId);
    // Same host as the spawning thread unless the agent asked for another (':local' or a daemon id).
    const daemonId = runOn === undefined ? creator?.remote?.daemonId : runOn === RUN_ON_LOCAL_TARGET ? undefined : runOn;
    const harness = creator?.agentHarness ?? this.settings.agentHarness ?? 'claude';
    // Synchronous, so the last policy snapshot (the creator's own send just read it); the fresh check is at send.
    assertLaunchAllowed(this.managedPolicy?.peek(), this.manager.policyTargetFor(daemonId), harness);
    let thread: Thread;
    if (daemonId) {
      const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
      if (!daemon) throw new Error(`Unknown run-on target "${daemonId}". Use ':local' or a configured daemon id.`);
      let remoteCwd = cwd;
      if (!remoteCwd) {
        const project = projectId ? this.manager.getProject(projectId) : undefined;
        const localCwd = project ? this.manager.getProjectCwd(project) : this.getEffectiveCwd();
        remoteCwd = suggestRemoteCwd(daemon, localCwd, this.manager.vaultRoot).cwd || daemon.defaultCwdRoot || '';
      }
      const normalized = normalizeRemoteCwd(remoteCwd);
      if (!normalized.ok) throw new Error(`No usable working directory on ${daemon.name}; pass cwd.`);
      thread = this.manager.createRemoteThread(
        title,
        { daemonId, remoteCwd: normalized.cwd, clientId: this.settings.remoteClientId ?? 'unknown', agentHarness: harness },
        projectId,
      );
    } else {
      thread = this.manager.createThread(title, cwd ?? (runOn === RUN_ON_LOCAL_TARGET ? this.getEffectiveCwd() : undefined), projectId);
    }
    if (creator?.disallowedTools?.length) {
      thread.disallowedTools = mergeDisallowedTools(thread.disallowedTools, creator.disallowedTools);
    }
    return thread;
  }

  /**
   * Absolute directory managed GitHub skill-source clones live in
   * (`<vault>/<plugin-dir>/skill-sources`), or null when the vault is not on a
   * real filesystem. Never falls back to the home directory.
   */
  getSkillSourceCloneBase(): string | null {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter) || !this.manifest?.dir) return null;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pathNode = require('path') as typeof import('path');
    return pathNode.join(adapter.getBasePath(), this.manifest.dir, 'skill-sources');
  }

  /** Re-derives managed clone paths from the current vault location (in memory; never persisted). */
  private resolveSkillSourceClonePaths(): void {
    const cloneBase = this.getSkillSourceCloneBase();
    if (!cloneBase) return;
    resolveManagedClonePaths(this.settings.skillSources, cloneBase);
  }

  /** Settings as written to data.json: managed skill-source clone paths are machine-specific and omitted. */
  private settingsForPersistence(): typeof this.settings {
    if (!this.settings.skillSources?.length) return this.settings;
    return { ...this.settings, skillSources: skillSourcesForPersistence(this.settings.skillSources) ?? [] };
  }

  /** Clones `repoUrl` as a managed GitHub skill source and persists it. Throws on failure. */
  async addManagedGithubSkillSource(repoUrl: string, ref?: string): Promise<SkillSource> {
    const cloneBase = this.getSkillSourceCloneBase();
    if (!cloneBase) throw new Error('This vault is not on a local filesystem, so skill sources cannot be cloned.');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { addGithubSkillSource } = require('./skillManager') as typeof import('./skillManager');
    const source = await addGithubSkillSource({ repoUrl, cloneBase, ref });
    this.settings.skillSources = [...(this.settings.skillSources ?? []), source];
    await this.saveSettings();
    return source;
  }

  /**
   * Why `harness` cannot start on this computer, or undefined. Only Antigravity is gated: it is the one harness whose
   * CLI most users do not have, and the other pickers have always offered theirs unconditionally.
   */
  localHarnessUnavailableReason(harness: AgentHarness): string | undefined {
    if (harness !== 'antigravity') return undefined;
    return this.isHarnessResolvable(harness) ? undefined : 'agy not found (set its path in Settings)';
  }

  /** Whether `harness`'s configured binary can be found, so a first turn can start. */
  private isHarnessResolvable(harness: AgentHarness): boolean {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pathNode = require('path') as typeof import('path');
    // A Record, not a ternary chain: a new harness is a compile error here instead of silently probing Claude's binary.
    const binaries: Record<AgentHarness, string | undefined> = {
      claude: this.settings.claudeBinaryPath,
      codex: this.settings.codexBinaryPath,
      opencode: this.settings.opencodeBinaryPath,
      antigravity: this.settings.antigravityBinaryPath,
    };
    return isBinaryResolvable(binaries[harness] ?? '', {
      exists: p => { try { return fs.existsSync(p); } catch { return false; } },
      pathEnv: process.env.PATH,
      pathSeparator: pathNode.delimiter,
      dirSeparator: pathNode.sep,
    });
  }

  /**
   * Adds the Chief of Staff skill source if needed, then focuses the existing
   * Chief of Staff thread or creates one that runs `cos-setup`. Shared by first
   * run and the "Set up Chief of Staff" command.
   */
  async setUpChiefOfStaff(): Promise<ChiefOfStaffResult> {
    // Concurrent callers (first run racing the command, a double-trigger) share
    // one run, so the clone await cannot let two home threads be created.
    if (!this.chiefOfStaffSetupInFlight) {
      // Persistent progress notice: a first clone can take several seconds.
      const progress = new Notice('Setting up your Chief of Staff…', 0);
      this.chiefOfStaffSetupInFlight = this.runChiefOfStaffSetup().finally(() => {
        progress.hide();
        this.chiefOfStaffSetupInFlight = undefined;
      });
    }
    return this.chiefOfStaffSetupInFlight;
  }

  private chiefOfStaffSetupInFlight?: Promise<ChiefOfStaffResult>;
  /** True when loadData() found no saved data: a genuinely new install. */
  private isFreshInstall = false;

  private runChiefOfStaffSetup(): Promise<ChiefOfStaffResult> {
    return setUpChiefOfStaff({
      getSkillSources: () => this.settings.skillSources ?? [],
      addGithubSkillSource: async (repoUrl, ref) => { await this.addManagedGithubSkillSource(repoUrl, ref); },
      resolveHarness: () => chooseChiefOfStaffHarness(this.settings.agentHarness ?? 'claude', h => this.isHarnessResolvable(h)),
      reloadThreadSkills: (id) => this.manager.requestSessionRestart(id),
      listThreads: () => this.manager.getThreads(),
      getStoredThreadId: () => this.settings.chiefOfStaffThreadId,
      setStoredThreadId: (id) => { this.settings.chiefOfStaffThreadId = id; },
      // Inherits the global permission mode (acceptEdits on a fresh install);
      // cos-setup writes nothing until the user says go.
      createThread: (title, harness) => {
        const thread = this.manager.createThread(title, this.getEffectiveCwd(), undefined, harness);
        // Pin the title: the home thread is found by title/id and must not be
        // renamed by the auto-summarizer (applyAutoTitle honors titleUserSet).
        thread.titleUserSet = true;
        // Enforced, not just prompted: the home thread (and every scheduled run
        // and sub-thread it creates) may never use the shell.
        thread.disallowedTools = mergeDisallowedTools(thread.disallowedTools, ['Bash']);
        return thread;
      },
      sendPrompt: (id, prompt) => { this.manager.sendMessage(id, prompt).catch(console.error); },
      openThread: (id) => this.openThreadInChatView(id),
      saveSettings: () => this.saveSettings(),
    });
  }

  private async runChiefOfStaffCommand(): Promise<void> {
    try {
      const result = await this.setUpChiefOfStaff();
      if (result.status === 'failed') {
        console.warn('[ClaudeThreads] Set up Chief of Staff failed:', result.reason, result.error);
        new Notice(`Couldn\u2019t set up Chief of Staff: ${describeChiefOfStaffFailure(result.reason, result.error)}.`, 10_000);
      } else if (result.status === 'focused-existing' && result.sourceError) {
        console.warn('[ClaudeThreads] Chief of Staff skills could not be re-added:', result.sourceError);
        const reason = describeChiefOfStaffFailure(result.sourceFailure ?? 'clone-failed', result.sourceError);
        new Notice(`Opened your Chief of Staff thread, but the Chief of Staff skills couldn\u2019t be added: ${reason}.`, 10_000);
      } else if (result.status === 'focused-existing' && result.skillsReloadPending) {
        new Notice('Chief of Staff skills added. The thread restarts on your next message so they load.', 10_000);
      }
    } catch (err) {
      console.error('[ClaudeThreads] Set up Chief of Staff failed:', err);
      new Notice(`Couldn\u2019t set up Chief of Staff: ${describeChiefOfStaffFailure('unexpected', '')}.`, 10_000);
    }
  }

  private async firstRunSetup(offerChiefOfStaff: boolean): Promise<void> {
    // Set up Chief of Staff BEFORE opening Chat. Building ThreadsView with no
    // threads auto-creates an empty "Thread 1"; creating the home thread first
    // means a successful first run ends with exactly one thread. (Setup opens
    // Chat itself when it focuses the new thread.) The fallback opens Chat with
    // no threads, which keeps the previous single "Thread 1".
    let chiefOfStaffStarted = false;
    let fallbackReason: string | undefined;
    if (offerChiefOfStaff) {
      try {
        const result = await this.setUpChiefOfStaff();
        if (result.status === 'failed') {
          fallbackReason = describeChiefOfStaffFailure(result.reason, result.error);
          console.warn('[ClaudeThreads] Chief of Staff first run fell back to the static guide:', result.reason, result.error);
        } else {
          chiefOfStaffStarted = true;
        }
      } catch (err) {
        fallbackReason = describeChiefOfStaffFailure('unexpected', '');
        console.warn('[ClaudeThreads] Chief of Staff first run fell back to the static guide:', err);
      }
    }

    // Open Chat and the Agents List as before (no-ops for a view setup already opened).
    await this.openFirstRunPanels();

    if (!chiefOfStaffStarted) {
      await this.openWelcomeGuide(offerChiefOfStaff, fallbackReason);
      new Notice(fallbackReason
        ? `Chief of Staff setup couldn\u2019t finish: ${fallbackReason}. Check the guide to get started.`
        : 'Welcome to Agent Threads! Check the guide to get started.');
    } else {
      new Notice('Welcome to Agent Threads! Your Chief of Staff is getting you set up.');
    }

    // Persist the flag so this never fires again
    this.settings.hasSeenWelcome = true;
    await this.saveSettings();

    // The local daemon is the recommended place to run agents: offer its guided setup once, on a brand-new install.
    await this.offerLocalDaemonSetup();
  }

  /** Opens the guided local-daemon setup dialog (Settings keeps the full controls). Desktop only. */
  openLocalDaemonSetup(): void {
    const controller = this.localDaemon;
    if (!controller || !Platform.isDesktopApp) return;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LocalDaemonSetupModal } = require('./localDaemon/setupModal') as typeof import('./localDaemon/setupModal');
    new LocalDaemonSetupModal(this.app, {
      setUp: (opts) => controller.setUp(opts),
      signIn: (handlers, opts) => controller.signIn(handlers, opts),
      snapshot: (opts) => controller.snapshot(opts),
      openUrl: (url) => { window.open(url, '_blank'); },
      managedBlock: () => daemonUseDenial(this.managedPolicy?.peek(), { kind: 'localDaemon' }),
      onReady: () => this.makeLocalDaemonDefaultRunOn(),
    }).open();
  }

  /**
   * Once the daemon is ready, new conversations default to it, but only for a user who never chose a "Run on"
   * order. Returns the sentence the dialog shows.
   */
  private async makeLocalDaemonDefaultRunOn(): Promise<string> {
    const next = priorityWithLocalDaemonFirst(this.settings.runOnPriority, this.settings.remoteDaemons ?? [], Platform.isMobile);
    if (next) {
      this.settings.runOnPriority = next;
      await this.saveSettings();
      this.daemonRegistry?.refresh();
      return 'New threads now run here by default. Change it any time in Settings → Remote.';
    }
    return 'Choose "Run on: This Mac (container)" when you start a thread.';
  }

  /** First-run nudge: open the guided dialog once, unless the Mac cannot run the daemon or it is already up. */
  private async offerLocalDaemonSetup(): Promise<void> {
    if (!this.localDaemon || !Platform.isDesktopApp) return;
    try {
      const status = (await this.localDaemon.snapshot({ quick: true })).assessment.status;
      if (canOfferLocalDaemon(status) && !isLocalDaemonReady(status)) this.openLocalDaemonSetup();
    } catch (err) {
      console.warn('[ClaudeThreads] Could not check the local daemon for the first-run offer:', err);
    }
  }

  /**
   * Geode's Getting Started checklist: put "Set up the local daemon" at the top of Agent Threads' steps. A no-op on
   * hosts without the onboarding API (Obsidian, older Geode) and on Macs that cannot run the daemon.
   */
  private registerLocalDaemonOnboardingStep(): void {
    if (!Platform.isDesktopApp || !this.localDaemon) return;
    const host = this.app as unknown as {
      onboarding?: { registerStep?: (step: unknown) => () => void };
      plugins?: { getPlugin?: (id: string) => { registerStep?: (step: unknown) => () => void } | undefined };
    };
    const onboarding = host.onboarding ?? host.plugins?.getPlugin?.('onboarding');
    if (typeof onboarding?.registerStep !== 'function') return;
    try {
      const dispose = onboarding.registerStep({
        id: LOCAL_DAEMON_ONBOARDING_STEP_ID,
        ownerId: this.manifest.id,
        group: 'Agent Threads',
        order: 5,
        title: 'Set up the local daemon (recommended)',
        description: 'Runs your agents in a sandboxed VM on this Mac so they keep working when you close the app. Takes a few minutes the first time.',
        commandId: `${this.manifest.id}:${LOCAL_DAEMON_SETUP_COMMAND_ID}`,
        check: async () => {
          const status = (await this.localDaemon?.snapshot({ quick: true }))?.assessment.status;
          // Nothing to set up on a Mac that cannot run it: do not leave an impossible step open.
          return isLocalDaemonReady(status) || !canOfferLocalDaemon(status);
        },
      });
      this.register(dispose);
    } catch (err) {
      console.warn('[ClaudeThreads] Could not register the local daemon checklist step:', err);
    }
  }

  private async openFirstRunPanels(): Promise<void> {
    const { workspace } = this.app;
    try {
      if (this.isConversationFirst()) {
        await this.activateView();
      } else if (!workspace.getLeavesOfType(VIEW_TYPE)[0]) {
        const chatLeaf = workspace.getLeftLeaf(false) as WorkspaceLeaf;
        await chatLeaf.setViewState({ type: VIEW_TYPE, active: false });
      }
    } catch (err) {
      console.error('[ClaudeThreads] Failed to open chat in left sidebar:', err);
    }

    try {
      const existingDash = workspace.getLeavesOfType(AGENT_VIEW_TYPE)[0];
      if (!existingDash) {
        const dashLeaf = workspace.getLeftLeaf(false) as WorkspaceLeaf;
        await dashLeaf.setViewState({ type: AGENT_VIEW_TYPE, active: true });
        workspace.revealLeaf(dashLeaf);
      } else {
        workspace.revealLeaf(existingDash);
      }
    } catch (err) {
      console.error('[ClaudeThreads] Failed to open Agents List:', err);
    }
  }

  /**
   * Writes (if missing) and opens the static getting-started guide. When
   * `withPointer` is set — the Chief of Staff fallback — the guide gains one
   * line pointing at the "Set up Chief of Staff" command.
   */
  private async openWelcomeGuide(withPointer: boolean, failureReason?: string): Promise<void> {
    const { workspace, vault } = this.app;

    // Write welcome guide to vault
    const selectedGuide = selectWelcomeGuidePath(
      this.settings.vaultFolder,
      path => Boolean(vault.getAbstractFileByPath(normalizePath(path))),
    );
    const guidePath = normalizePath(selectedGuide.path);
    try {
      if (selectedGuide.shouldCreate) {
        const folderPath = normalizePath(this.settings.vaultFolder);
        if (!vault.getAbstractFileByPath(folderPath)) {
          await vault.createFolder(folderPath);
        }
        await vault.create(guidePath, withPointer ? withChiefOfStaffPointer(WELCOME_GUIDE, failureReason) : WELCOME_GUIDE);
      }
    } catch (err) {
      console.error('[ClaudeThreads] Failed to create welcome guide:', err);
    }

    // Open the guide in the CENTER editor (or the companion panel).
    try {
      const guideFile = vault.getAbstractFileByPath(guidePath);
      if (guideFile instanceof TFile) {
        if (this.isConversationFirst()) {
          await this.contextPanel.openFile(guideFile);
        } else {
          const centerLeaf = workspace.getLeaf('tab');
          await centerLeaf.openFile(guideFile);
          workspace.revealLeaf(centerLeaf);
        }
      }
    } catch (err) {
      console.error('[ClaudeThreads] Failed to open welcome guide:', err);
    }
  }

  private async onloadMobile(): Promise<void> {
    // Mobile path: register MobileView, connect to relay if configured

    this.registerView(
      MOBILE_VIEW_TYPE,
      (leaf) => new MobileView(leaf, this.relayClient, this.mobileStore, () => this.settings.toolCallStyle),
    );

    this.addRibbonIcon('smartphone', 'Agent Threads (Mobile)', () => {
      this.activateMobileView();
    });

    // Register URI handler for obsidian://pair?roomId=...&relay=...
    // Triggered when the user scans the QR code on desktop (camera opens the deep link).
    this.registerObsidianProtocolHandler('pair', async (params) => {
      const roomId = params['roomId'];
      const relayUrl = params['relay'] ?? this.settings.remoteAccess.relayUrl;
      if (!roomId) {
        new Notice('Invalid pairing link: missing roomId');
        return;
      }
      this.settings.remoteAccess.roomId = roomId;
      this.settings.remoteAccess.relayUrl = relayUrl;
      this.settings.remoteAccess.enabled = true;
      await this.saveSettings();
      this.initMobileRelayClient();
      new Notice('Paired with desktop successfully');
      await this.activateMobileView();
    });

    // Connect if already configured
    if (this.settings.remoteAccess.roomId) {
      this.initMobileRelayClient();
    }
  }

  initDesktopRelayClient(): void {
    const ra = this.settings.remoteAccess;
    if (!ra.enabled || !ra.roomId) return;

    this.relayClient?.disconnect();
    // Managed policy (mobileRemoteAccess) is consulted before every connection attempt and every phone command.
    this.relayClient = new RelayClient('desktop', ra.relayUrl, ra.roomId, this.manager, this.managedPolicy);

    // Provide expiry getter so RelayClient can gate first-time joins.
    this.relayClient.getPairingExpiresAt = () => this.settings.remoteAccess.pairingExpiresAt;

    // Once the first successful join completes, mark pairing done so reconnects
    // are always allowed (expiry only guards the initial QR scan window).
    this.relayClient.onPairingComplete = () => {
      this.settings.remoteAccess.pairingExpiresAt = null;
      this.saveSettings().catch(console.error);
    };

    // 3.11 — When mobile sends Always Allow, persist the tool name to settings.
    // A remote thread's approval is scoped to its daemon (`remote`); a local one goes to the shared list.
    this.relayClient.onAlwaysAllowTool = (toolName: string, remote?: { daemonId: string }) => {
      // recordAlwaysAllow refuses per-call tools, so a forged resolve_permission cannot persist one.
      if (recordAlwaysAllow(this.settings, toolName, remote)) {
        this.saveSettings().catch(console.error);
      }
    };

    this.relayClient.connect();

    // Keep the relay client informed of the active thread
    const unsub = this.manager.subscribe((threadId, event) => {
      if (event.type === 'active_thread_changed') {
        this.relayClient?.setActiveThreadId(threadId);
      }
    });
    this.register(unsub);
  }

  initMobileRelayClient(): void {
    const ra = this.settings.remoteAccess;
    if (!ra.roomId) return;

    this.relayClient?.disconnect();
    this.mobileStore = new MobileThreadStore();
    this.relayClient = new RelayClient('mobile', ra.relayUrl, ra.roomId);

    const unsub = this.relayClient.onFrame((frame) => {
      this.mobileStore!.applyFrame(frame);
    });
    this.register(unsub);

    this.relayClient.connect();
  }

  async activateMobileView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(MOBILE_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) as WorkspaceLeaf;
      await leaf.setViewState({ type: MOBILE_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  getPluginResourceUrl(): string {
    // Returns an app:// URL pointing to our plugin dist directory,
    // where we copy the .wasm files at build time.
    return this.app.vault.adapter.getResourcePath(
      `${this.manifest.dir}/`,
    );
  }

  /**
   * Materialize declared GitHub skill sources that have no clone on disk yet.
   *
   * Until now a source was only ever cloned as a side effect of the "add source"
   * UI action, and nothing checked whether `clonePath` still existed — so a
   * source *declared* in `data.json` (e.g. a vault whose settings are committed
   * to a config repo) was silently dead: its skills never appeared, with no
   * error. This pass closes that gap, and lets a declared source omit both `id`
   * and `clonePath`, which `ensureGithubSourcesCloned` derives.
   *
   * **Call site: `onLayoutReady`, not awaited.** Everything else here runs
   * inline in `onloadDesktop`, but this is the one startup step that touches the
   * network. Awaiting it in the load path would let a slow or unreachable remote
   * hold up plugin load — the plane-mode failure mode — so it is scheduled after
   * layout and deliberately not awaited. `git clone` itself runs via async
   * `execFile`, so it never blocks the main thread either. Scheduling it here
   *
   * Consequence worth knowing: a thread started in the first moments of a
   * first-ever launch may not see a source that is still cloning. The next
   * session picks it up, since skill plugins are rebuilt per session.
   */
  private scheduleGithubSourceClonePass(): void {
    const sources = this.settings.skillSources ?? [];
    if (!sources.some(s => s.type === 'github')) return;

    const cloneBase = this.getSkillSourceCloneBase();
    if (!cloneBase) return;

    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { ensureGithubSourcesCloned } = require('./skillManager') as typeof import('./skillManager');
          const result = await ensureGithubSourcesCloned(sources, cloneBase);
          for (const failure of result.failed) {
            console.warn(
              `[ClaudeThreads] skill source "${failure.name}" could not be cloned — skipping it: ${failure.error}`,
            );
          }
          if (result.cloned.length > 0) {
            const names = result.cloned.map(c => c.name).join(', ');
            new Notice(
              `Cloned ${result.cloned.length} declared skill source${result.cloned.length === 1 ? '' : 's'}: ${names}`,
              8000,
            );
          }
          if (result.changed) await this.saveSettings();
          await this.runSkillSourceAutoUpdate();
        } catch (err) {
          // Defensive: ensureGithubSourcesCloned isolates per-source failures
          // itself, so reaching here means something unexpected. Still swallowed —
          // no skill-source problem should ever surface as a broken plugin load.
          console.error('[ClaudeThreads] skill-source auto-clone pass failed', err);
        }
      })();
    });
  }

  /**
   * Fast-forwards GitHub skill sources in the background. No-op when the
   * \`autoUpdateSkillSources\` setting is off. Skills are rebuilt per session, so
   * updated skills show up in the next thread; failures only warn to the console.
   */
  async runSkillSourceAutoUpdate(): Promise<void> {
    if (this.settings.autoUpdateSkillSources === false) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { autoUpdateGithubSources } = require('./skillManager') as typeof import('./skillManager');
      const result = await autoUpdateGithubSources(this.settings.skillSources);
      for (const f of result.failed) {
        console.warn(`[ClaudeThreads] skill source "${f.name}" auto-update failed: ${f.error}`);
      }
      if (result.changed) await this.saveSettings();
      if (result.updated.length > 0) {
        new Notice(`Updated skill source${result.updated.length === 1 ? '' : 's'}: ${result.updated.map(u => u.name).join(', ')}. New threads will use the latest skills.`, 8000);
      }
    } catch (err) {
      console.error('[ClaudeThreads] skill-source auto-update failed', err);
    }
  }

  getEffectiveCwd(): string {
    if (this.settings.defaultCwd) return this.settings.defaultCwd;
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
    return '';
  }

  /**
   * Absolute path to the vault-local skills folder
   * (`<vault>/<plugin-dir>/skills`) — the ONLY directory this plugin installs
   * skills into. `~/.claude/skills` is read-only and never a fallback.
   *
   * Returns `''` when it cannot be resolved (mobile, or any adapter that is not
   * a `FileSystemAdapter`). Callers must treat `''` as "installs unavailable"
   * and surface that to the user rather than writing somewhere else.
   *
   * `this.manifest?.dir` is optional-chained because the screenshot harness
   * mounts views against a mock plugin object with no `manifest`.
   */
  /**
   * Surface MCP servers that were refused at session start.
   *
   * Deduped for the life of the plugin load: the server factory runs on every
   * thread start, and a persistent misconfiguration would otherwise fire a
   * Notice every time. Each distinct message is shown once, then only logged.
   */
  private reportMcpWarnings(warnings: string[]): void {
    if (warnings.length === 0) return;
    // Tests build this class without running field initializers.
    this.reportedMcpWarnings ??= new Set<string>();
    for (const warning of warnings) {
      console.warn(`[ClaudeThreads] ${warning}`);
      if (this.reportedMcpWarnings.has(warning)) continue;
      this.reportedMcpWarnings.add(warning);
      new Notice(warning, 10000);
    }
  }

  /**
   * The single MCP-server registration dispatcher, shared by the agent-facing
   * `mcp_register_server` tool (via `onRegisterMcpServer` in the per-thread MCP
   * factory) and the peer-plugin `api.v1.mcp.register` method. Both callers pass
   * through the exact same interactive-confirmation guard and, for `oauth`,
   * the same `OAuthMcpRegistry` consent flow — there is no separate silent path.
   */
  private async registerExternalMcpServer(input: unknown, interactive: boolean): Promise<McpRegistrationResult> {
    const parsed = mcpRegistrationSchema.safeParse(input);
    // The OAuth consent round-trip needs an interactive human even more than a
    // static server registration does, so it shares the exact same guard.
    //
    // The guard stays in force for `client_credentials` too, even though that
    // grant opens no consent screen and needs nobody present: what it gates is
    // the host's confirmation of a new MCP server, which grants tools to every
    // future thread. Exempting the non-interactive grant would let a scheduled
    // thread register a server with no human ever seeing it.
    if (parsed.success && parsed.data.type === 'oauth') {
      if (!interactive) {
        return { success: false, status: 'unavailable', message: 'Interactive host confirmation is unavailable. Register this server from an interactive thread.' };
      }
      if (!this.oauthMcpRegistry) {
        return { success: false, status: 'unavailable', message: 'OAuth MCP registration is unavailable in this context.' };
      }
      const data = parsed.data;
      // `clientSecret` arrives as a `${NAME}` placeholder — the schema rejects
      // literals so a secret never lands in the thread transcript — so resolve it
      // from the keychain here, the first point with keychain access. A named-but-
      // missing secret is reported rather than silently dropped: registering as a
      // public client instead would fail at the token endpoint with the AS's own
      // opaque `invalid_client`, long after the cause.
      let clientSecret: string | undefined;
      const clientSecretVar = clientSecretVariableName(data.clientSecret);
      if (clientSecretVar !== undefined) {
        clientSecret = this.app.secretStorage.getSecret(secretStorageKey(clientSecretVar)) || undefined;
        if (clientSecret === undefined) {
          return {
            success: false,
            status: 'invalid',
            message: `No secret named ${clientSecretVar} is stored. Save it with request_secret, then register "${data.name}" again.`,
            requiredVariables: [clientSecretVar],
          };
        }
      }
      // Guaranteed non-empty for an oauth entry by mcpRegistrationSchema's superRefine.
      return this.oauthMcpRegistry.registerServer({
        name: data.name,
        url: data.url ?? '',
        scopes: data.scopes,
        tools: data.tools,
        clientId: data.clientId,
        clientSecret,
        authorizationServerUrl: data.authorizationServerUrl,
        redirectUri: data.redirectUri,
        grantType: data.grantType,
        audience: data.audience,
      });
    }
    if (!this.registerMcpServerFn) {
      return { success: false, status: 'unavailable', message: 'MCP registration is unavailable in this context.' };
    }
    return this.registerMcpServerFn(input, interactive);
  }

  /**
   * Shared secret-request dispatcher, used by both the agent-facing
   * `request_secret` tool (`onRequestSecret`) and the peer-plugin
   * `api.v1.mcp.requestSecret` method. Always shows the same host modal.
   */
  private requestSecretFromUser(secretName: string, reason: string, force?: boolean): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      new RequestSecretModal(this.app, secretName, reason, async (saved) => {
        if (saved) {
          if (!this.settings.secretEnvKeys.includes(secretName)) {
            this.settings.secretEnvKeys.push(secretName);
            await this.saveSettings();
          }
        }
        resolve(saved);
      }, force).open();
    });
  }

  /**
   * Thread-scoped wrapper around requestSecretFromUser(): after a successful
   * save, flags the calling thread's live session for restart so the new
   * secret is picked up starting the thread's next turn (secretEnvResolver is
   * only consulted at session start — see ThreadManager.secretEnvResolver /
   * buildThreadSessionOptions). Mirrors the reloadThreadSkills pattern
   * (requestSessionRestart is a no-op / returns false if there's no live
   * session yet, which is fine — the next-anyway-fresh session already gets it).
   */
  private async requestSecretForThread(threadId: string, secretName: string, reason: string, force?: boolean): Promise<boolean> {
    if (this.manager.getThread(threadId)?.remote) return this.requestSecretForDaemonThread(threadId, secretName, reason, force);
    const saved = await this.requestSecretFromUser(secretName, reason, force);
    if (saved) this.manager.requestSessionRestart(threadId);
    return saved;
  }

  /**
   * `request_secret` from a thread on the MANAGED LOCAL daemon (opt-in group `secrets`; the app's approval card has
   * already been answered by the time this runs). The value is saved to the keychain by the host modal, then the
   * project's session environment is re-pushed over the same credential channel every session start uses (stdin to
   * `creds push`, kind `sessenv-<project>`; only the kind's NAME is kept here), and the daemon session is flagged to
   * restart so the next turn's subprocess has it, with history resumed. Nothing here ever holds the value: the model
   * gets saved or cancelled only. Any other daemon, and a scheduled thread nobody is watching, is refused before the
   * modal opens.
   */
  private async requestSecretForDaemonThread(threadId: string, secretName: string, reason: string, force?: boolean): Promise<boolean> {
    const thread = this.manager.getThread(threadId);
    const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === thread?.remote?.daemonId);
    const groupOn = (this.settings.localDaemon?.optionalTools ?? []).includes('secrets');
    if (!thread || daemon?.managed !== 'local-container' || !groupOn || thread.scheduledItemId || !this.localDaemonPrep) return false;
    const alreadyStored = !!this.app.secretStorage.getSecret(secretStorageKey(secretName));
    const saved = alreadyStored && !force ? true : await this.requestSecretFromUser(secretName, reason, force);
    if (!saved) return false;
    if (!this.settings.secretEnvKeys.includes(secretName)) {
      this.settings.secretEnvKeys.push(secretName);
      await this.saveSettings();
    }
    const prep = await this.localDaemonPrep.refreshEnv(thread.projectId);
    if (prep.envKind) {
      this.localDaemonExtras.set(threadId, { ...(this.localDaemonExtras.get(threadId) ?? { pluginPaths: [] }), envKind: prep.envKind });
    }
    for (const warning of prep.warnings) new Notice(`The secret was saved, but could not be sent to the local daemon yet: ${warning}`, 9000);
    this.manager.requestSessionRestart(threadId);
    return true;
  }

  /**
   * Settings MCP servers on remote daemons: opt-ins live in `remoteDaemons[].mcpSync`; the engine pushes the
   * definitions and exactly the secrets they reference (see remote/mcpSync.ts). Triggers: toggling or editing a
   * server (Settings calls `onMcpSyncInputsChanged`), a daemon (re)connecting, and a thread about to start there.
   */
  private setUpMcpSync(): void {
    const registry = this.daemonRegistry;
    if (!registry) return;
    const engine = new McpSyncEngine({
      daemons: () => this.settings.remoteDaemons ?? [],
      settings: () => this.settings,
      readSecret: (name) => this.app.secretStorage.getSecret(secretStorageKey(name)) || undefined,
      capabilitiesOf: (id) => registry.capabilitiesOf(id),
      policyDenial: this.daemonPolicyDenial,
      transportFor: (daemon) => {
        if (daemon.managed === 'local-container') {
          if (!Platform.isDesktopApp) return undefined;
          const adapter = this.app.vault.adapter;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { createLocalDaemonMcpTransport } = require('./localDaemon/wiring') as typeof import('./localDaemon/wiring');
          this.localMcpTransport ??= createLocalDaemonMcpTransport({ vaultBasePath: () => (adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null) });
          return this.localMcpTransport;
        }
        const client = registry.clientFor(daemon.id);
        return client ? wireTransport(client) : undefined;
      },
      saveSettings: () => this.saveSettings(),
      log: (message) => debugLog(message),
    });
    this.mcpSync = engine;
    normalizeDaemonMcpSync(this.settings.remoteDaemons ?? [], new Set(Object.keys(this.settings.mcpServers ?? {})));
    const connected = new Set<string>();
    this.register(registry.onState((daemonId, state) => {
      if (state.status === 'connected') {
        if (!connected.has(daemonId)) { connected.add(daemonId); engine.onConnected(daemonId); }
      } else {
        connected.delete(daemonId);
      }
    }));
    // A daemon nothing else touches would never connect: wake the ones with opt-ins so their servers are in place.
    this.app.workspace.onLayoutReady(() => {
      for (const d of this.settings.remoteDaemons ?? []) {
        if (Object.values(d.mcpSync ?? {}).some((e) => e.enabled) || (d.mcpSyncKinds?.length ?? 0) > 0) void registry.warm(d.id);
      }
    });
    const prior = this.manager.beforeRemoteSend;
    this.manager.beforeRemoteSend = async (daemonId, threadId) => {
      await prior?.(daemonId, threadId);
      await engine.ensureFresh(daemonId);
    };
    this.register(() => { this.mcpSync = null; });
  }

  /** Settings changed what would be synced (a server or secret added, edited, removed, re-scoped): re-evaluate every daemon. */
  onMcpSyncInputsChanged(): void {
    const names = new Set(Object.keys(this.settings.mcpServers ?? {}));
    normalizeDaemonMcpSync(this.settings.remoteDaemons ?? [], names);
    this.mcpSync?.onSettingsChanged();
  }

  /**
   * The managed local daemon (a container on this Mac). Desktop with a filesystem vault only. The container is
   * deliberately left running on unload and quit: surviving Geode is the point. An in-flight Set up is cancelled and
   * resumes idempotently the next time it is run.
   */
  private setUpLocalDaemon(): void {
    if (!Platform.isDesktopApp) return;
    const adapter = this.app.vault.adapter;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createLocalDaemonController } = require('./localDaemon/wiring') as typeof import('./localDaemon/wiring');
    this.localDaemon = createLocalDaemonController({
      vaultBasePath: () => (adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null),
      pluginVersion: this.manifest.version,
      getSecret: (name) => this.app.secretStorage.getSecret(secretStorageKey(name)) || undefined,
      setSecret: (name, value) => { this.app.secretStorage.setSecret(secretStorageKey(name), value); },
      getLocalDaemonSettings: () => this.settings.localDaemon,
      setLocalDaemonSettings: (next) => { this.settings.localDaemon = next; },
      getRemoteDaemons: () => this.settings.remoteDaemons ?? [],
      setRemoteDaemons: (next) => { this.settings.remoteDaemons = next; },
      saveSettings: () => this.saveSettings(),
      onRegistryChanged: () => this.daemonRegistry?.refresh(),
      projectFolders: () => this.projectWorkFolders(),
      externalRoots: () => this.listExternalMountRoots(),
      createSocket: createPluginWebSocketFactory(),
      policyDenial: async () => daemonUseDenial(await this.managedPolicy.read(), { kind: 'localDaemon' }),
      log: (message) => debugLog(message),
    });
    const controller = this.localDaemon;
    // Lazy start: a thread that runs on the managed daemon starts it on first use.
    this.manager.beforeRemoteSend = async (daemonId, threadId) => {
      const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
      // Defense in depth (ThreadManager.sendMessage already refused a disallowed thread before this hook): no daemon
      // start, secret push or skills sync for a daemon the administrator disallowed. Fresh read, not a snapshot.
      if (daemon) {
        const denied = daemonUseDenial(await this.managedPolicy.read(), policyTargetOfDaemon(daemon, LOCAL_DAEMON_ID));
        if (denied) throw new ManagedPolicyError('target-disabled', denied);
      }
      if (daemon?.managed !== 'local-container') {
        await this.syncSkillsToRemoteDaemon(daemon, threadId);
        // A remote daemon: push the secrets its allowlist names (nothing when the list is empty, the default).
        const prep = await this.remoteSecretPush?.prepare(daemonId, this.manager.getThread(threadId)?.projectId);
        if (prep?.envKind) this.localDaemonExtras.set(threadId, { envKind: prep.envKind, pluginPaths: [] });
        else this.localDaemonExtras.delete(threadId);
        for (const warning of prep?.warnings ?? []) {
          if (this.shownSecretPushWarnings.has(warning)) continue;
          this.shownSecretPushWarnings.add(warning);
          new Notice(warning, 9000);
        }
        return;
      }
      await controller.ensureRunning();
      // Before the session opens: the daemon reads what is pushed to it when a session starts. Neither call throws.
      await this.localDaemonGithub?.ensureFresh();
      if (this.localDaemonPrep) {
        const extras = await this.localDaemonPrep.prepare(this.manager.getThread(threadId)?.projectId);
        this.localDaemonExtras.set(threadId, { ...(extras.envKind ? { envKind: extras.envKind } : {}), pluginPaths: extras.pluginPaths });
      }
    };
    this.manager.remoteSessionExtras = (threadId) => this.localDaemonExtras.get(threadId);
    {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createLocalDaemonSessionPrep } = require('./localDaemon/wiring') as typeof import('./localDaemon/wiring');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { resolveDaemonAwsProfiles } = require('./localDaemon/awsCopy') as typeof import('./localDaemon/awsCopy');
      this.localDaemonPrep = createLocalDaemonSessionPrep({
        vaultBasePath: () => (adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null),
        // What a host session would get: Extra environment variables, then the keychain secrets visible to the project.
        resolveEnv: (projectId) => ({ ...parseExtraEnv(effectiveExtraEnv(this.settings)), ...(this.manager.secretEnvResolver?.(projectId) ?? {}) }),
        skillPlugins: () => this.manager.buildHostSkillPlugins(),
        awsProfiles: () => resolveDaemonAwsProfiles({ provider: this.settings.provider, settingValue: this.settings.containerAwsProfiles, extraEnv: effectiveExtraEnv(this.settings) }),
        hostAwsConfigPath: () => process.env.AWS_CONFIG_FILE,
        log: (message) => debugLog(message),
      });
      this.register(() => { void this.localDaemonPrep?.stop(); });
    }
    this.register(() => { controller.cancel(); });
    // Auto-recovers a wedged daemon; the timer is cleared on unload (the container itself keeps running).
    controller.startWatchdog();
    this.register(() => { controller.stopWatchdog(); });
  }

  /**
   * "Sign in to Claude" for a thread on a plain remote daemon: runs `claude setup-token` ON the daemon (admin scope),
   * stores the minted token in the keychain and leaves delivery to `RemoteSecretPush`, which pushes it as
   * `CLAUDE_CODE_OAUTH_TOKEN` at the next session start. The token never touches a log or the vault.
   */
  async signInToRemoteDaemon(daemonId: string, handlers: RemoteSignInHandlers): Promise<SignInResult> {
    const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
    if (!daemon) return { ok: false, error: 'This daemon is no longer configured.' };
    const admin = this.app.secretStorage.getSecret(secretStorageKey(adminTokenSecretNameFor(daemon.id))) || undefined;
    if (!admin) return { ok: false, error: `Signing in on "${daemon.name}" needs an admin token (agent-threads token create --scope admin). Add it in Settings, Remote daemons, Edit.` };
    try {
      // The minted token comes back over this connection and is later pushed over it: never in the clear to another host.
      assertSecureTransportForPush(daemon.url);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    let client: DaemonClient;
    try {
      client = this.createAdminDaemonClient(daemon, admin, { reconnect: false });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      await warmClient(client, 10_000);
      if (!client.isConnected) return { ok: false, error: `Could not connect to "${daemon.name}"${client.connection.detail ? `: ${client.connection.detail}` : ''}.` };
      if (!client.daemonInfo?.capabilities.includes(AUTH_SIGNIN_CAPABILITY)) return { ok: false, error: manualRemoteSignInHint(daemon.name, daemon.url) };
      const result = await runRemoteSignIn(client, handlers);
      if (!result.ok) return result;
      try {
        this.app.secretStorage.setSecret(secretStorageKey(remoteOAuthTokenSecretNameFor(daemon.id)), result.token);
      } catch (err) {
        return { ok: false, error: `Signed in, but saving the token failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      return { ok: true };
    } finally {
      client.dispose();
    }
  }

  /** A client authenticated with the separate admin token, for the commands the everyday control token cannot send. */
  private createAdminDaemonClient(daemon: RemoteDaemonConfig, adminToken: string, opts: { reconnect?: boolean } = {}): DaemonClient {
    // Managed policy: never open an admin connection (secret push, skills, MCP sync) to a daemon that is disallowed.
    const denied = this.daemonPolicyDenial(daemon);
    if (denied) throw new ManagedPolicyError('target-disabled', denied);
    return new DaemonClient({
      url: daemonWsUrl(daemon.url),
      getToken: () => adminToken,
      createSocket: createPluginWebSocketFactory(),
      clientVersion: this.manifest.version,
      ...opts,
      log: (message) => debugLog(message),
    });
  }

  /**
   * A plain remote daemon: copy the skill folders Threads controls to its data directory (src/remote/skillsSync.ts) and
   * hand the resulting paths to the session spec. Never throws; a problem becomes a notice in the thread and the
   * session starts without those skills.
   */
  private async syncSkillsToRemoteDaemon(daemon: RemoteDaemonConfig | undefined, threadId: string): Promise<void> {
    try {
      if (!this.daemonRegistry || resolveSkillsSyncMode(daemon) !== 'auto') {
        this.localDaemonExtras.delete(threadId);
        return;
      }
      if (!this.remoteSkillsSync) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const nodeFs = (require('./localDaemon/containerFiles') as typeof import('./localDaemon/containerFiles')).nodeFs();
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const crypto = require('crypto') as typeof import('crypto');
        this.remoteSkillsSync = new RemoteSkillsSync({
          resolver: this.daemonRegistry,
          // Skill commands need admin scope, so (like secret push) they use their own short-lived admin connection.
          adminToken: (d) => this.app.secretStorage.getSecret(secretStorageKey(adminTokenSecretNameFor(d.id))) || undefined,
          createClient: (d, adminToken) => this.createAdminDaemonClient(d, adminToken, { reconnect: false }),
          warm: (client, timeoutMs) => warmClient(client as DaemonClient, timeoutMs),
          skillPlugins: () => this.manager.buildHostSkillPlugins(),
          policyDenial: this.daemonPolicyDenial,
          fs: nodeFs,
          sha256: () => crypto.createHash('sha256'),
          log: (message) => debugLog(message),
        });
      }
      const result = await this.remoteSkillsSync.prepare(daemon);
      for (const notice of result.notices) this.manager.addNoticeMessage(threadId, 'stopped', notice);
      if (result.pluginPaths.length) this.localDaemonExtras.set(threadId, { pluginPaths: result.pluginPaths });
      else this.localDaemonExtras.delete(threadId);
    } catch (err) {
      this.localDaemonExtras.delete(threadId);
      debugLog(`[skills-sync] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  getPluginSkillsRoot(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return '';
    const dir = this.manifest?.dir;
    if (!dir) return '';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pathNode = require('path') as typeof import('path');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { pluginSkillsRootFrom } = require('./skillPaths') as typeof import('./skillPaths');
    return pluginSkillsRootFrom(pathNode.join(adapter.getBasePath(), dir));
  }

  getLocalSkillsRoot(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return '';
    const { resolveLocalSkillsRoot, externalSkillRoots } = require('./localSkills') as typeof import('./localSkills');
    try { return resolveLocalSkillsRoot(adapter.getBasePath(), this.settings.localSkillsFolder ?? 'Skills', externalSkillRoots(this.settings.skillSources)); }
    catch (error) { console.warn('[ClaudeThreads] Local skills unavailable:', error); return ''; }
  }

  getManagedSkillRoots(): import('./skillPaths').SkillRoots {
    const { getSkillRoots } = require('./skillPaths') as typeof import('./skillPaths');
    return { ...getSkillRoots(), localRoot: this.getLocalSkillsRoot() };
  }

  createLocalSkill(params: import('./localSkills').CreateLocalSkillInput) {
    const { createLocalSkill } = require('./localSkills') as typeof import('./localSkills');
    return createLocalSkill(this.getLocalSkillsRoot(), params, obsidianYamlParser);
  }

  updateLocalSkill(params: import('./localSkills').UpdateLocalSkillInput) {
    const { updateLocalSkill } = require('./localSkills') as typeof import('./localSkills');
    return updateLocalSkill(this.getLocalSkillsRoot(), params, obsidianYamlParser);
  }

  async setLocalSkillsFolder(folder: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error('Local skills require a desktop filesystem vault.');
    const { resolveLocalSkillsRoot, externalSkillRoots } = require('./localSkills') as typeof import('./localSkills');
    const localRoot = resolveLocalSkillsRoot(adapter.getBasePath(), folder, externalSkillRoots(this.settings.skillSources));
    const previous = this.settings.localSkillsFolder;
    this.settings.localSkillsFolder = folder;
    try { await this.saveSettings(); }
    catch (error) { this.settings.localSkillsFolder = previous; throw error; }
    const { getSkillRoots, setSkillRoots } = require('./skillPaths') as typeof import('./skillPaths');
    setSkillRoots({ ...getSkillRoots(), localRoot });
  }

  /**
   * Pending ScheduleWakeup entries for a thread, soonest-to-fire first. Reads
   * live off the durable Scheduler (schedule.type 'once', origin 'wakeup',
   * targetThreadId === threadId) rather than a separate in-memory registry,
   * so this reflects on-disk state that survives a plugin reload — not a
   * volatile timer list that a restart could silently wipe.
   * Returns an empty array when the thread has none.
   */
  getPendingWakeups(threadId: string): PendingWakeup[] {
    return this.scheduler
      .listItems()
      .filter((i) => i.origin === 'wakeup' && i.enabled && i.targetThreadId === threadId)
      .map((i) => ({ fireAt: i.nextRun ?? Date.now(), reason: i.name.replace(/^Wakeup: /, '') }))
      .sort((a, b) => a.fireAt - b.fireAt);
  }

  /** Whether a thread has at least one scheduled wake-up awaiting fire. */
  hasPendingWakeup(threadId: string): boolean {
    return this.getPendingWakeups(threadId).length > 0;
  }

  /**
   * Cancel all pending wake-ups for a thread (user clicked "Cancel"). Deletes
   * the underlying Scheduler items — removed from disk, not just from
   * memory — and notifies the views so the waiting indicator disappears.
   */
  cancelWakeups(threadId: string): void {
    const items = this.scheduler
      .listItems()
      .filter((i) => i.origin === 'wakeup' && i.enabled && i.targetThreadId === threadId);
    if (items.length === 0) return;
    for (const item of items) {
      this.scheduler.deleteItem(item.id).catch((err) => {
        console.error(`[ClaudeThreads] Failed to cancel wake-up ${item.id} for thread ${threadId}:`, err);
      });
    }
    this.manager.notifyWakeupChanged(threadId);
    debugLog(`[ClaudeThreads] Cancelled ${items.length} pending wake-up(s) for thread ${threadId}`);
  }

  /**
   * Geode's GitHub connection → threads. Inert on Obsidian, mobile, and Geode
   * < 0.25.0 (no `window.geode.githubAuth`), where existing credentials keep
   * working exactly as before. See githubCredentials.ts for the security model.
   */
  private setUpGithubConnection(): void {
    const bridge = resolveGithubBridge(window as unknown as { geode?: { githubAuth?: unknown } });
    const fetchFn = createRequestUrlFetch();
    this.githubBroker = new GithubCredentialBroker({
      bridge,
      fetchProfile: async (token) => {
        const res = await fetchFn('https://api.github.com/user', {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        });
        if (!res.ok) throw new Error(`GitHub /user failed: HTTP ${res.status}`);
        const body = await res.json() as { id?: unknown; login?: unknown; name?: unknown };
        if (typeof body.id !== 'number' || typeof body.login !== 'string') throw new Error('GitHub /user returned an unexpected shape');
        return { id: body.id, login: body.login, name: typeof body.name === 'string' ? body.name : null };
      },
    });
    // Private skill-source repos: isomorphic-git asks for credentials only after a 401, and the
    // provider only answers for github.com, so public sources and other hosts never see a token.
    setGitAuthProvider(createGithubGitAuth({
      broker: this.githubBroker,
      isEnabled: () => this.settings.githubConnectionEnabled !== false,
    }));
    if (!bridge || !Platform.isDesktop) return;
    // The managed local daemon gets the same connection (git + gh inside its container).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createLocalDaemonGithubDelivery } = require('./localDaemon/wiring') as typeof import('./localDaemon/wiring');
    const vaultAdapter = this.app.vault.adapter;
    this.localDaemonGithub = createLocalDaemonGithubDelivery({
      broker: this.githubBroker,
      isEnabled: () => this.settings.githubConnectionEnabled !== false,
      getEmailOverride: () => this.settings.githubCommitEmail,
      vaultBasePath: () => (vaultAdapter instanceof FileSystemAdapter ? vaultAdapter.getBasePath() : null),
      log: (message) => debugLog(message),
    });
    this.githubHost = new GithubHostDelivery({
      broker: this.githubBroker,
      isEnabled: () => this.settings.githubConnectionEnabled !== false,
      getEmailOverride: () => this.settings.githubCommitEmail,
    });
    this.manager.githubEnvResolver = (cwd, baseEnv) => this.githubHost?.resolveEnv(cwd, baseEnv) ?? {};
    this.app.workspace.onLayoutReady(() => {
      this.githubHost?.start().catch((err) => console.error('[ClaudeThreads] GitHub connection start failed:', err));
    });
  }

  async onunload(): Promise<void> {
    setGitAuthProvider(undefined);
    // Delete the published GitHub token file immediately; never wait on the shutdown poll below.
    void this.githubHost?.stop();
    void this.localDaemonGithub?.stop();
    this.daemonPortForwarder?.close();
    // Revoke peer references before asynchronous shutdown begins. Obsidian does
    // not await plugin onunload hooks, so delaying this would leave a stale
    // generation callable while sessions are draining.
    this.revokePublicApi();
    this.webViewerFeedbackCleanup?.();
    this.webViewerFeedbackCleanup = null;

    // Stop scheduler timers FIRST, before anything else — including before the
    // graceful-shutdown wait below. Obsidian's Component.unload() does not await
    // onunload(), so a reload can construct a brand-new Scheduler (with its own
    // armed timers) while this instance is still stuck in the up-to-10s
    // gracefulShutdown wait. If we destroyed the old scheduler only after that
    // wait, both instances' timers would be live simultaneously and could each
    // independently fire the same due item. Destroying synchronously here closes
    // that race window immediately, regardless of how long thread shutdown takes.
    this.scheduler?.destroy();
    this.manager?.stopIdleReaper();
    // Same reasoning as the scheduler: every agent browser guest is a live
    // renderer process, and this must not wait for the gracefulShutdown poll
    // below. register() already covers the normal unload path; this is the
    // belt-and-braces call for teardown orders that reach onunload() first.
    // destroy() is idempotent, so running twice is free.
    this.agentBrowser?.destroy();
    this.googleWorkspaceMcp?.close();
    this.oauthMcpRegistry?.close();

    // ── Safe-reload guard ────────────────────────────────────────────────────
    // If any agent threads are actively running, interrupt them and wait up to
    // 10 seconds for clean shutdown before forcibly closing sessions.
    // Note: Obsidian's Component.unload() does not await onunload(), so this
    // best-effort wait runs on the microtask queue after Obsidian's own cleanup
    // starts — but sessions receive their interrupt signal synchronously before
    // that, giving them maximum time to shut down cleanly.
    if (this.manager) {
      // A running REMOTE turn is not interrupted by a reload: gracefulShutdown() detaches from it and
      // it keeps running on the daemon, so it neither needs the wait nor the notice.
      const runningThreads = this.manager.getRunningThreads().filter((t) => !t.remote);
      if (runningThreads.length > 0) {
        const names = runningThreads.map((t) => `"${t.title}"`).join(', ');
        const s = runningThreads.length === 1 ? '' : 's';
        new Notice(
          `Agent Threads: interrupting ${runningThreads.length} active thread${s} (${names}). Waiting up to 10 s for clean shutdown…`,
          12_000,
        );
        console.warn(`[ClaudeThreads] Plugin unloading with ${runningThreads.length} active thread${s}: ${names}`);
        const { timedOut } = await this.manager.gracefulShutdown(10_000);
        if (timedOut) {
          console.warn('[ClaudeThreads] Graceful shutdown timed out — forcing session close.');
          new Notice('Agent Threads: some threads did not stop in time and were force-closed.', 6_000);
        }
      }
    }

    this.relayClient?.disconnect();
    this.wakeLock?.destroy();
    this.statusLine?.stop();
    this.gitDiff?.stop();
    this.documentWatch?.stop();
    telemetry.dispose();
    this.manager?.destroy();
    this.daemonRegistry?.disposeAll();

    // Note: pending ScheduleWakeup entries are now durable Scheduler items
    // (schedule.type 'once', origin 'wakeup') persisted to disk — they must
    // NOT be cancelled/deleted here. this.scheduler.destroy() above already
    // stopped their in-memory timers; the items themselves stay on disk so
    // the next onload() rearms them (or catches them up immediately if their
    // fireAt already passed while the plugin was unloaded/reloaded/asleep).
    // Deleting them here would silently drop wake-ups on every plugin
    // reload — exactly the bug this durability fix removes.

    // Cancel background task poll timers.
    for (const id of this.pendingBgTaskTimers.values()) {
      window.clearTimeout(id);
    }
    this.pendingBgTaskTimers.clear();

    // Persist thread state to data.json
    await this.saveSettings();

    // Also flush all non-archived threads to vault notes so crash recovery
    // always sees fresh content.  The per-event saves (on 'done') are
    // fire-and-forget and may not complete before the plugin unloads; this
    // catch-all guarantees vault notes are consistent with data.json.
    if (this.persistence && this.settings.saveThreadsToVault && this.manager) {
      const threads = this.manager.getThreads().filter((t) => t.status !== 'archived');
      await Promise.all(threads.map((t) => this.persistence!.saveThread(t).catch(console.error)));
    }
  }

  initializePublicApi(): void {
    this.revokePublicApi();
    const lifecycle = createPublicThreadLifecycle({
      getThreads: () => this.manager.getThreads(),
      isRunning: id => this.manager.isRunning(id),
      getOrchestratorContext: () => ({ portfolioThreadId: this.settings.orchestratorThreadId, projects: this.manager.getProjects() }),
      confirm: spec => promptConfirm(this.app, spec),
      cancelWakeups: async id => {
        const wakeups = this.scheduler.listItems().filter(item => item.origin === 'wakeup' && item.targetThreadId === id);
        for (const item of wakeups) await this.scheduler.deleteItem(item.id);
        if (wakeups.length) this.manager.notifyWakeupChanged(id);
      },
      archiveThread: (id, assertSafe) => this.archiveThreadById(id, false, assertSafe),
      saveSettings: () => this.saveSettings(),
      notifyReviewed: id => this.manager.notifyReviewedChanged(id),
    });
    const service = createClaudeThreadsApiV1({
      getThreads: () => this.manager.getThreads(),
      getThread: (id) => this.manager.getThread(id),
      isRunning: (id) => this.manager.isRunning(id),
      createThread: async (input: CreateThreadInput) => {
        await this.manager.assertLaunchAllowedNow({ kind: 'machine' }, input.agentHarness ?? this.settings.agentHarness ?? 'claude');
        const project = input.projectId ? this.manager.getProject(input.projectId) : undefined;
        if (input.projectId && !project) throw new Error(`Project not found: ${input.projectId}`);
        const cwd = input.cwd ?? (project ? this.manager.getProjectCwd(project) : this.getEffectiveCwd());
        const thread = this.manager.createThread(input.title?.trim() || 'New Thread', cwd, project?.id, input.agentHarness, {
          origin: input.origin, externalJobId: input.externalJobId, ephemeral: input.ephemeral, background: input.background,
        });
        await this.saveSettings();
        return thread;
      },
      beginProvisionalThread: (input: CreateThreadInput) => this.beginPublicProvisionalThread(input),
      sendMessage: (id, prompt) => this.manager.sendMessage(id, prompt),
      interruptThread: (id) => this.manager.interrupt(id),
      getTraceMetadata: (id) => this.manager.getRawLogTraceMetadata(id),
      readTraceChunk: (id, options) => this.manager.readRawLogTraceChunk(id, options),
      getRegisteredSkillNames: async () => {
        const { listInstalledSkills } = require('./skillManager') as typeof import('./skillManager');
        return (await listInstalledSkills(this.settings.skillSources ?? [])).map(skill => skill.name);
      },
      getRedactionSecrets: () => this.collectSecretValues(),
      getPublicState: () => this.settings.publicApiState,
      savePublicState: async (state) => { this.settings.publicApiState = state; await this.saveSettings(); },
      runConstrainedQuery: createConstrainedQueryRunner(() => this.settings, undefined, () => this.manager.secretEnvResolver?.() ?? {}, () => this.assertClaudeMayRunOnThisComputer()),
      openThread: (id) => this.openThreadInChatView(id),
      archiveThread: lifecycle.archive,
      markThreadReviewed: lifecycle.markReviewed,
      subscribe: (listener) => this.manager.subscribe(listener),
      listOrchestrators: () => this.listPublicOrchestrators(),
      resolveOrchestrator: (target) => this.resolvePublicOrchestrator(target),
      ensureOrchestrator: (target) => this.ensurePublicOrchestrator(target),
      setOrchestratorEnabled: (target, enabled) => this.setPublicOrchestratorEnabled(target, enabled),
      peerSkills: this.manager.peerSkills,
      triggerHostEvent: (name, payload) => {
        const workspace = this.app.workspace as unknown as { trigger(event: string, payload: unknown): void };
        workspace.trigger(name, payload);
      },
      // Peer-plugin calls have no calling thread or scheduled-item concept, so
      // "interactive" here is just "is the plugin still loaded" — never gated on
      // thread state the way the agent-tool path is. The confirmation modal (or,
      // for oauth, the OAuthMcpRegistry consent flow) is still always shown;
      // see registerExternalMcpServer.
      registerMcpServer: (input) => this.registerExternalMcpServer(input, this.mcpRegistrationAvailable),
      requestSecret: (secretName, reason, force) => this.requestSecretFromUser(secretName, reason, force),
      hasSecret: (name) => !!this.app.secretStorage.getSecret(secretStorageKey(name)),
      artifactProviders: this.artifactProviders,
      messageContentProviders: this.messageContentProviders,
      agentTools: this.agentTools,
      helpProviders: this.helpProviders,
      slashCommands: this.slashCommands,
      getDefaultPermissionMode: (harness) => resolveDefaultPermissionMode(this.settings, harness),
      artifactStore: createArtifactStore({
        vaultRoot: () => this.manager.vaultRoot,
        getThread: (id) => this.manager.getThread(id),
        saveSettings: () => this.saveSettings(),
        visibleRoot: () => this.settings.visibleArtifactRoot,
        // Delegating to the view is what keeps a peer's invokeAction and a
        // user's card click on one code path. Absent view ⇒ error result.
        invokeAction: (threadId, artifactId, actionId) => this.getView()?.invokeArtifactAction(threadId, artifactId, actionId),
        onChanged: () => this.getView()?.refreshArtifactCard(),
      }),
    });
    this.publicApiService = service;
    this.api = Object.freeze({ v1: service.api });
    service.start();
  }

  /**
   * Creates a reversible public-API thread while keeping deletion and view
   * selection repair private to the host. The peer owns the work performed
   * between begin and commit; this host handle owns only lifecycle rollback.
   */
  private async beginPublicProvisionalThread(input: CreateThreadInput) {
    await this.manager.assertLaunchAllowedNow({ kind: 'machine' }, input.agentHarness ?? this.settings.agentHarness ?? 'claude');
    const project = input.projectId ? this.manager.getProject(input.projectId) : undefined;
    if (input.projectId && !project) throw new Error(`Project not found: ${input.projectId}`);
    const previousActiveThreadId = this.getActiveThreadId();
    const cwd = input.cwd ?? (project ? this.manager.getProjectCwd(project) : this.getEffectiveCwd());
    const thread = this.manager.createThread(input.title?.trim() || 'New Thread', cwd, project?.id, input.agentHarness, {
      origin: input.origin, externalJobId: input.externalJobId, ephemeral: input.ephemeral, background: input.background,
    });
    try {
      await this.saveSettings();
    } catch (error) {
      this.manager.deleteThread(thread.id);
      await this.getView()?.restoreThreadSelection(previousActiveThreadId);
      throw error;
    }
    let settled = false;
    return {
      thread,
      commit: async () => {
        if (settled) return;
        await this.saveSettings();
        settled = true;
      },
      rollback: async () => {
        if (settled) return;
        this.manager.deleteThread(thread.id);
        await this.getView()?.restoreThreadSelection(previousActiveThreadId);
        await this.manager.artifactCleanupSettled;
        await this.saveSettings();
        settled = true;
      },
    };
  }

  revokePublicApi(): void {
    this.publicApiService?.stop();
    this.publicApiService = undefined;
  }

  private listPublicOrchestrators(): OrchestratorSnapshot[] {
    const result: OrchestratorSnapshot[] = [];
    const portfolioId = this.settings.orchestratorThreadId;
    const portfolio = portfolioId ? this.manager.getThread(portfolioId) : undefined;
    if (portfolio) result.push({ id: 'portfolio', kind: 'portfolio', threadId: portfolio.id, title: portfolio.title, enabled: true });
    for (const project of this.manager.getProjects()) {
      const thread = project.orchestratorThreadId ? this.manager.getThread(project.orchestratorThreadId) : undefined;
      if (thread) result.push({ id: `project:${project.id}`, kind: 'project', projectId: project.id, threadId: thread.id, title: thread.title, enabled: project.orchestratorEnabled !== false });
      // A disabled Project has no thread (archiving clears it). List it anyway so a peer can tell
      // "disabled" from "never created / creation failed" (absent while the Project exists).
      else if (project.orchestratorEnabled === false) result.push({ id: `project:${project.id}`, kind: 'project', projectId: project.id, threadId: '', title: `${project.name} orchestrator`, enabled: false });
    }
    return result;
  }

  /** True while a peer plugin (Threads Orchestrator) has registered the thread-orchestrator skill, i.e. owns orchestrator lifecycle. */
  isOrchestratorManagedByPlugin(): boolean {
    return this.manager.peerSkills.list().some(skill => skill.name === 'thread-orchestrator');
  }

  private publicOrchestratorSnapshot(id: string): OrchestratorSnapshot | null {
    if (id === 'portfolio') {
      const portfolio = this.settings.orchestratorThreadId ? this.manager.getThread(this.settings.orchestratorThreadId) : undefined;
      return portfolio ? { id: 'portfolio', kind: 'portfolio', threadId: portfolio.id, title: portfolio.title, enabled: true } : null;
    }
    const projectId = id.startsWith('project:') ? id.slice('project:'.length) : '';
    const project = projectId ? this.manager.getProject(projectId) : undefined;
    if (!project) return null;
    const thread = project.orchestratorThreadId ? this.manager.getThread(project.orchestratorThreadId) : undefined;
    return thread
      ? { id, kind: 'project', projectId, threadId: thread.id, title: thread.title, enabled: project.orchestratorEnabled !== false }
      : { id, kind: 'project', projectId, threadId: '', title: `${project.name} orchestrator`, enabled: project.orchestratorEnabled !== false };
  }

  /** An ensure must never report an enabled-looking orchestrator without a thread (creation failed, or setEnabled(false) interleaved). */
  private requireLiveSnapshot(id: string): OrchestratorSnapshot {
    const snapshot = this.publicOrchestratorSnapshot(id);
    if (!snapshot || !snapshot.threadId || !snapshot.enabled) {
      throw new ClaudeThreadsApiError('ORCHESTRATOR_NOT_FOUND', `Orchestrator could not be created or was disabled concurrently: ${id}`);
    }
    return snapshot;
  }

  /** Explicit create + designate (idempotent). Returns null for an unknown Project. Never opens a chat view. */
  async ensurePublicOrchestrator(target: OrchestratorTarget): Promise<OrchestratorSnapshot | null> {
    if (target.id === 'portfolio') {
      await this.ensureOrchestratorThread(false);
      return this.requireLiveSnapshot('portfolio');
    }
    if (!target.id.startsWith('project:')) return null;
    const projectId = target.id.slice('project:'.length);
    const project = projectId ? this.manager.getProject(projectId) : undefined;
    if (!project) return null;
    if (project.orchestratorEnabled === false) {
      this.manager.updateProject(projectId, { orchestratorEnabled: true });
      await this.saveSettings();
    }
    await this.ensureProjectOrchestratorThread(projectId, false);
    return this.requireLiveSnapshot(target.id);
  }

  /** Project orchestrators only. Disabling keeps the thread and its reference; enabling is ensure. */
  async setPublicOrchestratorEnabled(target: OrchestratorTarget, enabled: boolean): Promise<OrchestratorSnapshot | null> {
    if (enabled) return this.ensurePublicOrchestrator(target);
    if (!target.id.startsWith('project:')) return null;
    const projectId = target.id.slice('project:'.length);
    const project = projectId ? this.manager.getProject(projectId) : undefined;
    if (!project) return null;
    if (project.orchestratorEnabled !== false) {
      this.manager.updateProject(projectId, { orchestratorEnabled: false });
      await this.saveSettings();
    }
    return this.publicOrchestratorSnapshot(target.id);
  }

  private async resolvePublicOrchestrator(target: OrchestratorTarget): Promise<string | null> {
    if (target.id === 'portfolio') {
      return (await this.ensurePublicOrchestrator(target))?.threadId || null;
    }
    if (!target.id.startsWith('project:')) return null;
    const projectId = target.id.slice('project:'.length);
    const project = projectId ? this.manager.getProject(projectId) : undefined;
    if (!project) return null;
    // Refuse before creating anything: dispatch never re-enables a Project whose orchestrator is switched off.
    if (project.orchestratorEnabled === false) return null;
    return (await this.ensureProjectOrchestratorThread(projectId, false)) ?? null;
  }

  // ── Auto-archive idle threads ────────────────────────────────────────────────

  /**
   * The single archive eviction path, shared by the manual `archiveThread` MCP
   * handler and the automatic idle sweep so there is exactly one implementation.
   * Writes the thread to its markdown note (when vault persistence is on), then
   * removes it from the live thread map so it stops being serialized into
   * data.json. Does NOT call saveSettings. Each caller persists once (the sweep
   * saves once after its whole loop rather than per thread).
   */
  async archiveThreadById(id: string, onlyIfHasMessages = false, assertSafe?: () => void): Promise<void> {
    assertSafe?.();
    const thread = this.manager.getThread(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const originalSnapshot = { ...thread };
    const wasPortfolio = this.settings.orchestratorThreadId === id;
    const project = this.manager.getProjects().find(candidate => candidate.orchestratorThreadId === id);
    const priorProjectEnabled = project?.orchestratorEnabled;
    if (project) {
      // This must happen before vault persistence: that write is asynchronous,
      // and a completion notification may otherwise recreate the orchestrator.
      this.manager.updateProject(project.id, { orchestratorEnabled: false, orchestratorThreadId: undefined });
    }
    const shouldPersist = !onlyIfHasMessages || thread.messages.some(message => message.role !== 'compact' && message.role !== 'notice');
    const persistedArchive = shouldPersist && !thread.private && this.settings.saveThreadsToVault && this.persistence;
    if (persistedArchive) {
      try {
        await this.persistence!.saveThread({ ...originalSnapshot, status: 'archived' });
      } catch (error) {
        if (project) this.manager.updateProject(project.id, { orchestratorEnabled: priorProjectEnabled ?? true, orchestratorThreadId: id });
        throw error;
      }
    }
    let retired = false;
    try {
      assertSafe?.();
      await this.retireOrchestratorThread(id, project ? { projectId: project.id, priorEnabled: priorProjectEnabled ?? true } : undefined);
      retired = true;
      assertSafe?.();
    } catch (error) {
      if (!retired && project) this.manager.updateProject(project.id, { orchestratorEnabled: priorProjectEnabled ?? true, orchestratorThreadId: id });
      if (persistedArchive) await this.persistence!.saveThread(originalSnapshot).catch(rollbackError => {
        console.error('[ClaudeThreads] Failed to restore live thread note after orchestrator retirement failure:', rollbackError);
      });
      if (retired && (project || wasPortfolio)) {
        throw new Error(`Archive stopped after orchestrator retirement; the thread remains live. ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
    // Archive keeps artifact storage: the recovery sidecar restores records, not files.
    this.manager.deleteThread(id, { artifactStorage: 'keep' });
  }

  /** Archived threads still on disk (vault notes) that are not live in memory. Empty when vault persistence is off. */
  async loadArchivedThreads(): Promise<Thread[]> {
    if (!this.persistence) return [];
    const all = await this.persistence.loadAllThreads();
    return all.filter(thread => thread.status === 'archived' && !this.manager.getThread(thread.id));
  }

  /**
   * Brings an archived thread back to life: the inverse of archiveThreadById.
   * updatedAt is bumped so the idle auto-archive sweep does not immediately
   * re-archive it.
   */
  async restoreArchivedThread(archived: Thread): Promise<void> {
    if (!this.manager.getThread(archived.id)) {
      const restored: Thread = { ...archived, status: 'waiting', updatedAt: Date.now() };
      this.manager.loadThreads([restored], true);
      if (!restored.private && this.settings.saveThreadsToVault) {
        await this.persistence?.saveThread(restored).catch(console.error);
      }
      await this.saveSettings();
    }
    await this.openThreadInChatView(archived.id);
  }

  async retireOrchestratorThread(
    threadId: string,
    prepared?: { projectId: string; priorEnabled: boolean },
  ): Promise<void> {
    const project = prepared
      ? this.manager.getProject(prepared.projectId)
      : this.manager.getProjects().find(candidate => candidate.orchestratorThreadId === threadId);
    const isPortfolio = this.settings.orchestratorThreadId === threadId;
    if (!project && !isPortfolio) return;
    const wasProjectEnabled = prepared?.priorEnabled ?? project?.orchestratorEnabled;
    if (project && !prepared) {
      // Disable synchronously so nothing can recreate this orchestrator while cleanup awaits.
      this.manager.updateProject(project.id, { orchestratorEnabled: false, orchestratorThreadId: undefined });
    }
    try {
      if (!project) this.settings.orchestratorThreadId = undefined;
      await this.saveSettings();
    } catch (error) {
      if (project) this.manager.updateProject(project.id, { orchestratorEnabled: wasProjectEnabled ?? true, orchestratorThreadId: threadId });
      else this.settings.orchestratorThreadId = threadId;
      throw error;
    }
  }

  /**
   * Archive threads that have sat idle in the `waiting` state past
   * `autoArchiveIdleDays`. Reuses `archiveThreadById` (the manual-archive path)
   * so archived threads are written to their note with images embedded and then
   * evicted from data.json. Runs once at startup and on a 6-hour interval.
   *
   * No-ops on mobile (no `manager`) or when the setting is `0`/falsy. Selection
   * is delegated to the pure predicate in autoArchive.ts, which also excludes the
   * orchestrator thread and any thread with a pending plan/question.
   */
  async sweepIdleThreads(): Promise<void> {
    if (!this.manager) return;
    const days = this.settings.autoArchiveIdleDays;
    if (!days || days <= 0) return;

    const candidates = selectIdleThreadsForArchive(this.manager.getThreads(), {
      autoArchiveIdleDays: days,
      now: Date.now(),
      orchestratorThreadId: this.settings.orchestratorThreadId,
      orchestratorThreadIds: [this.settings.orchestratorThreadId, ...this.manager.getProjects().map(project => project.orchestratorThreadId)].filter((id): id is string => !!id),
    });
    if (candidates.length === 0) return;

    let archived = 0;
    for (const thread of candidates) {
      try {
        await this.archiveThreadById(thread.id);
        archived++;
      } catch (err) {
        console.error(`[ClaudeThreads] Auto-archive failed for thread ${thread.id}:`, err);
      }
    }
    if (archived > 0) {
      console.log(`[ClaudeThreads] Auto-archived ${archived} idle thread(s) (idle > ${days}d)`);
      await this.saveSettings();
    }
  }

  // ── Background task monitoring ───────────────────────────────────────────────

  /**
   * Schedule a poll for pending background tasks. Fires after BG_TASK_POLL_INTERVAL_MS,
   * then resumes the thread with a lightweight monitor prompt that asks Claude to check
   * task status via TaskOutput/Monitor and report or re-schedule as needed.
   *
   * Only one timer is active per thread at a time. If a timer already exists it is
   * cancelled before the new one is registered.
   */
  private scheduleBgTaskPoll(threadId: string, tasks: import('./types').PendingBackgroundTask[]): void {
    this.cancelBgTaskPoll(threadId);

    // Filter to tasks that haven't exceeded the poll limit.
    const activeTasks = tasks.filter(t => t.pollCount < ClaudeThreadsPlugin.BG_TASK_MAX_POLLS);
    if (activeTasks.length === 0) {
      console.warn(`[ClaudeThreads] Background task polling gave up for thread ${threadId} after ${ClaudeThreadsPlugin.BG_TASK_MAX_POLLS} attempts`);
      new Notice(
        `Background task check timed out after ${ClaudeThreadsPlugin.BG_TASK_MAX_POLLS} attempts. Resume the thread manually to check status.`,
        10_000,
      );
      this.manager.clearAllPendingBackgroundTasks(threadId);
      this.saveSettings().catch(console.error);
      return;
    }

    const elapsed = (taskMs: number) => {
      const secs = Math.round((Date.now() - taskMs) / 1000);
      return secs < 60 ? `${secs}s` : `${Math.round(secs / 60)}m`;
    };
    const taskList = activeTasks
      .map(t => `- ${t.description} (running for ${elapsed(t.startedAt)})`)
      .join('\n');
    const pollPrompt =
      `[Background Monitor] The following background task(s) were started in this session and ` +
      `may still be running:\n${taskList}\n\n` +
      `Please check each task's status using TaskOutput or Monitor. ` +
      `If a task has completed or failed, report the result. ` +
      `If tasks are still running, use ScheduleWakeup to check again in 30 seconds.`;

    const id = window.setTimeout(async () => {
      this.pendingBgTaskTimers.delete(threadId);
      try {
        if (!this.manager.getThread(threadId)) {
          debugLog(`[ClaudeThreads] Bg task poll skipped — thread ${threadId} no longer exists`);
          return;
        }
        this.manager.incrementPendingTaskPollCount(threadId);
        await this.manager.sendMessage(threadId, pollPrompt);
      } catch (err) {
        console.error(`[ClaudeThreads] Background task poll failed for thread ${threadId}:`, err);
      }
    }, ClaudeThreadsPlugin.BG_TASK_POLL_INTERVAL_MS) as unknown as number;

    this.pendingBgTaskTimers.set(threadId, id);
    debugLog(
      `[ClaudeThreads] Background task poll scheduled for thread ${threadId} ` +
      `in ${ClaudeThreadsPlugin.BG_TASK_POLL_INTERVAL_MS / 1000}s (${activeTasks.length} task(s))`,
    );
  }

  private cancelBgTaskPoll(threadId: string): void {
    const id = this.pendingBgTaskTimers.get(threadId);
    if (id !== undefined) {
      window.clearTimeout(id);
      this.pendingBgTaskTimers.delete(threadId);
    }
  }

  /** Last `claude --version` probe. In-memory only; re-probed on startup and when the binary path changes. */
  claudeCliInfo: CliInfo | undefined;
  private claudeCliProbe: { path: string; promise: Promise<void> } | undefined;

  /**
   * Probes the configured claude binary (desktop only). Never throws.
   */
  refreshClaudeCliInfo(): Promise<void> {
    const path = this.settings.claudeBinaryPath;
    if (Platform.isMobile || !path) {
      this.claudeCliInfo = undefined;
      return Promise.resolve();
    }
    if (this.claudeCliInfo?.binaryPath === path) return Promise.resolve();
    if (this.claudeCliProbe?.path === path) return this.claudeCliProbe.promise;
    const promise = checkClaudeCli(path, createDefaultCliProbeDeps())
      .then((info) => { if (this.settings.claudeBinaryPath === path) this.claudeCliInfo = info; })
      .catch(() => { /* checkClaudeCli does not throw; defensive */ })
      .finally(() => { if (this.claudeCliProbe?.promise === promise) this.claudeCliProbe = undefined; });
    this.claudeCliProbe = { path, promise };
    return promise;
  }

    /** Problems to surface in Settings and the model menu; empty when healthy or not applicable. */
  getClaudeCliProblems(): CliProblem[] {
    if (Platform.isMobile) return [];
    const info = this.claudeCliInfo?.binaryPath === this.settings.claudeBinaryPath ? this.claudeCliInfo : undefined;
    const missing = findMissingKnownModels(this.discoveredModelsByHarness.claude, CLAUDE_FAMILY_ALIASES.map((a) => a.family));
    return describeCliProblems(info, missing);
  }

  /**
   * Records discovered models for `harness` in memory and persists them under
   * `settings.discoveredModelsCache` when the catalog actually changed.
   */
  recordDiscoveredModels(
    harness: AgentHarness,
    models: ReadonlyArray<{ value?: unknown; displayName?: unknown; description?: unknown; resolvedModel?: unknown }>,
    mode: 'merge' | 'replace' = 'merge',
  ): boolean {
    const current = this.discoveredModelsByHarness[harness] ?? [];
    const { entries, changed } = updateCatalogEntries(current as unknown as CachedHarnessModel[], models, mode);
    if (!changed && current.length === entries.length) return false;
    const sdkShaped = entries.map((m) => ({
      value: m.value,
      displayName: m.displayName,
      description: m.description ?? '',
      ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
    })) as import('@anthropic-ai/claude-agent-sdk').ModelInfo[];
    this.discoveredModelsByHarness[harness] = sdkShaped;
    if (harness === 'claude') this.discoveredModels = [...sdkShaped];
    this.settings.discoveredModelsCache = {
      ...(this.settings.discoveredModelsCache ?? {}),
      [harness]: entries,
    };
    if (changed) void this.saveSettings().catch(console.error);
    return changed;
  }

  /**
   * Probes the local CLI for `harness` on demand (Settings → Agent → "Refresh models")
   * and replaces its cached model catalog. Desktop-only.
   */
  async refreshHarnessModels(harness: AgentHarness): Promise<CachedHarnessModel[]> {
    if (Platform.isMobile) return [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { probeHarnessModels } = require('./harnessModelProbe') as typeof import('./harnessModelProbe');
    const adapter = this.app.vault.adapter;
    const hasLocalDaemon = (this.settings.remoteDaemons ?? []).some((d) => d.managed === 'local-container');
    let models: CachedHarnessModel[] = [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { CONTAINER_PROBE_HARNESSES, containerProbeDeps } = require('./localDaemon/modelProbe') as typeof import('./localDaemon/modelProbe');
    if (hasLocalDaemon && adapter instanceof FileSystemAdapter && (CONTAINER_PROBE_HARNESSES as readonly string[]).includes(harness)) {
      // Container-only setups have no host CLI: ask the copy baked into the local daemon image first.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { containerNameFor } = require('./localDaemon/spec') as typeof import('./localDaemon/spec');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { runnerEnv } = require('./containerCli') as typeof import('./containerCli');
      try {
        models = await probeHarnessModels(harness, this.settings, this.getEffectiveCwd(), containerProbeDeps(containerNameFor(adapter.getBasePath()), runnerEnv()));
      } catch (err) {
        debugLog(`[Agent Threads] container model probe for ${harness} failed: ${err instanceof Error ? err.message : String(err)}`);
        try {
          models = await probeHarnessModels(harness, this.settings, this.getEffectiveCwd());
        } catch {
          throw new Error(`Could not read models from the local daemon container (${err instanceof Error ? err.message : String(err)}). Start the daemon (open a thread that runs on it) and try again.`);
        }
      }
    } else {
      models = await probeHarnessModels(harness, this.settings, this.getEffectiveCwd());
    }
    if (models.length > 0) {
      this.recordDiscoveredModels(harness, models, 'replace');
    }
    return models;
  }

  private detectClaudeBinary(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (this.settings.claudeBinaryPath && fs.existsSync(this.settings.claudeBinaryPath)) {
      return;
    }
    const candidates = [
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      `${process.env.HOME}/.local/bin/claude`,
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        this.settings.claudeBinaryPath = p;
        return;
      }
    }
    console.warn('[Agent Threads] claude binary not found, using "claude" from PATH');
    this.settings.claudeBinaryPath = 'claude';
  }

  private detectOpenCodeBinary(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (this.settings.opencodeBinaryPath && fs.existsSync(this.settings.opencodeBinaryPath)) return;
    // A customized value that is not a path (e.g. a PATH-resolved name) is respected.
    if (this.settings.opencodeBinaryPath && this.settings.opencodeBinaryPath !== 'opencode') return;
    for (const candidate of [
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      `${process.env.HOME}/.opencode/bin/opencode`,
      `${process.env.HOME}/.local/bin/opencode`,
    ]) {
      if (fs.existsSync(candidate)) {
        this.settings.opencodeBinaryPath = candidate;
        return;
      }
    }
    // `opencode` on PATH is the CLI's documented invocation.
    this.settings.opencodeBinaryPath = 'opencode';
  }

  private detectAntigravityBinary(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (this.settings.antigravityBinaryPath && fs.existsSync(this.settings.antigravityBinaryPath)) return;
    // A customized value that is not a path (e.g. a PATH-resolved name) is respected.
    if (this.settings.antigravityBinaryPath && this.settings.antigravityBinaryPath !== 'agy') return;
    for (const candidate of [
      `${process.env.HOME}/.local/bin/agy`,
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      `${process.env.HOME}/.antigravity/bin/agy`,
    ]) {
      if (fs.existsSync(candidate)) {
        this.settings.antigravityBinaryPath = candidate;
        return;
      }
    }
    // `agy` on PATH is the CLI's documented invocation.
    this.settings.antigravityBinaryPath = 'agy';
  }

  private detectCodexBinary(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (this.settings.codexBinaryPath && fs.existsSync(this.settings.codexBinaryPath)) return;
    for (const candidate of [
      '/Applications/ChatGPT.app/Contents/Resources/codex',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      `${process.env.HOME}/.local/bin/codex`,
    ]) {
      if (fs.existsSync(candidate)) {
        this.settings.codexBinaryPath = candidate;
        return;
      }
    }
    // `codex` on PATH is the CLI's documented/default invocation.
    this.settings.codexBinaryPath = 'codex';
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | undefined;
    if (this.isConversationFirst()) {
      // Loaded lazily with the desktop view modules; mobile never reaches here.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const {
        activateConversationFirstChat,
        planConversationFirstChat,
      } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
      const plan = planConversationFirstChat(workspace.getLeavesOfType(VIEW_TYPE));
      leaf = await activateConversationFirstChat(
        plan,
        () => workspace.getLeaf('tab'),
        VIEW_TYPE,
      );
    } else {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { planClassicChat } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
      const chatLeaves = workspace.getLeavesOfType(VIEW_TYPE);
      const plan = planClassicChat(chatLeaves);
      leaf = plan.keep ?? undefined;
      if (leaf) {
        for (const duplicate of plan.detach) duplicate.detach();
      } else if (chatLeaves.length > 0) {
        const { activateChatPlacement } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
        leaf = await activateChatPlacement(plan, () => workspace.getRightLeaf(true), VIEW_TYPE, 'classic');
      } else {
        leaf = workspace.getRightLeaf(false) as WorkspaceLeaf;
        await leaf.setViewState({ type: VIEW_TYPE, active: true, state: { conversationPlacement: 'classic' } });
      }
    }
    workspace.revealLeaf(leaf);
  }

  isConversationFirst(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isConversationFirstPlacement } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
    return isConversationFirstPlacement(this.settings.threadViewPlacement, Platform.isMobile);
  }

  /**
   * Stored secret values, for redaction and for refusing to type a credential
   * into a web page. Synchronous because `secretStorage.getSecret` is.
   */
  collectSecretValues(): string[] {
    return [
      ...(this.settings.secretEnvKeys ?? []).map((name) => this.app.secretStorage.getSecret(secretStorageKey(name))),
      ...Object.entries(parseExtraEnv(effectiveExtraEnv(this.settings)))
        .filter(([name]) => /(?:token|secret|key|password)/i.test(name))
        .map(([, value]) => value),
    ].filter((value): value is string => Boolean(value));
  }

  /**
   * Per-thread handle on the agent browser.
   *
   * Built fresh for each MCP session rather than cached on the plugin: element
   * refs belong to a page and a snapshot generation, so a restarted session
   * starting without them is correct — it forces a fresh snapshot instead of
   * letting the agent act on refs whose page may have changed underneath it.
   */
  private createThreadBrowser(threadId: string): import('./agentBrowser/ThreadBrowser').ThreadBrowser | undefined {
    if (!this.agentBrowser) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ThreadBrowser } = require('./agentBrowser/ThreadBrowser') as typeof import('./agentBrowser/ThreadBrowser');
    return new ThreadBrowser({
      threadId,
      pool: this.agentBrowser,
      getSecrets: () => this.collectSecretValues(),
      // A thread on the managed local daemon: `localhost` means the container, so forward it (localDaemon/portForward.ts).
      resolveUrl: (url) => this.resolveDaemonLoopbackUrl(threadId, url),
      // Read lazily so toggling the setting applies to the next browser_eval call.
      isEvalEnabled: () => this.settings.enableAgentBrowserEval ?? false,
      getUrlPolicy: () => ({ allowPrivateNetwork: this.settings.agentBrowserAllowPrivateNetwork ?? false }),
      // Only reached when the pool is capable, i.e. desktop, where fs exists.
      saveSink: this.saveSinkModule().createFsSaveSink(),
      // Only when the host has the handoff UI (Geode popup bridge present); otherwise the tool is not offered.
      requestHandoff: this.loginHandoff?.available ? (reason) => this.loginHandoff!.requestTakeover(threadId, reason) : undefined,
    });
  }

  /** Lazy, like ThreadBrowser: the sink module reaches for `fs`, which mobile lacks. */
  private saveSinkModule(): typeof import('./agentBrowser/agentBrowserSaveSink') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('./agentBrowser/agentBrowserSaveSink') as typeof import('./agentBrowser/agentBrowserSaveSink');
  }

  async activateAgentView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(AGENT_VIEW_TYPE)[0];
    if (!leaf) {
      // Conversations list lives in the left sidebar so the default layout
      // needs no right-hand panels.
      leaf = workspace.getLeftLeaf(false) as WorkspaceLeaf;
      await leaf.setViewState({ type: AGENT_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async activateKanbanView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(KANBAN_VIEW_TYPE)[0];
    if (!leaf) {
      // Open kanban as a new tab in the main area (it's a wide board)
      leaf = workspace.getLeaf('tab') as WorkspaceLeaf;
      await leaf.setViewState({ type: KANBAN_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async activateSkillsView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(SKILLS_VIEW_TYPE)[0];
    if (!leaf) {
      // In conversation-first mode the main area holds the conversation, so
      // route to the left sidebar like activateAgentView(). In classic mode
      // the main area is free for editing, so a tab still makes sense.
      leaf = (this.isConversationFirst() ? workspace.getLeftLeaf(false) : workspace.getLeaf('tab')) as WorkspaceLeaf;
      await leaf.setViewState({ type: SKILLS_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  /**
   * Show the agent browser preview as a main-area tab.
   *
   * It used to live in the right sidebar, which is far too small to sign in
   * through (login handoff needs to click and type into a real page). A pane
   * still sitting in a sidebar from an earlier version is moved out.
   */
  async activateAgentBrowserView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(AGENT_BROWSER_VIEW_TYPE)[0];
    if (leaf && leaf.getRoot() !== workspace.rootSplit) {
      leaf.detach();
      leaf = undefined as unknown as WorkspaceLeaf;
    }
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: AGENT_BROWSER_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async openThreadInChatView(threadId: string): Promise<void> {
    await this.activateView();
    const view = this.getView();
    await view?.focusThread(threadId);
  }

  /** Opens a thread and prefills its composer (used by the board's proposed-reply Edit). */
  async openThreadWithPrefill(threadId: string, text: string): Promise<void> {
    await this.openThreadInChatView(threadId);
    this.getView()?.prefillComposer(text);
  }

  async openAgentTeamInChatView(threadId: string): Promise<void> {
    await this.openThreadInChatView(threadId);
    this.getView()?.openAgentTeamPicker();
  }

  /**
   * Creates the Portfolio orchestrator thread if none is set yet (or if the stored one no longer
   * exists) and, unless `open` is false, opens it. Wake-up and heartbeat scheduling belong to the
   * Threads Orchestrator plugin; core only owns the thread and its id.
   */
  async ensureOrchestratorThread(open = true): Promise<void> {
    let threadId = this.settings.orchestratorThreadId;
    if (!threadId || !this.manager.getThread(threadId)) {
      const thread = this.manager.createThread('Portfolio Orchestrator', this.getEffectiveCwd());
      threadId = thread.id;
      this.settings.orchestratorThreadId = threadId;
      await this.saveSettings();
    }
    if (open) await this.openThreadInChatView(threadId);
  }

  async ensureProjectOrchestratorThread(
    projectId: string,
    open = true,
    isCurrent: () => boolean = () => true,
  ): Promise<string | undefined> {
    const project = this.manager.getProject(projectId);
    if (!project) return undefined;
    if (open && project.orchestratorEnabled === false) {
      this.manager.updateProject(projectId, { orchestratorEnabled: true });
      await this.saveSettings();
    } else if (!open && project.orchestratorEnabled === false) {
      return undefined;
    }
    if (!isCurrent()) return undefined;
    let threadId = project.orchestratorThreadId;
    if (!threadId || !this.manager.getThread(threadId)?.projectId || this.manager.getThread(threadId)?.projectId !== projectId) {
      const thread = this.manager.createThread(
        `${project.name} Orchestrator`,
        this.manager.getProjectCwd(project),
        projectId,
        this.settings.agentHarness,
      );
      threadId = thread.id;
      this.manager.updateProject(projectId, { orchestratorThreadId: threadId });
      await this.saveSettings();
      if (!isCurrent()) return undefined;
    }
    if (open) await this.openThreadInChatView(threadId);
    return threadId;
  }

  /**
   * True when "Run on: This Mac (container)" can be offered but is not set up yet: a desktop app, a Mac that can run
   * the container runtime, and no managed daemon registered. The kickoff picker then shows a set-up entry (what the
   * removed sandbox VM's in-thread "Run this thread in a sandbox?" card was for).
   */
  /** Bind mounts of the managed local daemon, or undefined for any other daemon (or when it is not running here). */
  localDaemonMounts(daemonId: string): Array<{ host: string; guest: string; readOnly: boolean }> | undefined {
    return this.localDaemon && daemonId === LOCAL_DAEMON_ID ? this.localDaemon.currentMounts() : undefined;
  }

  /** Add a Mac folder to the local daemon's shared folders (Settings, Local daemon shared folders). Takes effect on its next Update. */
  async shareLocalDaemonFolder(hostPath: string): Promise<void> {
    const current = this.settings.localDaemon ?? { enabled: false, port: 7433 };
    const folders = current.folders ?? [];
    if (folders.includes(hostPath)) return;
    this.settings.localDaemon = { ...current, folders: [...folders, hostPath] };
    await this.saveSettings();
  }

  isLocalDaemonSetupOffered(): boolean {
    if (!Platform.isDesktopApp || !this.localDaemon) return false;
    // Managed policy: do not offer to create a container the administrator forbids (advisory; setUp itself also refuses).
    if (daemonUseDenial(this.managedPolicy.peek(), { kind: 'localDaemon' })) return false;
    if ((this.settings.remoteDaemons ?? []).some((d) => d.managed === 'local-container')) return false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return (require('./sandboxRuntime') as typeof import('./sandboxRuntime')).isRuntimeSupported().supported;
    } catch {
      return false;
    }
  }

  private daemonUpdateNotice: Notice | null = null;

  /**
   * After a Project is saved: if the managed daemon's mounts no longer match what would be created now (a new
   * external-folder Project under "share all Project folders"), offer a one-click Update. Never automatic, because
   * Update recreates the container under any thread running on it.
   */
  async offerDaemonUpdateIfMountsChanged(): Promise<void> {
    if (!Platform.isDesktopApp || !this.localDaemon || !this.settings.localDaemon?.enabled || this.daemonUpdateNotice) return;
    try {
      const snap = await this.localDaemon.snapshot();
      if (!snap.assessment.drift) return;
      const controller = this.localDaemon;
      const frag = document.createDocumentFragment();
      frag.createDiv({ text: 'The local daemon needs an update to share this Project\'s folder. Updating restarts it, which interrupts threads running on it.' });
      const notice = new Notice(frag, 0);
      this.daemonUpdateNotice = notice;
      const dismiss = () => { notice.hide(); this.daemonUpdateNotice = null; };
      const row = frag.createDiv();
      const go = row.createEl('button', { text: 'Update daemon', cls: 'mod-cta' });
      go.addEventListener('click', () => {
        dismiss();
        const progress = new Notice('Updating the local daemon…', 0);
        controller.update().then(() => new Notice('Local daemon updated.'), (err: unknown) => new Notice(`Local daemon update failed: ${err instanceof Error ? err.message : String(err)}`)).finally(() => progress.hide());
      });
      row.createEl('button', { text: 'Later' }).addEventListener('click', dismiss);
    } catch {
      // Advisory only: Settings → Remote → Local daemon still shows the drift hint.
    }
  }

  /** Each Project's working folder (its folder override, or its vault folder); the daemon vets and drops the ones it already mounts. */
  private projectWorkFolders(): string[] {
    return this.manager.getProjects().map((p) => this.manager.getProjectCwd(p));
  }

  /** The managed daemon's shared folders (Settings) that exist, as host folder -> /work/<name>. */
  private sharedFolderMounts(): Array<{ host: string; name: string }> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter) || Platform.isMobile) return [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { resolveWorkFolders, sharedFolderList } = require('./localDaemon/spec') as typeof import('./localDaemon/spec');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    return resolveWorkFolders(sharedFolderList(this.settings.localDaemon, () => this.projectWorkFolders()), {
      vaultPath: adapter.getBasePath(),
      isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    });
  }

  /**
   * Where `localCwd` (a folder on this computer) is on a daemon: under its vault mapping, or (the managed daemon) under
   * a shared folder at /work/<name>. Undefined when the daemon cannot see that folder.
   */
  mapCwdToDaemon(daemonId: string, localCwd: string): string | undefined {
    const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
    if (!daemon) return undefined;
    const viaVault = daemon.vaultMapping ? mapLocalToRemote(daemon.vaultMapping, this.manager.vaultRoot, localCwd) : undefined;
    if (viaVault) return viaVault;
    if (daemon.managed !== 'local-container') return undefined;
    // Linear trim (a `/\/+$/` regex is quadratic on a long run of slashes).
    let end = localCwd.length;
    while (end > 0 && localCwd.charCodeAt(end - 1) === 47) end--;
    const base = localCwd.slice(0, end);
    for (const m of this.sharedFolderMounts()) {
      if (base === m.host) return `/work/${m.name}`;
      if (base.startsWith(`${m.host}/`)) return `/work/${m.name}${base.slice(m.host.length)}`;
    }
    return undefined;
  }

  /**
   * The path on this computer for a path the daemon reported (a file an agent wrote), or undefined when it is outside
   * the vault mapping and every shared folder. Unlike {@link mapCwdFromDaemon} there is no vault-root fallback.
   */
  mapPathFromDaemon(daemonId: string, remotePath: string): string | undefined {
    const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
    const mounts = daemon?.managed === 'local-container' ? this.sharedFolderMounts() : [];
    return mapDaemonFileToHost(daemon?.vaultMapping, this.manager.vaultRoot, mounts, remotePath);
  }

  /** The folder on this computer that a daemon path corresponds to; falls back to the vault root. */
  mapCwdFromDaemon(daemonId: string, remoteCwd: string): string | undefined {
    const daemon = (this.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
    const viaVault = daemon?.vaultMapping ? mapRemoteToLocal(daemon.vaultMapping, this.manager.vaultRoot, remoteCwd) : undefined;
    if (viaVault) return viaVault;
    for (const m of this.sharedFolderMounts()) {
      const root = `/work/${m.name}`;
      if (remoteCwd === root) return m.host;
      if (remoteCwd.startsWith(`${root}/`)) return `${m.host}${remoteCwd.slice(root.length)}`;
    }
    return this.manager.vaultRoot || this.getEffectiveCwd();
  }

  /** Open Settings → Remote, where the Local daemon block (consent text, progress, sign-in) lives. */
  openLocalDaemonSettings(): void {
    (this.settingSectionTabs.get('remote') ?? this.settingTab)?.showSection('remote');
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.remoteSectionId || this.manifest.id);
  }

  /**
   * Settings, MCP, "Test connection": start (or reach) one custom server the way a thread would, list its tools, and say what
   * happened. Desktop only. Secret values resolve the server's own ${NAME} placeholders in memory and are scrubbed from the
   * report; the child process gets this app's environment plus only the env the server itself declares.
   */
  async testMcpServer(entry: import('./mcpServerStore').McpServerEntry): Promise<import('./mcpConnectionTest').McpTestResult> {
    if (Platform.isMobile) return { ok: false, message: 'Testing a server runs on desktop only.', elapsedMs: 0 };
    const secrets = this.manager.secretEnvResolver?.(undefined) ?? {};
    const env = { ...(process.env as Record<string, string>), ...secrets };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { testMcpServer } = require('./mcpConnectionTest') as typeof import('./mcpConnectionTest');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExternalMcpClientPool } = require('./antigravityMcpFallback') as typeof import('./antigravityMcpFallback');
    return testMcpServer(entry, Object.keys(secrets), {
      env,
      makePool: (servers) => new ExternalMcpClientPool({
        servers: servers as Record<string, import('./HarnessSession').HarnessMcpServerConfig>,
        cwd: this.getEffectiveCwd(),
        env: process.env as Record<string, string>,
      }),
    });
  }

  /** Open Settings → Secrets (used by the MCP list's "Fix in Secrets" action). */
  openSecretsSettings(): void {
    (this.settingSectionTabs.get('secrets') ?? this.settingTab)?.showSection('secrets');
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.secretsSectionId || this.manifest.id);
  }

  /** Open Settings → Projects with a blank new-project draft. */
  openNewProjectSettings(): void {
    (this.settingSectionTabs.get('projects') ?? this.settingTab)?.showNewProject();
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.projectsSectionId || this.manifest.id);
  }

  async deleteProject(projectId: string): Promise<void> {
    const project = this.manager.getProject(projectId);
    if (!project) return;
    const effectiveCwd = this.manager.getProjectCwd(project);
    await this.scheduler.detachProject(projectId, effectiveCwd);
    this.manager.deleteProject(projectId);
    this.settings.secretEnvScopes = pruneSecretEnvScopesForProject(this.settings.secretEnvScopes, projectId);
    await this.saveSettings();
  }

  /** Pre-warm configured priority daemons so their reachability is known when the user opens a new conversation. */
  warmRunOnPriorityDaemons(): void {
    const priority = this.settings.runOnPriority;
    if (!priority?.length || !this.daemonRegistry) return;
    const visibleIds = new Set(visibleDaemons(this.settings.remoteDaemons ?? [], Platform.isMobile).map((d) => d.id));
    for (const id of priority) {
      if (id === RUN_ON_LOCAL_TARGET || !visibleIds.has(id)) continue;
      void this.daemonRegistry.warm(id);
    }
  }

  /**
   * Resolve the default remote target from `settings.runOnPriority` for targetless `dispatchNewThread` calls.
   * Returns `undefined` when `runOnPriority` is unconfigured or resolves to "This computer".
   */
  resolveDefaultRunOnRemote(projectId?: string, harness?: AgentHarness): RunOnRemote | undefined {
    const priority = this.settings.runOnPriority;
    if (priority === undefined) return undefined;
    const daemons = visibleDaemons(this.settings.remoteDaemons ?? [], Platform.isMobile);
    const effectiveHarness = harness ?? this.settings.agentHarness ?? 'claude';
    const policy = this.managedPolicy?.peek();
    const resolution = resolveDefaultRunOn({
      priority,
      daemons,
      getStatus: (id) => this.daemonRegistry?.stateOf(id)?.status,
      isAllowed: (daemonId) => {
        if (policy) {
          const decision = evaluateLaunch(policy, this.manager.policyTargetFor(daemonId), effectiveHarness);
          if (!decision.allowed) return false;
        }
        if (daemonId) {
          const daemon = daemons.find((d) => d.id === daemonId);
          if (daemon && !gateHarness(effectiveHarness, this.daemonRegistry?.capabilitiesOf(daemonId), daemon.name).ok) {
            return false;
          }
        }
        return true;
      },
      isMobile: Platform.isMobile,
    });
    if (!resolution.daemonId) return undefined;
    const daemon = daemons.find((d) => d.id === resolution.daemonId);
    if (!daemon) return undefined;
    return this.remoteForDaemon(daemon, projectId);
  }

  /** Map a configured daemon to a run-on target, translating the local project cwd to the remote machine. */
  private remoteForDaemon(daemon: NonNullable<PluginSettings['remoteDaemons']>[number], projectId?: string): RunOnRemote | undefined {
    const project = projectId ? this.manager.getProject(projectId) : undefined;
    const localCwd = project ? this.manager.getProjectCwd(project) : this.getEffectiveCwd();
    const mounts = this.localDaemonMounts(daemon.id);
    let suggestedCwd: string | undefined;
    if (mounts && localCwd) {
      suggestedCwd = hostToGuestPath(mounts, localCwd);
    }
    if (suggestedCwd === undefined) {
      suggestedCwd = suggestRemoteCwd(daemon, localCwd, this.manager.vaultRoot).cwd;
    }
    const normalized = normalizeRemoteCwd(suggestedCwd || daemon.defaultCwdRoot || '');
    if (!normalized.ok) return undefined;
    return { daemonId: daemon.id, cwd: normalized.cwd };
  }

  async dispatchNewThread(
    text: string,
    images?: ImageAttachment[],
    titleHint?: string,
    opts?: {
      /** Model override applied before the first message (/model prefix). */
      model?: string;
      /** Persistent goal set on the new thread (/goal prefix). */
      goal?: string;
      /** Recurring loop registered on the new thread (/loop prefix). The
       * loop re-sends `text` every intervalSeconds; the first iteration is
       * the dispatch itself. */
      loop?: { intervalSeconds: number };
      /** Harness override selected at kickoff; does not change Settings. */
      agentHarness?: AgentHarness;
      /** Permission mode chosen at kickoff; omit for the global default. */
      permissionMode?: PluginSettings['permissionMode'];
      /** Project selected by a dispatch surface. Omit for deliberate Unassigned. */
      projectId?: string;
      /** Run the thread on a remote daemon, in this folder on its machine, with `agentHarness` (the daemon must offer it). */
      remote?: { daemonId: string; cwd: string };
      /** True when the caller explicitly chose Run-on (including "This computer"), bypassing priority auto-resolution. */
      explicitRunOn?: boolean;
    },
  ): Promise<string> {
    const effectiveRemote = opts?.remote !== undefined
      ? opts.remote
      : (!opts?.explicitRunOn && this.settings.runOnPriority !== undefined
        ? this.resolveDefaultRunOnRemote(opts?.projectId, opts?.agentHarness)
        : undefined);
    // Managed policy, read fresh BEFORE any thread, scheduled loop or project lookup exists: a refused dispatch leaves
    // nothing behind. (The thread's own send re-checks, so this is about not creating a dead thread.)
    await this.manager.assertLaunchAllowedNow(
      this.manager.policyTargetFor(effectiveRemote?.daemonId),
      opts?.agentHarness ?? this.settings.agentHarness ?? 'claude',
    );
    const rawTitle = titleHint ?? text;
    const title = rawTitle.trim()
      ? rawTitle.slice(0, 50).split('\n')[0].trim()
      : (images && images.length > 0 ? `Image task (${images.length} image${images.length > 1 ? 's' : ''})` : 'New Thread');
    const project = opts?.projectId ? this.manager.getProject(opts.projectId) : undefined;
    if (opts?.projectId && !project) throw new Error(`Project not found: ${opts.projectId}`);
    const cwd = project ? this.manager.getProjectCwd(project) : this.getEffectiveCwd();
    if (effectiveRemote) {
      if (!(this.settings.remoteDaemons ?? []).some((d) => d.id === effectiveRemote.daemonId)) {
        throw new Error('That remote daemon is not configured. Add it under Settings, Remote daemons.');
      }
    }
    // A remote thread carries the harness the user chose (Settings' default when the picker left it alone).
    const thread = effectiveRemote
      ? this.manager.createRemoteThread(title, { daemonId: effectiveRemote.daemonId, remoteCwd: effectiveRemote.cwd, clientId: this.settings.remoteClientId ?? 'unknown', agentHarness: opts?.agentHarness ?? this.settings.agentHarness ?? 'claude' }, project?.id)
      : this.manager.createThread(title, cwd, project?.id, opts?.agentHarness);
    if (opts?.model) this.manager.setThreadModel(thread.id, opts.model);
    if (opts?.permissionMode) this.manager.setThreadPermissionMode(thread.id, opts.permissionMode);
    const goalRevision = opts?.goal ? this.manager.setThreadGoal(thread.id, opts.goal) : undefined;
    if (opts?.loop) {
      await this.scheduler.createItem({
        name: `Loop: ${text.slice(0, 40)}`,
        prompt: text,
        schedule: { type: 'interval', intervalSeconds: opts.loop.intervalSeconds },
        enabled: true,
        cwd: thread.cwd,
        projectId: thread.projectId,
        targetThreadId: thread.id,
      });
    }
    await this.saveSettings();
    if (goalRevision !== undefined) this.manager.commitThreadGoal(thread.id, goalRevision);
    // Fire and forget — dashboard will show the running row via subscription
    this.manager.sendMessage(thread.id, text, images).catch(console.error);
    return thread.id;
  }

  /**
   * Per-invocation capabilities handed to a contributed agent tool, bound to
   * the calling thread (ADR-0008).
   *
   * Both operations go through public API v1 rather than reaching into the
   * manager, for the same reason `previewDesignArtifactAsPeer` does: if the
   * built-in reference consumer needs a privileged path here, so would a peer,
   * and the extraction would not be real.
   */
  private agentToolHost(threadId: string): AgentToolHost {
    return {
      permissions: async () => (await this.api?.v1.threads.permissions(threadId)) ?? null,
      allocateStorage: async (artifactId: string, options?: StorageAllocationOptions) => {
        const api = this.api?.v1;
        if (!api) {
          return { success: false, status: 'unavailable', artifactId, message: 'Agent Threads public API is unavailable.' };
        }
        return api.artifacts.allocateStorage(threadId, artifactId, options);
      },
    };
  }

  /**
   * Creates (or re-enables) a watch on `path`, owned by `threadId`. Resolves
   * the path the same way `obsidian_navigate_to_file` does. Primes the
   * watch's change-detection stamp immediately so watching itself never
   * counts as a change. Single source of truth for the watch_document MCP
   * tool and the "Watch with active thread" menu item.
   */
  async watchDocument(threadId: string, path: string): Promise<{ id: string; path: string }> {
    const abstract = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(abstract instanceof TFile)) throw new Error(`File not found: ${path}`);

    const existing = this.settings.watchedDocuments.find(
      (w) => w.threadId === threadId && w.path === abstract.path,
    );
    if (existing) {
      existing.enabled = true;
      this.documentWatch?.primeWatch(existing);
      await this.saveSettings();
      return { id: existing.id, path: existing.path };
    }

    const watch: WatchedDocument = {
      id: crypto.randomUUID(),
      path: abstract.path,
      threadId,
      enabled: true,
      createdAt: Date.now(),
    };
    this.documentWatch?.primeWatch(watch);
    this.settings.watchedDocuments.push(watch);
    await this.saveSettings();
    return { id: watch.id, path: watch.path };
  }

  /**
   * Removes `threadId`'s own watch(es) matching `path` and/or `id`. Never
   * removes a watch owned by another thread on the same path. Single source
   * of truth for the unwatch_document MCP tool, the settings tab's unwatch
   * button, and the "Stop watching this document" menu item.
   */
  async unwatchDocument(threadId: string, opts: { path?: string; id?: string }): Promise<{ removed: number }> {
    const normalizedPath = opts.path ? normalizePath(opts.path) : undefined;
    const before = this.settings.watchedDocuments.length;
    this.settings.watchedDocuments = this.settings.watchedDocuments.filter((w) => {
      if (w.threadId !== threadId) return true;
      if (opts.id && w.id === opts.id) return false;
      if (normalizedPath && w.path === normalizedPath) return false;
      return true;
    });
    const removed = before - this.settings.watchedDocuments.length;
    if (removed > 0) await this.saveSettings();
    return { removed };
  }

  /** Returns `threadId`'s own watched documents. */
  listWatchedDocuments(threadId: string): Array<{ id: string; path: string; createdAt: number; lastAlertedAt?: number }> {
    return this.settings.watchedDocuments
      .filter((w) => w.threadId === threadId)
      .map(({ id, path, createdAt, lastAlertedAt }) => ({ id, path, createdAt, lastAlertedAt }));
  }

  getActiveThreadId(): string | null {
    return this.getView()?.getActiveThreadId() ?? null;
  }

  /** Re-apply the tool-call style class on every open view (desktop + mobile), no reload needed. */
  applyToolCallStyle(): void {
    this.getView()?.applyToolCallStyle();
    for (const leaf of this.app.workspace.getLeavesOfType(MOBILE_VIEW_TYPE)) {
      if (leaf.view instanceof MobileView) leaf.view.applyToolCallStyle();
    }
  }

  getView(): ThreadsView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const view = leaf?.view;
    // Guard against half-initialised or mismatched view objects (can occur during
    // workspace restore when the leaf exists but the view class hasn't fully loaded).
    if (!view || typeof (view as any).getActiveThreadId !== 'function') return null;
    return view as ThreadsView;
  }

  /** Add the shared "Chat about this document" item to a context menu. */
  private addDocumentChatMenuItem(menu: Menu, file: TFile): void {
    menu.addItem(item => item
      .setTitle(DOCUMENT_CHAT_LABEL)
      .setIcon('message-square')
      .onClick(() => { void this.startDocumentChat(file); }));
  }

  /**
   * Single handler behind all three "Chat about this document" entry points:
   * open the conversation panel in new-conversation mode with an `@[[doc]]`
   * mention seeded. Submitting the composer is what creates the new thread, so
   * the user gets to type the actual question first.
   */
  async startDocumentChat(file: TFile): Promise<void> {
    if (!(await this.openNewConversation({ mention: file.basename }))) {
      new Notice('Could not open the conversation panel to chat about this document.');
    }
  }

  /**
   * Reveal the conversation panel in new-conversation mode (the single entry
   * point behind the "New thread" buttons in the Agents List and Kanban board,
   * the command palette, and "Chat about this document"). No thread exists
   * until the first message is sent. Returns false if the panel could not open.
   */
  async openNewConversation(opts: { projectId?: string; draft?: string; mention?: string } = {}): Promise<boolean> {
    // Right after launch the workspace may not have restored its leaves yet, and a freshly
    // created view finishes building asynchronously; wait for both rather than failing.
    await new Promise<void>((resolve) => this.app.workspace.onLayoutReady(() => resolve()));
    await this.activateView();
    let view = this.getView();
    for (let attempt = 0; attempt < 50 && !view?.isReady(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      view = this.getView();
    }
    if (!view?.isReady()) return false;
    await view.startNewConversation(opts);
    return true;
  }

  /**
   * Host adapter for the Compass "Send to Agent" receiver.
   *
   * Built per event rather than cached so it always reads current plugin state
   * (`this.manager` is assigned partway through `onloadDesktop`).
   *
   * Surfacing goes through `openThreadInChatView` — the same path the
   * orchestrator threads, the design flow and the dashboard's triage jump all
   * use — rather than `contextPanel`. `contextPanel` owns a *companion* leaf
   * that renders a file or a webviewer URL beside an already-open chat leaf; it
   * has no way to display a thread, and it throws outright when chat isn't
   * open. Handing it a thread id would be a new code path, not the existing one.
   */
  private compassHandoffHost(): HandoffHost {
    return {
      isReady: () => !!this.manager,
      dispatchThread: (prompt, titleHint) => this.dispatchNewThread(prompt, undefined, titleHint),
      surfaceThread: (threadId) => this.openThreadInChatView(threadId),
      notify: (message) => { new Notice(message); },
    };
  }

  getAgentDashboard(): AgentDashboard | null {
    const leaf = this.app.workspace.getLeavesOfType(AGENT_VIEW_TYPE)[0];
    const view = leaf?.view;
    if (!view || typeof (view as any).jumpToLatestUnreviewed !== 'function') return null;
    return view as AgentDashboard;
  }

  /** Add the shared "Watch with active thread" / "Stop watching this document" item to a context menu. */
  private addDocumentWatchMenuItem(menu: Menu, file: TFile): void {
    const activeThreadId = this.getActiveThreadId();
    const isCurrentlyWatched = !!activeThreadId && this.settings.watchedDocuments.some(
      (w) => w.threadId === activeThreadId && w.path === file.path && w.enabled,
    );
    menu.addItem(item => item
      .setTitle(watchMenuLabel(isCurrentlyWatched))
      .setIcon(isCurrentlyWatched ? 'eye-off' : 'eye')
      .onClick(() => { void this.toggleDocumentWatch(file); }));
  }

  /**
   * Single handler behind all three "Watch with active thread" entry points.
   * Unlike "Chat about this document" (which always starts a new thread),
   * a watch needs an existing thread to own its alerts — there's no draft to
   * seed and submit later, so a missing active thread is a Notice, not a
   * new-thread dispatch.
   */
  async toggleDocumentWatch(file: TFile): Promise<void> {
    const threadId = this.getActiveThreadId();
    if (!threadId) {
      new Notice('Open or start a thread first to watch this document.');
      return;
    }
    const existing = this.settings.watchedDocuments.find(
      (w) => w.threadId === threadId && w.path === file.path && w.enabled,
    );
    if (existing) {
      await this.unwatchDocument(threadId, { id: existing.id });
      new Notice(`Stopped watching "${file.basename}".`);
    } else {
      await this.watchDocument(threadId, file.path);
      new Notice(`Watching "${file.basename}" — this thread will be alerted on changes.`);
    }
  }

  /**
   * Assemble the local-only, redacted diagnostics bundle, copy the markdown to the
   * clipboard, and save both .md + .json into `agent-threads-diagnostics/` in the
   * vault root. Desktop-only; on mobile it shows a "desktop only" Notice and returns.
   * All host/OS access is behind the desktop guard + lazy require (mobile-safe).
   */
  async runDiagnosticsReport(): Promise<void> {
    if (Platform.isMobile) {
      new Notice('Diagnostics report is desktop only.');
      return;
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const os = require('os') as typeof import('os');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('fs') as typeof import('fs');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pathMod = require('path') as typeof import('path');

      const snap = telemetry.snapshot();

      // data.json size (best-effort; only meaningful off a real filesystem).
      let dataJsonSize = 0;
      try {
        const adapter = this.app.vault.adapter;
        if (adapter instanceof FileSystemAdapter) {
          const dataPath = pathMod.join(adapter.getBasePath(), this.manifest.dir!, 'data.json');
          dataJsonSize = fs.statSync(dataPath).size;
        }
      } catch {
        /* best-effort */
      }

      const total = this.manager ? this.manager.getThreads().length : 0;
      const running = this.manager ? this.manager.getRunningThreads().length : 0;

      // Host detection: Geode exposes window.geode; otherwise assume Obsidian.
      const hostApp = detectHostName(window as unknown as { geode?: unknown }).toLowerCase();
      const hostVersion =
        (this.app as unknown as { appVersion?: string }).appVersion ??
        (globalThis as unknown as { apiVersion?: string }).apiVersion ??
        '';

      const input: DiagnosticsInput = {
        pluginVersion: this.manifest.version,
        host: {
          app: hostApp,
          version: String(hostVersion),
          platform: process.platform,
          arch: process.arch,
        },
        system: {
          cpuCount: os.cpus().length,
          totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
          loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
        },
        vault: {
          fileCount: this.app.vault.getFiles().length,
          dataJsonSizeBytes: dataJsonSize,
        },
        threads: { total, running },
        counters: snap.counters,
        perfSamples: snap.perfSamples,
        longtask: snap.longtask,
        logEntries: getLogRing(200),
        homedir: os.homedir(),
        generatedAt: Date.now(),
      };

      const { markdown, json } = buildDiagnosticsReport(input);

      // Save .md + .json to agent-threads-diagnostics/ in the vault root.
      const folder = DIAGNOSTICS_FOLDER;
      if (!this.app.vault.getAbstractFileByPath(folder)) {
        await this.app.vault.createFolder(folder).catch(() => {});
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const mdPath = `${folder}/diagnostics-${stamp}.md`;
      const jsonPath = `${folder}/diagnostics-${stamp}.json`;
      await this.app.vault.create(mdPath, markdown);
      await this.app.vault.create(jsonPath, json);

      // Primary UX: copy the markdown to the clipboard for pasting into an issue.
      try {
        await navigator.clipboard.writeText(markdown);
      } catch {
        /* clipboard may be unavailable in some hosts */
      }

      new Notice(`Diagnostics copied to clipboard and saved to ${mdPath}`, 8000);
    } catch (err) {
      console.error('[ClaudeThreads] Failed to generate diagnostics report:', err);
      new Notice('Failed to generate diagnostics report. See console for details.', 6000);
    }
  }

  async loadSettings(): Promise<void> {
    const data = await this.loadData();
    // No saved data at all = a genuinely new install (gates the Chief of Staff first run).
    this.isFreshInstall = isFreshInstallData(data);
    this.settings = mergePersistedSettings(DEFAULT_SETTINGS, data);
    // Per-thread sandbox VMs were removed; their settings are inert and leave data.json on the next save.
    stripLegacySandboxSettings(this.settings);
    const { sanitizeConversationCompanionSettings } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
    sanitizeConversationCompanionSettings(this.settings as unknown as Record<string, unknown>);
    // Migrate old WebLLM model IDs to claude alias
    if (this.settings.inprocessModel.includes('-MLC') || this.settings.inprocessModel.includes('/')) {
      this.settings.inprocessModel = 'haiku';
    }
    // Ensure projects array exists for older data
    this.settings.projects = this.settings.projects ?? [];
    // Stable id of this install, stamped on remote threads as their owner.
    this.settings.remoteDaemons = this.settings.remoteDaemons ?? [];
    this.settings.remoteAlwaysAllowedTools = normalizeRemoteAlwaysAllowed(this.settings.remoteAlwaysAllowedTools);
    this.settings.remoteHostExecAlwaysAllowedPrefixes = normalizeRemoteHostExecPrefixes(this.settings.remoteHostExecAlwaysAllowedPrefixes);
    this.settings.remoteClientId = this.settings.remoteClientId ?? crypto.randomUUID();
    // Ensure secretEnvKeys array exists for installs predating this feature
    this.settings.secretEnvKeys = this.settings.secretEnvKeys ?? [];
    // Ensure mcpServers map exists for installs predating this feature. There is
    // deliberately no import from ~/.claude/settings.json here: the plugin does
    // not read that file at all any more.
    this.settings.mcpServers = this.settings.mcpServers ?? {};
    // Ensure oauthMcpServers/oauthMcpState maps exist for installs predating this feature.
    this.settings.oauthMcpServers = this.settings.oauthMcpServers ?? {};
    this.settings.oauthMcpState = this.settings.oauthMcpState ?? {};
    // Ensure scheduledItems array exists for installs predating this feature
    this.settings.scheduledItems = this.settings.scheduledItems ?? [];
    // Ensure watchedDocuments array exists for installs predating this feature
    this.settings.watchedDocuments = this.settings.watchedDocuments ?? [];
    // Ensure remoteAccess block exists for installs predating this feature
    this.settings.remoteAccess = Object.assign({}, DEFAULT_SETTINGS.remoteAccess, this.settings.remoteAccess ?? {});
    // Default local telemetry ON for installs predating this feature (local-only).
    this.settings.telemetryEnabled = this.settings.telemetryEnabled ?? true;
    // Migrate pre-v0.15 "Opus escalation" settings to the generic escalation
    // settings (escalationEnabled/escalationKeyword/escalationModel). The old
    // '/opus' default keyword becomes '/escalate'; custom keywords are kept.
    {
      const legacy = (data ?? {}) as Record<string, unknown>;
      if (legacy.escalationEnabled === undefined && typeof legacy.opusEscalationEnabled === 'boolean') {
        this.settings.escalationEnabled = legacy.opusEscalationEnabled;
      }
      if (legacy.escalationKeyword === undefined && typeof legacy.opusEscalationKeyword === 'string') {
        this.settings.escalationKeyword =
          legacy.opusEscalationKeyword === '/opus' ? '/escalate' : legacy.opusEscalationKeyword;
      }
      // Drop the legacy keys (carried onto settings by Object.assign) so they
      // disappear from data.json on the next save.
      delete (this.settings as unknown as Record<string, unknown>).opusEscalationEnabled;
      delete (this.settings as unknown as Record<string, unknown>).opusEscalationKeyword;
    }
    // Clear any garbage written by the SecretComponent picker (stores key names, not values)
    const storedKey = this.app.secretStorage.getSecret('openai-api-key');
    if (storedKey && !storedKey.startsWith('sk-')) {
      this.app.secretStorage.setSecret('openai-api-key', '');
    }

    // Migrate legacy single defaultModel to per-harness defaults and hydrate cached model catalogs.
    migrateHarnessSettings(this.settings);
    const cachedCatalogs = this.settings.discoveredModelsCache ?? {};
    for (const harness of ['claude', 'codex', 'opencode', 'antigravity'] as const) {
      const entries = normalizeCatalogEntries(cachedCatalogs[harness]);
      this.discoveredModelsByHarness[harness] = entries.map((m) => ({
        value: m.value,
        displayName: m.displayName,
        description: m.description ?? '',
        ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
      })) as import('@anthropic-ai/claude-agent-sdk').ModelInfo[];
    }
    this.discoveredModels = [...this.discoveredModelsByHarness.claude];
  }

  /**
   * Reload this plugin via Obsidian's internal plugin API.
   * Equivalent to toggling the plugin off and on in Settings › Community Plugins.
   */
  async safeReloadPlugin(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const plugins = (this.app as any).plugins as {
      disablePlugin: (id: string) => Promise<void>;
      enablePlugin: (id: string) => Promise<void>;
    } | undefined;
    if (!plugins) {
      new Notice('Unable to reload: Obsidian plugin API not available.', 4_000);
      return;
    }
    const id = this.manifest.id;
    // The host does not await onunload(). Flush while this generation still
    // owns the writer lease, then hand control to disable/enable.
    await this.saveSettings();
    await plugins.disablePlugin(id);
    await plugins.enablePlugin(id);
  }

  // Serializes all saveSettings() callers through a single in-flight
  // data.json write. Without this, concurrent callers (~106 call sites,
  // many fire-and-forget — autosaves, task notifications, cwd changes,
  // explicit archives, etc.) can race: whichever disk write finishes LAST
  // wins, even if it started earlier. A slow background save that began
  // before a thread was archived can complete AFTER the correct
  // post-archive write and silently clobber it back to stale state —
  // resurrecting a "closed" thread. (Log-verified: 18 threads manually
  // archived on 2026-07-12 were all 18 found back in `waiting` state on
  // 2026-07-14.) The self-draining loop below guarantees only one write is
  // ever in flight, and that every write reflects the freshest manager
  // state at write time, not call time — so a caller that stacks up behind
  // an in-flight write is never lost, just coalesced into the next pass.
  private savePromise: Promise<void> | null = null;
  private saveAgainRequested = false;
  // Each caller waits only for the first write that includes the state visible
  // when it requested a save. A later coalesced pass cannot revoke that commit.
  private saveRequestedGeneration = 0;
  private saveCommittedGeneration = 0;
  private saveWaiters: Array<{
    generation: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];

  async saveSettings(): Promise<void> {
    // Telemetry: every save request (many coalesce into one disk write below).
    telemetry.recordSaveRequested();
    const generation = (this.saveRequestedGeneration ?? 0) + 1;
    this.saveRequestedGeneration = generation;
    const acknowledged = new Promise<void>((resolve, reject) => {
      (this.saveWaiters ??= []).push({ generation, resolve, reject });
    });
    if (this.savePromise) {
      this.saveAgainRequested = true;
      return acknowledged;
    }
    this.savePromise = this.runSaveLoop();
    return acknowledged;
  }

  private async runSaveLoop(): Promise<void> {
    try {
      do {
        this.saveAgainRequested = false;
        const passGeneration = this.saveRequestedGeneration;
        // Persist projects + thread state (without streaming content)
        // manager is null on mobile — skip thread persistence there
        if (this.manager) {
          this.settings.projects = this.manager.getProjects();
          // Produce data.json-safe copies: strip ephemeral statusTags (re-derived
          // each poll) and drop base64/data from any image already externalized to
          // a `path` file. The live in-memory threads are never mutated.
          this.settings.threads = this.manager.getThreads().filter(t => !t.private).map(serializeThreadForSave);
        }
        await this.saveDataAtomic();
        // Telemetry: an actual disk write (measures coalescing effectiveness vs.
        // savesRequested).
        telemetry.recordSaveWritten();
        this.saveCommittedGeneration = passGeneration;
        const committed = this.saveWaiters.filter(waiter => waiter.generation <= passGeneration);
        this.saveWaiters = this.saveWaiters.filter(waiter => waiter.generation > passGeneration);
        for (const waiter of committed) waiter.resolve();
      } while (this.saveAgainRequested || (this.saveCommittedGeneration ?? 0) < this.saveRequestedGeneration);
    } catch (error) {
      const uncommitted = this.saveWaiters;
      this.saveWaiters = [];
      for (const waiter of uncommitted) waiter.reject(error);
    } finally {
      this.savePromise = null;
    }
  }

  /**
   * Atomic replacement for Obsidian's non-atomic saveData (ADR-0003, PR 1).
   * Obsidian's saveData rewrites data.json in place, so any external reader
   * (Obsidian Sync, a backup job, a script) can catch it mid-write and get a
   * torn "Unterminated string" read, the corruption vector behind the 17MB
   * machine. On desktop we write the same JSON to a sibling `.tmp` and
   * atomically rename it over data.json (rename is atomic on one filesystem),
   * so a reader sees either the whole old file or the whole new one, never a
   * partial one. The path and format are identical to what saveData would
   * write and what loadData() reads.
   *
   * Off a FileSystemAdapter (mobile) there is no filesystem to rename on, so we
   * fall back to the unchanged Obsidian saveData. The existing single-in-flight
   * savePromise coalescing guarantees only one writer runs at a time.
   */
  private async saveDataAtomic(): Promise<void> {
    const fence = sharedPersistenceWriterFence();
    const token = this.persistenceWriterToken ??= fence.claim();
    await fence.write(token, () => this.writeDataAtomicUnfenced());
  }

  private async writeDataAtomicUnfenced(): Promise<void> {
    // Only the desktop FileSystemAdapter can do a temp-file + rename. Anything
    // else (mobile, or an instance not fully wired to an App) falls back to
    // Obsidian's own saveData (same write path as before this change).
    const adapter = this.app?.vault?.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      await this.saveData(this.settingsForPersistence());
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pathMod = require('path') as typeof import('path');
    const dataPath = pathMod.join(adapter.getBasePath(), this.manifest.dir!, 'data.json');
    const tmpPath = `${dataPath}.tmp`;
    const json = JSON.stringify(this.settingsForPersistence());
    await fs.promises.writeFile(tmpPath, json, 'utf8');
    await fs.promises.rename(tmpPath, dataPath);
  }
}

// ── Safe-Reload Modal ──────────────────────────────────────────────────────────

type ReloadAction = 'cancel' | 'force' | 'graceful';

/**
 * Shown when the user invokes "Reload plugin (safe)" while agent threads are
 * actively running.  Presents the thread list and three choices:
 *
 *  • Cancel          — dismiss, do nothing
 *  • Interrupt & Reload — interrupt all sessions (up to 30 s) then reload
 *  • Force Reload     — reload immediately, killing active threads
 */
class ActiveThreadsReloadModal extends Modal {
  private threads: import('./types').Thread[];
  private onAction: (action: ReloadAction) => Promise<void>;

  constructor(
    app: App,
    threads: import('./types').Thread[],
    onAction: (action: ReloadAction) => Promise<void>,
  ) {
    super(app);
    this.threads = threads;
    this.onAction = onAction;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass('ct-safe-reload-modal');

    contentEl.createEl('h2', { text: 'Active threads detected' });

    const s = this.threads.length === 1 ? '' : 's';
    contentEl.createEl('p', {
      text: `${this.threads.length} thread${s} ${this.threads.length === 1 ? 'is' : 'are'} currently running. Reloading the plugin will kill ${this.threads.length === 1 ? 'it' : 'them'} immediately unless you interrupt first.`,
    });

    const list = contentEl.createEl('ul', { cls: 'ct-safe-reload-thread-list' });
    for (const t of this.threads) {
      list.createEl('li', { text: t.title });
    }

    const btnRow = contentEl.createEl('div', { cls: 'ct-safe-reload-btns' });

    const cancelBtn = btnRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => {
      this.close();
      this.onAction('cancel').catch(console.error);
    });

    const gracefulBtn = btnRow.createEl('button', {
      text: 'Interrupt & Reload',
      cls: 'mod-cta',
    });
    gracefulBtn.addEventListener('click', () => {
      this.close();
      this.onAction('graceful').catch(console.error);
    });

    const forceBtn = btnRow.createEl('button', {
      text: 'Force Reload',
      cls: 'mod-warning',
    });
    forceBtn.addEventListener('click', () => {
      this.close();
      this.onAction('force').catch(console.error);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
