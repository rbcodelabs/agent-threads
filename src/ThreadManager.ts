import { agentHarnessLabel, type AgentHarness } from './types';
import {
  resolveDefaultPermissionMode,
  resolveEffectivePermissionMode,
  resolveHarnessDefaultModel,
} from './harnessSettings';
import { buildProjectOverviewContext, composeAppendSystemPrompt, readProjectOverview } from './projectOverview';
import { describeOrchestratorThread } from './orchestratorThreads';
import { ORCHESTRATOR_ROLE_DISALLOWED_TOOLS, buildOrchestratorCharter, buildOrchestratorGoalContext } from './orchestratorCharter';
import { extractUrls } from './urlLinks';
import { PeerSkillRegistry } from './PeerSkills';
import { mergeDisallowedTools } from './toolRestrictions';
import { type SessionCallbacks, type TaskTrackerEvent } from './ThreadSession';
import { createHarnessSession } from './HarnessFactory';
import { SessionAllowStore } from './sessionAllow';
import { isHostExecPermission } from './toolNameUtils';
import { assertLaunchAllowed, policyTargetOfThread, type LaunchPolicy, evaluateLaunch, hostExecState, type HostExecPolicyAccess, type ManagedPolicySource, type PolicyDecision, type PolicyTarget } from './managedPolicy';
import type { RemoteDaemonResolver } from './remote/DaemonRegistry';
import type { RemoteSessionDeps } from './remote/RemoteHarnessSession';
import { buildRemoteEnvironmentPrompt } from './remote/sessionSpec';
import { gateHarness } from './remote/harnessSupport';
import type { RemoteHostTools } from './remote/hostTools';
import { HostToolSlots } from './remote/hostToolExecutor';
import { partitionExternalMcpServers, type DroppedMcpServer } from './remote/mcpPartition';
import { resolveCodexPermissions, serializableMcpServers, type HarnessContextUsage, type HarnessSession, type HarnessSessionOptions } from './HarnessSession';
import { RawLogWriter, type RawLogTraceChunk, type RawLogTraceMetadata } from './RawLogWriter';
import { NULL_ATTACHMENT_STORE, type AttachmentStore } from './host/AttachmentStore';
// Safe to import statically on mobile: this module requires `fs`/`path` lazily,
// inside functions, so nothing Node-only runs at module-init scope.
import { removeStorageRoot, type ArtifactStorageFs } from './artifactStorage';
import { collectPendingImageExternalizations } from './imageExternalization';
import { effectiveExtraEnv, parseExtraEnv } from './types';
import { derivePrUrl } from './statusLine';
import { stripLegacySandboxThreadFields } from './legacySandboxVm';
import { resolveGitProjectName } from './pathUtils';
import { legacyWorktreeRoot, resolveWorktreeRoot } from './worktreePaths';
import { debugLog } from './logger';
import { ThumbnailService, NULL_THUMBNAIL_GENERATOR, type ThumbnailGenerator } from './thumbnails';
import { codexSkillRoots, buildSkillPlugins } from './skillManager';
import { pluginSkillsRootFrom } from './skillPaths';
import { resolveLocalSkillsRoot, externalSkillRoots } from './localSkills';
import { selectCanonicalHarnessTools } from './mcpServerMerge';
import { AgentRunStore } from './agentRuns/AgentRunStore';
import { loadAgentProfiles, type AgentProfileMap } from './AgentProfiles';
import type { Thread, ChatMessage, PluginSettings, ToolCallRecord, AskQuestion, ImageAttachment, Project, PendingBackgroundTask, TaskItem, TaskItemStatus, StatusTag, GitDiffInfo, AgentRun, PendingDecision } from './types';
import { postDecision as postDecisionOn, clearDecision as clearDecisionOn, clearAllDecisions, removeDecision, formatDecisionAnswer, type PostDecisionInput } from './decisions';
import type { McpServerConfig, SdkBeta } from '@anthropic-ai/claude-agent-sdk';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { isAuthErrorTranscriptMessage } from './claudeAuthRecovery';
import type { DaemonMcpStatusStore } from './mcpStatus';
import { alwaysAllowScopeFor } from './remoteAlwaysAllow';

type ThreadStateListener = (threadId: string, event: ThreadEvent) => void;

interface GoalContextState {
  desiredRevision: number;
  appliedRevision: number;
  durableRevision: number;
  durableGoal: string | undefined;
  refreshRequested: boolean;
  processing: boolean;
  persistencePendingRevision?: number;
  pendingKickoff?: {
    revision: number;
    message: string;
    resolve: (sent: boolean) => void;
    reject: (error: unknown) => void;
  };
  inFlightKickoff?: GoalContextState['pendingKickoff'];
}

/**
 * A thread that has been `isRunning` this long with no progress-bearing event
 * is treated as "stale" (wedged at an unanswered prompt, a dead transport, or
 * otherwise not actually working). Views pause its spinner animations once it
 * crosses this threshold — see `isRunStale`. Well above any normal streaming
 * lull, so genuinely-active threads never trip it.
 */
export const STALE_MS = 45_000;

export type ThreadEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_use'; record: ToolCallRecord }
  | { type: 'message'; message: ChatMessage }
  | { type: 'recap'; summary: string }
  | { type: 'done' }
  | { type: 'error'; error: Error }
  | { type: 'reconnecting'; error: string }
  | { type: 'rate_limit_retry'; attempt: number; maxRetries: number; delayMs: number }
  /** Expired Claude sign-in: the CLI process is being restarted and the turn replayed once. */
  | { type: 'auth_retry'; error: string }
  | { type: 'streaming_start' }
  | { type: 'thinking'; text: string }
  | { type: 'escalated'; model: string }
  | { type: 'queued'; text: string; images?: ImageAttachment[] }
  | { type: 'dequeued'; text: string; images?: ImageAttachment[] }
  | { type: 'status'; status: 'compacting' | 'requesting' | null }
  | { type: 'compact'; message: ChatMessage }
  | { type: 'task_started'; taskId: string; description: string; skipTranscript: boolean; taskType?: string; workflowName?: string; subagentType?: string }
  | { type: 'task_updated'; taskId: string; status?: string; description?: string; error?: string }
  | { type: 'task_progress'; taskId: string; description: string; lastToolName?: string }
  | { type: 'task_notification'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary: string }
  | { type: 'background_tasks_pending'; tasks: PendingBackgroundTask[] }
  | { type: 'notification'; text: string; priority: 'low' | 'medium' | 'high' | 'immediate' }
  | { type: 'api_retry'; attempt: number; maxRetries: number; error: string; errorStatus?: number | null; retryDelayMs?: number }
  | { type: 'permission_denied'; toolName: string; toolUseId: string; message: string; agentId?: string; decisionReasonType?: string }
  | { type: 'rate_limit'; limitStatus: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number }
  | { type: 'usage'; usage: import('./Usage').UsageSnapshot }
  | { type: 'active_model'; model: string }
  | { type: 'interrupted' }
  | { type: 'cwd_changed'; cwd: string }
  | { type: 'project_changed' }
  | { type: 'projects_changed' }
  | { type: 'thread_deleted' }
  | { type: 'thread_created' }
  | { type: 'threads_loaded'; threadIds: string[] }
  | { type: 'thread_renamed'; threadId: string; title: string }
  | { type: 'permission_request'; toolName: string; detail: string }
  | { type: 'permission_resolved' }
  /** A remote thread's `turnPending` marker flipped: persist so a quit now still re-attaches the turn. */
  | { type: 'remote_pending_changed' }
  /** A remote resync: whatever the view accumulated for the unfinished assistant message is stale; text re-streams after this. */
  | { type: 'stream_reset' }
  | { type: 'active_thread_changed' }
  /** The conversation panel is composing a new conversation: no thread is active. */
  | { type: 'active_thread_cleared' }
  | { type: 'user_message_added'; message: ChatMessage }
  | { type: 'summary_updated' }
  | { type: 'tool_result_images'; images: Array<{ mediaType: string; data: string }> }
  | { type: 'tasks_updated'; tasks: TaskItem[] }
  | { type: 'wakeup_changed' }
  | { type: 'reviewed_changed' }
  | { type: 'manager_notes_changed' }
  | { type: 'proposed_reply_changed' }
  | { type: 'pending_decisions_changed' }
  | { type: 'run_state_settled' }
  | { type: 'status_tags' }
  | { type: 'git_diff' }
  | { type: 'model_fallback'; trigger: string; fromModel: string; toModel: string }
  | { type: 'model_refusal_fallback'; content: string; originalModel: string; fallbackModel: string; scope: 'session' | 'local'; category?: string; explanation?: string }
  | { type: 'model_refusal_no_fallback'; content: string; originalModel: string; category?: string; explanation?: string }
  | { type: 'tool_progress'; toolUseId: string; toolName: string; elapsedSeconds: number }
  | { type: 'memory_recall'; paths: string[]; mode: 'select' | 'synthesize' }
  | { type: 'commands_changed'; commands: import('@anthropic-ai/claude-agent-sdk').SlashCommand[] }
  | { type: 'task_progress_summary'; taskId: string; summary: string }
  | { type: 'agent_runs_changed'; agentRuns: AgentRun[] }
  | { type: 'git_operation'; summary: string }
  | { type: 'file_user_modified'; filePath: string }
  | { type: 'files_edited'; paths: string[] }
  | { type: 'tool_result_status'; toolUseId: string; status: 'success' | 'error'; durationMs?: number }
  | { type: 'enter_plan_mode' }
  | { type: 'plan_ready'; planText: string; approve: (editedPlan?: string) => void; reject: () => boolean }
  | { type: 'pending_plan_changed'; planText: string | undefined }
  | { type: 'permission_mode_changed'; mode: PluginSettings['permissionMode'] | undefined }
  | { type: 'plan_transition_error'; error: Error }
  | { type: 'question_ready'; questions: AskQuestion[] }
  | { type: 'pending_question_changed'; questions: AskQuestion[] | undefined }
  | { type: 'capabilities_discovered'; models: import('@anthropic-ai/claude-agent-sdk').ModelInfo[]; agents: import('@anthropic-ai/claude-agent-sdk').AgentInfo[] }
  | { type: 'elicitation_request'; request: import('@anthropic-ai/claude-agent-sdk').ElicitationRequest; signal: AbortSignal; respond: (result: import('@anthropic-ai/claude-agent-sdk').ElicitationResult) => void }
  | { type: 'harness_switching'; targetHarness: AgentHarness }
  | { type: 'harness_changed'; sourceHarness: AgentHarness; targetHarness: AgentHarness };

/**
 * Structural equality for the small, plain-data poll payloads (StatusTag[] /
 * GitDiffInfo) that the status-line and git-diff poll services re-apply on
 * every pass. These are tiny arrays/objects of primitives, so a JSON.stringify
 * compare is both correct and cheap; it lets applyStatusTags/applyGitDiff skip
 * a redundant emit (and the Kanban rebuild it triggers) on a no-op re-apply.
 * `undefined` (no prior value) and any concrete payload compare as unequal, so
 * the first real apply always emits.
 */
function payloadsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export class ThreadManager {
  private threads: Map<string, Thread> = new Map();
  private agentRuns = new AgentRunStore();
  private selectedAgentRuns = new Map<string, string>();
  private projects: Map<string, Project> = new Map();
  /**
   * One long-lived `ThreadSession` per thread (ADR-0002 §2), lazily created
   * on the thread's first message and reused across every subsequent turn.
   * Replaces the old `sessions` (turn in flight) + `lingeringSessions`
   * (result landed but a background task still streaming a further
   * generation) two-map model — there is only ever one `Query` per thread
   * now, so there is nothing for a second session to race for its stdin.
   * An entry here means the thread has a live subprocess; it stays in the
   * map (idle or busy) until the thread is deleted or the plugin shuts
   * down — `session.turnInFlight` (see `isRunning()`) is what distinguishes
   * "busy right now" from "warm but idle."
   */
  private sessions: Map<string, HarnessSession> = new Map();
  /** Last activity timestamp (ms) for each live session in `this.sessions`, used by the idle reaper and LRU cap. */
  private sessionLastActiveAt: Map<string, number> = new Map();
  private idleReaperTimer: ReturnType<typeof setInterval> | null = null;
  private codexNetworkUpdateTails = new Map<string, Promise<void>>();
  /** Threads whose live session must be rebuilt at the next safe turn boundary (see requestSessionRestart). */
  private sessionRestartRequested = new Set<string>();
  /**
   * Plugin-owned loopback MCP servers (Google Workspace, OAuth proxies) for a
   * thread. Their URLs/capability secrets live only in memory and change when a
   * proxy restarts, so a session built before that holds dead configs. Set by
   * main.ts; absent in tests/other hosts, which disables stale detection.
   */
  proxyMcpServersForThread: ((threadId: string) => Record<string, unknown>) | undefined = undefined;
  /** Signature of the proxy-owned MCP config each live session was built with. */
  private sessionMcpSignatures = new WeakMap<HarnessSession, string>();
  /** Signature at which a status-triggered rebuild already happened, to stop rebuild loops on a persistently failing server. */
  private statusRebuildSignatures = new Map<string, string>();
  /**
   * Initialization context cannot be mutated on a live Claude or Codex
   * adapter. Track the goal revision each adapter was built with and retire it
   * only at a safe boundary. A pending kickoff is revision-scoped, making
   * rapid replacements last-write-wins.
   */
  private goalContextStates: Map<string, GoalContextState> = new Map();
  /**
   * Per-thread accumulator for inline images returned by a tool result,
   * flushed onto the next assistant message. Previously a local variable
   * scoped to one `sendMessage()`/`ClaudeSession.run()` call; now instance
   * state because `SessionCallbacks` are built once per `ThreadSession`
   * (`start()`/`restart()`) and reused across every turn of that session,
   * not rebuilt per turn.
   */
  /** Records announced via onToolUse that haven't received a result yet, by toolUseId. */
  private liveToolRecords: Map<string, ToolCallRecord> = new Map();
  private pendingToolResultImages: Map<string, Array<{ mediaType: string; data: string }>> = new Map();
  /**
   * Per-thread tracking of background (skipTranscript) tasks that have
   * started but not yet notified completion, so `onDone` can persist them to
   * `thread.pendingBackgroundTasks` for polling resumption. Same rationale
   * as `pendingToolResultImages` above — moved from a per-turn local to
   * instance state now that callbacks outlive a single turn.
   */
  private activeBgTasks: Map<string, Map<string, { description: string; startedAt: number }>> = new Map();
  /**
   * IDs of user messages pushed to `thread.messages` since the last settled
   * generation (onDone/onInterrupted/onError) for this thread. Under the old
   * per-turn model, `onInterrupted` only ever needed to roll back the single
   * `userMsg` pushed by that turn's own `sendMessage()` call, matched by
   * exact id. Under ADR-0002 §2's confirmed always-safe-to-send() model,
   * `sendMessage()` no longer gates on "busy," so a follow-up (or a second,
   * third, ...) user message can land — and get pushed to `thread.messages`
   * — before a single generation's `result`/interrupt settles it. If an
   * interrupt then lands, ALL of those unresolved messages need to be
   * rolled back, not just the last one, or an earlier one is left sitting
   * in the transcript looking like it was successfully sent and answered
   * when it was never actually processed.
   */
  private pendingUserMessageIds: Map<string, string[]> = new Map();
  private queuedMessages: Map<string, { text: string; images?: ImageAttachment[] }[]> = new Map();
  private harnessSwitches = new Set<string>();
  /** In-memory one-shot claim; durable handoff remains until target completion. */
  private claimedHarnessHandoffs = new Set<string>();
  /** Threads draining rejected-plan feedback in FIFO order. */
  private releasingPlanFeedback = new Set<string>();
  private threadActivity: Map<string, string> = new Map();
  private pendingPermissions: Map<string, { toolName: string; detail: string; promptId?: number }> = new Map();
  /** Monotonic per-prompt id: tells the prompt a UI showed from the next queued one with identical tool + detail. */
  private permissionPromptSeq = 0;
  private permissionResolvers: Map<string, (allow: boolean) => void> = new Map();
  /**
   * Tail of each thread's permission-prompt chain. `pendingPermissions` and
   * `permissionResolvers` are single-slot per thread, so parallel tool calls
   * (e.g. two `Read`s) must be prompted one at a time — otherwise the second
   * request overwrites the first's slot and orphans its resolver/UI card.
   */
  private permissionQueue: Map<string, Promise<unknown>> = new Map();
  /**
   * Same single-slot problem for AskUserQuestion (`pendingQuestionResolvers`
   * and `thread.pendingQuestions` are per-thread): chain parallel questions.
   * `questionInterruptEpoch` lets interrupt() drop queued questions instead of
   * having each one pop up after the user pressed stop.
   */
  private questionQueue: Map<string, Promise<unknown>> = new Map();
  private questionInterruptEpoch: Map<string, number> = new Map();
  /**
   * In-memory store for pending AskUserQuestion answer resolvers, keyed by
   * thread ID. Mirrors `permissionResolvers` — the *state* (the questions
   * themselves) is persisted on `thread.pendingQuestions` like `pendingPlan`,
   * but the live resolver can only exist while the session is actively
   * awaiting the answer. `hasPendingQuestion` is keyed off this map's
   * presence rather than a parallel state map, since the question content
   * itself already lives on `thread.pendingQuestions`.
   */
  private pendingQuestionResolvers: Map<string, (answers: Record<string, string>) => void> = new Map();
  /** Remote permission resolvers keyed by requestId (used by RelayClient). */
  private remotePermissionResolvers: Map<string, (allow: boolean) => void> = new Map();
  /** Remote question resolvers keyed by requestId (used by RelayClient). */
  private remoteQuestionResolvers: Map<string, (answers: Record<string, string>) => void> = new Map();
  private listeners: Set<ThreadStateListener> = new Set();
  private settings: PluginSettings;
  mcpServers: Record<string, McpServerConfig> | undefined = undefined;
  /**
   * When set, called before each session run to produce per-thread MCP server configs.
   * Preferred over `mcpServers` when present — allows baking a thread-specific callback
   * (e.g. onSetCwd) into the server without shared mutable state across concurrent threads.
   */
  mcpServerFactory: ((threadId: string, initialCwd: string) => Record<string, McpServerConfig>) | undefined = undefined;
  /** Human-readable plugin host injected into new session context. */
  hostName: 'Geode' | 'Obsidian' = 'Obsidian';
  /**
   * Where remote threads get their daemon connection (`HarnessFactory`). Left
   * undefined on hosts that cannot reach a daemon; a remote thread then fails
   * to start with a clear error instead of silently running locally.
   */
  remoteDaemons: RemoteDaemonResolver | undefined = undefined;
  /**
   * Managed policy (docs/managed-policy.md). Left undefined on hosts without it (the daemon, tests): no restriction.
   * Every thread start, resume, move and harness switch asks it FRESH; nothing is decided from settings.
   */
  managedPolicy: ManagedPolicySource | undefined = undefined;
  /** Last MCP server status reported by each daemon's sessions (shown in the daemon's settings). */
  daemonMcpStatus: DaemonMcpStatusStore | undefined = undefined;
  /**
   * Awaited before a remote thread with no live session sends, so a daemon this app manages (the local container)
   * can be started on first use. A rejection becomes the send's error, shown to the user verbatim.
   */
  beforeRemoteSend: ((daemonId: string, threadId: string) => Promise<void>) | undefined = undefined;
  /**
   * What the managed local daemon was prepared with for this thread's next session (`beforeRemoteSend` computes it):
   * the credential kind holding the session environment and the skill plugin directories copied there.
   */
  remoteSessionExtras: ((threadId: string) => { envKind?: string; pluginPaths?: string[] } | undefined) | undefined = undefined;
  /**
   * Builds the host tools (vault, workspace, threads, Google, ...) a remote thread's daemon may call back into,
   * bound to this thread. Set by the plugin; absent on hosts that cannot serve them.
   */
  remoteHostToolsFactory: ((threadId: string, thread: Thread, hostExecPolicy: HostExecPolicyAccess) => RemoteHostTools | undefined) | undefined = undefined;
  /** Calls in flight across every remote thread (shared cap, see HostToolExecutor). */
  private readonly hostToolSlots = new HostToolSlots();
  /** Last dropped-MCP notice shown per thread, so it appears again only when the set changes. */
  /**
   * When set, called before each session run to resolve secret env var values from
   * the OS keychain. Returns a plain key-value map that is merged into the session
   * environment. Only ever called at session start — values are not cached or stored.
   *
   * Takes the resolving thread's `projectId` (undefined for project-less
   * threads) so the resolver can apply `PluginSettings.secretEnvScopes` —
   * see `secretUtils.isSecretVisibleToProject`.
   */
  secretEnvResolver: ((projectId?: string) => Record<string, string>) | undefined = undefined;
  /**
   * Environment additions that wire host git/gh to Geode's GitHub connection
   * (credential helper + gh wrapper + commit identity — never the token). Sync
   * because it runs while building session options; `main.ts` backs it with a
   * runtime dir that is kept fresh out of band. Additions sit UNDER user secrets.
   */
  githubEnvResolver: ((cwd: string, baseEnv: Record<string, string | undefined>) => Record<string, string>) | undefined = undefined;
  permissionHandler: (threadId: string, toolName: string, detail: string) => Promise<boolean> = async () => false;

  /**
   * Raises a permission card for a thread through the same bookkeeping and UI
   * path as SDK tool-permission requests (pending state, permission_request /
   * permission_resolved events, resolver cleanup). Used by host-side gates such
   * as cross-project threads_create that need a human decision on behalf of a thread.
   */
  requestToolApproval(threadId: string, toolName: string, detail: string): Promise<boolean> {
    return this.enqueuePermissionPrompt(threadId, toolName, detail);
  }
  questionHandler: (threadId: string, questions: AskQuestion[]) => Promise<Record<string, string>> = async () => ({});
  openNewTabHandler: (title?: string, initialPrompt?: string) => Promise<{ threadId: string; title: string }> = async (title) => ({ threadId: '', title: title ?? 'New Thread' });
  vaultRoot = '';

  private localSkillsRoot(): string {
    if (!this.vaultRoot) return '';
    try { return resolveLocalSkillsRoot(this.vaultRoot, this.settings.localSkillsFolder ?? 'Skills', externalSkillRoots(this.settings.skillSources)); }
    catch (error) { console.warn('[ClaudeThreads] Local skills unavailable:', error); return ''; }
  }
  /**
   * Absolute filesystem path to this plugin's installed directory (vaultRoot +
   * manifest.dir), set once from main.ts alongside vaultRoot. Used to resolve
   * peer-contributed skills under <pluginResourceDir>/.peer-skills/. Empty until
   * main.ts sets it (e.g. in tests).
   */
  pluginResourceDir = '';
  /**
   * In-memory store for the live approve/reject callbacks from a plan_ready event.
   * Keyed by thread ID. NOT serialized to JSON — only set while the session is
   * actively waiting for the user to act on the plan card.
   */
  private pendingPlanResolvers: Map<string, { approve: (edited?: string) => void; reject: () => boolean }> = new Map();
  /**
   * Central per-thread activity heartbeat: `Date.now()` of the last
   * progress-bearing event (token, tool_use, streaming_start, message, task
   * start/progress, compact) fanned out through `emit()`. Read by
   * `msSinceActivity`/`isRunStale` so views can pause the spinner of a thread
   * that is `isRunning` but making no progress. Not serialized — a reload
   * starts every thread fresh (and a reloaded thread is not `isRunning`).
   */
  private lastActivityAt: Map<string, number> = new Map();
  /** Appends each thread's raw SDK event stream to a per-thread JSONL log. */
  private rawLogWriter: RawLogWriter;
  /** Writes message images out to vault attachment files (ADR-0003, PR 1). */
  private attachmentWriter: AttachmentStore;
  /** 160px gallery thumbnails: capture-time generation plus lazy backfill (desktop only). */
  private thumbnails: ThumbnailService;
  /** Injectable filesystem for artifact-storage GC; defaults to the real one. */
  artifactStorageFs?: ArtifactStorageFs;
  /**
   * Settles once the artifact-storage cleanup fired by every deletion so far has
   * finished. Production ignores this — deletion stays synchronous and never
   * fails on cleanup. It exists so callers that need to observe the filesystem
   * afterwards can await the real work instead of sleeping for a guessed
   * interval, which is inherently racy on a loaded machine.
   */
  artifactCleanupSettled: Promise<void> = Promise.resolve();

  /**
   * `attachmentStore` is the host's image-file writer (see `src/host/`). The
   * default leaves images inline, which is the behavior in tests and on mobile.
   */
  constructor(
    settings: PluginSettings,
    attachmentStore: AttachmentStore = NULL_ATTACHMENT_STORE,
    thumbnailGenerator: ThumbnailGenerator = NULL_THUMBNAIL_GENERATOR,
  ) {
    this.settings = settings;
    this.rawLogWriter = new RawLogWriter(
      () => this.vaultRoot,
      () => this.settings.vaultFolder,
    );
    this.attachmentWriter = attachmentStore;
    this.thumbnails = new ThumbnailService({ generate: thumbnailGenerator, store: attachmentStore, log: debugLog });
  }

  updateSettings(settings: PluginSettings): void {
    this.settings = settings;
  }

  // ── clock ──────────────────────────────────────────────────────────────────
  //
  // Every timestamp a session callback stamps onto the transcript (message and
  // compact-marker `timestamp`, `updatedAt`, agent-run events, auth banner) comes
  // from `now()`, never `Date.now()` directly. A live event is stamped with real
  // time. An event REPLAYED from a remote daemon's journal (a turn that finished
  // while this app was closed) is delivered through `runAtTime(ts, ...)` so it
  // keeps the time it actually happened, instead of every message of a
  // transcript replayed hours later reading "just now".

  /** Wall clock; replaceable so tests can run time forward without sleeping. */
  clock: () => number = () => Date.now();
  private clockOverride: number | null = null;

  /** The time to stamp onto whatever a session callback is recording right now. */
  now(): number {
    return this.clockOverride ?? this.clock();
  }

  /**
   * Run `fn` (synchronously) with `now()` pinned to `ts`. Pinning is clamped to the
   * real clock so a daemon whose clock runs ahead cannot stamp the future. Nests;
   * the previous pin is always restored.
   */
  runAtTime<T>(ts: number, fn: () => T): T {
    const previous = this.clockOverride;
    this.clockOverride = Number.isFinite(ts) ? Math.min(ts, this.clock()) : previous;
    try {
      return fn();
    } finally {
      this.clockOverride = previous;
    }
  }

  /** `updatedAt` only ever moves forward: replaying an old event must not make a thread look stale. */
  private touch(thread: Thread): void {
    thread.updatedAt = Math.max(thread.updatedAt ?? 0, this.now());
  }

  /**
   * Reads parsed entries from a thread's raw JSONL log. Filters by `type` then
   * tails to the most recent `limit` entries. Returns null if no log exists.
   */
  readRawLog(
    threadId: string,
    opts?: { limit?: number; type?: string },
  ): Promise<{ path: string; total: number; returned: number; entries: unknown[] } | null> {
    return this.rawLogWriter.read(threadId, opts);
  }

  getRawLogTraceMetadata(threadId: string): Promise<RawLogTraceMetadata | null> {
    return this.rawLogWriter.getTraceMetadata(threadId);
  }

  readRawLogTraceChunk(
    threadId: string,
    options: { byteOffset: number; eventIndex: number; limit: number },
  ): Promise<RawLogTraceChunk | null> {
    return this.rawLogWriter.readTraceChunk(threadId, options);
  }

  /**
   * True when a thread's externalized images may have their decoded bytes
   * dropped from memory: desktop store that can read files back, and not a
   * private thread (private threads never externalize). Mobile and hosts with
   * no store keep bytes, since they cannot resolve a desktop attachment path.
   */
  private canDropImageBytes(threadId: string): boolean {
    if (!this.attachmentWriter.isDesktop() || !this.attachmentWriter.readBase64) return false;
    return !this.threads.get(threadId)?.private;
  }

  /** Reads one externalized image back from disk as base64 (null when unavailable). */
  loadImageBase64(path: string): Promise<string | null> {
    return this.attachmentWriter.readBase64?.(path) ?? Promise.resolve(null);
  }

  /**
   * Returns `msg` with `images[].base64` restored from disk for any path-backed
   * image whose bytes were dropped from memory (relay/mobile needs inline
   * bytes). The live message is never mutated; returns `msg` itself when
   * nothing needs loading. An image that can't be read keeps no bytes.
   */
  async withImageBytes(msg: ChatMessage): Promise<ChatMessage> {
    if (!msg.images?.some((img) => !img.base64 && img.path)) return msg;
    const images = await Promise.all(
      msg.images.map(async (img) => {
        if (img.base64 || !img.path) return img;
        const base64 = await this.loadImageBase64(img.path);
        return base64 ? { ...img, base64 } : img;
      }),
    );
    return { ...msg, images };
  }

  /**
   * Externalize a finalized message's images to vault attachment files, setting
   * `path` on each ref once written. When bytes can be recovered from the file
   * (see `canDropImageBytes`) the in-memory base64/data is then dropped so the
   * renderer heap stops holding it; render resolves the file URL and relay /
   * retry read it back lazily. Fire-and-forget: writes run off the session hot
   * path and the serialize step drops base64 from data.json either way. No-op
   * off desktop.
   */
  private externalizeMessageImages(threadId: string, message: ChatMessage): void {
    if (!this.attachmentWriter.isDesktop()) return;
    if (this.threads.get(threadId)?.private) return;
    message.images?.forEach((img, index) => {
      if (img.base64 && !img.path) {
        void this.attachmentWriter
          .write(threadId, message.id, index, img.mediaType, img.base64)
          .then((p) => {
            if (!p) return;
            img.path = p;
            if (this.canDropImageBytes(threadId)) delete img.base64;
          });
      }
    });
    message.toolResultImages?.forEach((img, index) => {
      if (img.data && !img.path) {
        const data = img.data;
        void this.attachmentWriter
          .write(threadId, message.id, index, img.mediaType, data)
          .then(async (p) => {
            if (!p) return;
            img.path = p;
            // Gallery thumbnail sidecar, after the full image is safely on disk.
            // Needs the bytes, so the drop waits for it; a failed thumbnail is
            // regenerated lazily from the file (ensureImageThumbnail).
            try {
              const tp = await this.thumbnails.ensure({
                threadId,
                messageId: message.id,
                index,
                source: { mediaType: img.mediaType, base64: data },
              });
              if (tp) img.thumbPath = tp;
            } catch (err) {
              debugLog('[ClaudeThreads] thumbnail generation failed:', String(err));
            } finally {
              if (this.canDropImageBytes(threadId)) delete img.data;
            }
          });
      }
    });
  }

  /**
   * Lazy gallery backfill: make sure one tool-result image has a thumbnail
   * sidecar, generating it from `sourceUrl` (the full-size file's resource URL)
   * when only the path exists. Returns the thumbnail's vault path, or null when
   * unavailable (mobile, private thread, generation failed): callers then fall
   * back to the full image. Bounded to 2 concurrent jobs by ThumbnailService.
   */
  async ensureImageThumbnail(
    threadId: string,
    messageId: string,
    index: number,
    sourceUrl?: string,
  ): Promise<string | null> {
    const thread = this.threads.get(threadId);
    if (!thread || thread.private) return null;
    const img = thread.messages.find((m) => m.id === messageId)?.toolResultImages?.[index];
    if (!img) return null;
    if (img.thumbPath) return img.thumbPath;
    const tp = await this.thumbnails.ensure({
      threadId,
      messageId,
      index,
      isPrivate: thread.private,
      source: { mediaType: img.mediaType, base64: img.data, url: img.data ? undefined : sourceUrl },
    });
    if (tp) img.thumbPath = tp;
    return tp;
  }

  /**
   * One-time backfill (ADR-0003, PR 1): walk every loaded thread's inline image
   * bytes, write each to a vault attachment file, and set its `path`. The file
   * is written FIRST, then `path` is set, so a crash in between just retries
   * next launch (idempotent, since an existing correct file is overwritten). Returns
   * the number of images externalized. No-op off desktop.
   */
  async backfillExternalizeImages(): Promise<number> {
    if (!this.attachmentWriter.isDesktop()) return 0;
    const pending = collectPendingImageExternalizations(this.getThreads());
    let count = 0;
    for (const item of pending) {
      // eslint-disable-next-line no-await-in-loop
      const p = await this.attachmentWriter.write(
        item.threadId,
        item.messageId,
        item.index,
        item.mediaType,
        item.base64,
      );
      if (p) {
        item.setPath(p);
        if (this.canDropImageBytes(item.threadId)) item.clearBytes();
        count++;
      }
    }
    return count;
  }

  // ── Projects ────────────────────────────────────────────────────────────────

  loadProjects(projects: Project[]): void {
    for (const p of projects) {
      this.projects.set(p.id, p);
    }
  }

  getProjects(): Project[] {
    return Array.from(this.projects.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  getProject(id: string): Project | undefined {
    return this.projects.get(id);
  }

  createProject(name: string, vaultFolder: string, description?: string, cwdOverride?: string, overviewPath?: string): Project {
    const project: Project = {
      id: crypto.randomUUID(),
      name: name.trim() || 'Untitled Project',
      description,
      vaultFolder: vaultFolder.trim(),
      cwdOverride,
      overviewPath: overviewPath?.trim() || undefined,
      orchestratorEnabled: true,
      createdAt: Date.now(),
    };
    this.projects.set(project.id, project);
    this.emit('', { type: 'projects_changed' });
    return project;
  }

  updateProject(id: string, updates: Partial<Omit<Project, 'id' | 'createdAt'>>): Project {
    const project = this.projects.get(id);
    if (!project) throw new Error(`Project not found: ${id}`);
    Object.assign(project, updates);
    this.emit('', { type: 'projects_changed' });
    return project;
  }

  deleteProject(id: string): void {
    const project = this.projects.get(id);
    if (!project) return;
    project.orchestratorThreadId = undefined;
    // Detach threads that belonged to this project
    for (const thread of this.threads.values()) {
      if (thread.projectId === id) {
        delete thread.proposedReply;
        delete thread.pendingDecisions;
        this.setThreadProject(thread.id, null);
      }
    }
    this.projects.delete(id);
    this.emit('', { type: 'projects_changed' });
  }

  /**
   * Returns the resolved filesystem cwd for a project. Uses cwdOverride if
   * set, otherwise joins vaultRoot + vaultFolder.
   */
  getProjectCwd(project: Project): string {
    if (project.cwdOverride) return project.cwdOverride;
    if (!this.vaultRoot) return project.vaultFolder;
    const path = require('path') as typeof import('path');
    return path.join(this.vaultRoot, project.vaultFolder);
  }

  /** Sync read of a vault-relative file; undefined if missing or no vault root. Errors propagate to readProjectOverview, which swallows them. */
  private readVaultFileSync(vaultRelativePath: string): string | undefined {
    if (!this.vaultRoot) return undefined;
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const abs = path.join(this.vaultRoot, vaultRelativePath);
    if (!fs.existsSync(abs)) return undefined;
    return fs.readFileSync(abs, 'utf8');
  }

  /** Assign or detach a thread from a Project, optionally aligning its cwd. */
  setThreadProject(id: string, projectId: string | null, alignCwd = false): void {
    const thread = this.threads.get(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const project = projectId === null ? undefined : this.projects.get(projectId);
    if (projectId !== null && !project) throw new Error(`Project not found: ${projectId}`);
    if (id === this.settings.orchestratorThreadId && projectId !== null) {
      throw new Error('The Portfolio orchestrator cannot be assigned to a Project.');
    }
    const ownedProject = this.getProjects().find(candidate => candidate.orchestratorThreadId === id);
    if (ownedProject && projectId !== ownedProject.id) {
      throw new Error('A Project orchestrator cannot be reassigned or detached while referenced by its Project.');
    }

    const changed = thread.projectId !== (projectId ?? undefined);
    thread.projectId = projectId ?? undefined;
    if (changed) {
      delete thread.proposedReply;
      delete thread.pendingDecisions;
    }
    thread.updatedAt = Date.now();
    this.emit(id, { type: 'project_changed' });
    // A remote thread's cwd is a path on the daemon's machine; a Project's folder is local.
    if (alignCwd && project && !thread.remote) this.setThreadCwd(id, this.getProjectCwd(project));
  }

  // ── Threads ──────────────────────────────────────────────────────────────────

  loadThreads(threads: Thread[], notify = false): void {
    for (const t of threads) {
      // Threads saved while per-thread sandbox VMs existed carry a now-inert VM mode.
      stripLegacySandboxThreadFields(t);
      // Threads saved before multi-harness support are Claude sessions.
      if (!t.agentHarness) t.agentHarness = 'claude';
      // Migrate threads persisted before status was introduced.
      if (!t.status) t.status = 'waiting';
      // Migrate threads persisted before updatedAt was introduced so that the
      // Kanban byRecency sort never sees undefined (NaN comparisons break sort).
      if (!t.updatedAt) t.updatedAt = t.createdAt;
      if (t.agentRuns?.length) this.agentRuns.restore(t.id, t.agentRuns);
      this.threads.set(t.id, t);
    }
    if (notify && threads.length > 0) {
      this.emit('', { type: 'threads_loaded', threadIds: threads.map((thread) => thread.id) });
    }
  }

  getThreads(): Thread[] {
    return Array.from(this.threads.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  getThreadsByProject(projectId: string | null): Thread[] {
    const all = this.getThreads();
    if (projectId === null) return all;
    return all.filter((t) => t.projectId === projectId);
  }

  /**
   * A thread hosted on a daemon. Its permission requests come from another machine (or from tools that act on this
   * one on a daemon's behalf), and the tool name on the card is the daemon's word. "Always Allow" therefore works
   * only per daemon (see getRemoteScope and remoteAlwaysAllow.ts): a remote thread is never pre-approved by the
   * local list or the trusted built-ins, and a daemon's list never applies to local threads or other daemons.
   */
  isRemoteThread(threadId: string): boolean {
    return !!this.getThread(threadId)?.remote;
  }

  /** The Always Allow scope of a thread: its daemon, or null for a local thread. */
  getRemoteScope(threadId: string): { daemonId: string } | null {
    return alwaysAllowScopeFor(this.getThread(threadId)?.remote);
  }

  getThread(id: string): Thread | undefined {
    return this.threads.get(id);
  }

  /**
   * Tool-result images that have arrived but are not yet attached to a persisted
   * message (they land on the NEXT assistant message). The chat's browser session
   * card reads these to show a fresh screenshot before that message exists.
   */
  getPendingToolResultImages(id: string): ReadonlyArray<{ mediaType: string; data: string }> {
    return this.pendingToolResultImages.get(id) ?? [];
  }

  /** A single source of truth for whether a thread can safely change providers. */
  getHarnessSwitchBlockReason(id: string): string | undefined {
    const thread = this.threads.get(id);
    if (!thread) return 'Thread not found.';
    if (this.harnessSwitches.has(id)) return 'A harness switch is already in progress.';
    if (this.isRunning(id)) return 'Wait for the active turn to finish.';
    if (this.pendingUserMessageIds.get(id)?.length || this.getQueuedCount(id) > 0) return 'Wait for queued messages to finish.';
    if (this.hasPendingPermission(id)) return 'Resolve the pending permission request first.';
    if (this.hasPendingQuestion(id)) return 'Answer the pending question first.';
    if (this.hasPendingPlan(id)) return 'Approve or reject the pending plan first.';
    if (this.releasingPlanFeedback.has(id)) return 'Wait for plan feedback to finish.';
    const goal = this.goalContextStates.get(id);
    if (goal && (goal.processing || goal.refreshRequested || goal.persistencePendingRevision !== undefined || goal.desiredRevision !== goal.appliedRevision)) {
      return 'Wait for the goal context transition to finish.';
    }
    if (this.hasActiveBackgroundTasks(id)) return 'Wait for background tasks and agents to finish.';
    return undefined;
  }

  /** Transactionally changes the provider that owns the next native session. */
  async switchHarness(
    id: string,
    targetHarness: AgentHarness,
    persist: () => Promise<void>,
  ): Promise<void> {
    const thread = this.threads.get(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const sourceHarness = thread.agentHarness ?? 'claude';
    if (sourceHarness === targetHarness) return;
    // The new harness must be allowed where the thread runs.
    if (this.managedPolicy) await this.assertLaunchAllowedNow(policyTargetOfThread(thread, this.remoteDaemons), targetHarness);
    // A remote thread hands off like a local one: the daemon closes the old harness's session and the next send opens
    // the new harness's on the same daemon. Only a harness the daemon offers can be chosen.
    if (thread.remote) this.assertDaemonOffersHarness(thread.remote.daemonId, targetHarness);
    const blocked = this.getHarnessSwitchBlockReason(id);
    if (blocked) throw new Error(blocked);

    const snapshot = {
      agentHarness: thread.agentHarness, sessionGeneration: thread.sessionGeneration,
      sessionId: thread.sessionId, model: thread.model, activeModel: thread.activeModel, usageSnapshot: thread.usageSnapshot,
      tasks: thread.tasks, pendingBackgroundTasks: thread.pendingBackgroundTasks,
      recap: thread.recap, lastError: thread.lastError,
      updatedAt: thread.updatedAt,
      pendingHarnessHandoff: thread.pendingHarnessHandoff,
      messages: thread.messages.map(message => ({ ...message })),
    };
    this.harnessSwitches.add(id);
    this.emit(id, { type: 'harness_switching', targetHarness });
    let firstPersistenceCommitted = false;
    try {
      // Confirmation may have taken time; the caller invokes this only after it,
      // so revalidation here is the transaction's race boundary.
      const reblocked = this.getHarnessSwitchBlockReasonIgnoringSelf(id);
      if (reblocked) throw new Error(reblocked);
      for (const message of thread.messages) {
        if (message.role === 'assistant' && !message.agentHarness) message.agentHarness = sourceHarness;
      }
      thread.sessionGeneration = (thread.sessionGeneration ?? 0) + 1;
      thread.agentHarness = targetHarness;
      delete thread.sessionId;
      delete thread.model;
      delete thread.activeModel;
      delete thread.usageSnapshot;
      delete thread.tasks;
      delete thread.pendingBackgroundTasks;
      delete thread.recap;
      delete thread.lastError;
      thread.pendingHarnessHandoff = createHarnessHandoff(thread, sourceHarness, targetHarness);
      thread.updatedAt = Date.now();
      await persist();
      firstPersistenceCommitted = true;
      if (this.threads.get(id) !== thread || !this.harnessSwitches.has(id)) {
        throw new Error('Thread was deleted while the harness switch was being saved.');
      }
      const oldSession = this.sessions.get(id);
      if (oldSession) oldSession.close();
      this.deleteSession(id);
      this.selectedAgentRuns.delete(id);
      this.emit(id, { type: 'harness_changed', sourceHarness, targetHarness });
    } catch (error) {
      if (this.threads.get(id) === thread) {
        Object.assign(thread, snapshot);
        if (snapshot.sessionId === undefined) delete thread.sessionId;
        if (snapshot.model === undefined) delete thread.model;
        if (snapshot.activeModel === undefined) delete thread.activeModel;
        if (snapshot.usageSnapshot === undefined) delete thread.usageSnapshot;
        if (snapshot.tasks === undefined) delete thread.tasks;
        if (snapshot.pendingBackgroundTasks === undefined) delete thread.pendingBackgroundTasks;
        if (snapshot.recap === undefined) delete thread.recap;
        if (snapshot.lastError === undefined) delete thread.lastError;
        if (snapshot.pendingHarnessHandoff === undefined) delete thread.pendingHarnessHandoff;
      } else if (firstPersistenceCommitted) {
        // The first save may have captured the provisional switched thread.
        // Persist the now-authoritative deletion before returning the failure.
        try {
          await persist();
        } catch (compensationError) {
          const combined = new Error(
            `Thread deletion was not durably saved after harness-switch compensation failure: ${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
          ) as Error & { errors: unknown[] };
          combined.errors = [error, compensationError];
          throw combined;
        }
      }
      throw error;
    } finally {
      this.harnessSwitches.delete(id);
      if (this.threads.has(id)) await this.flushQueuedMessages(id);
    }
  }

  /**
   * Moves a thread between this computer and a daemon (the managed local daemon, or any configured one), the
   * way the removed per-thread sandbox VM's "Run in" switch did: the conversation stays, and because a native session
   * cannot be resumed across machines it is dropped and a same-harness handoff (summary plus transcript
   * references) carries the conversation to the new place. Works for every harness (the thread keeps its own);
   * a daemon is refused when it is known not to offer that harness. Takes effect on the next message.
   */
  async moveThreadExecution(
    id: string,
    target: { kind: 'daemon'; daemonId: string; remoteCwd: string; clientId: string } | { kind: 'host'; cwd: string },
    persist: () => Promise<void>,
  ): Promise<void> {
    const thread = this.threads.get(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const harness: AgentHarness = thread.agentHarness ?? 'claude';
    // The destination must be allowed for this thread's harness (moving to this computer is a target too).
    if (this.managedPolicy) await this.assertLaunchAllowedNow(this.policyTargetFor(target.kind === 'daemon' ? target.daemonId : undefined), harness);
    if (target.kind === 'daemon') this.assertDaemonOffersHarness(target.daemonId, harness);
    if (target.kind === 'daemon' && thread.remote?.daemonId === target.daemonId) return;
    if (target.kind === 'host' && !thread.remote) return;
    const blocked = this.getHarnessSwitchBlockReason(id);
    if (blocked) throw new Error(blocked);

    const snapshot = {
      remote: thread.remote, cwd: thread.cwd, originRepoPath: thread.originRepoPath, sessionGeneration: thread.sessionGeneration,
      sessionId: thread.sessionId, pendingHarnessHandoff: thread.pendingHarnessHandoff, updatedAt: thread.updatedAt,
    };
    this.harnessSwitches.add(id);
    try {
      if (target.kind === 'daemon') {
        thread.remote = { daemonId: target.daemonId, ownership: 'client', remoteCwd: target.remoteCwd, lastSeq: 0, ownerClientId: target.clientId };
        thread.cwd = target.remoteCwd;
      } else {
        delete thread.remote;
        thread.cwd = target.cwd;
      }
      delete thread.sessionId;
      delete thread.originRepoPath;
      thread.sessionGeneration = (thread.sessionGeneration ?? 0) + 1;
      thread.pendingHarnessHandoff = createHarnessHandoff(thread, harness, harness);
      thread.updatedAt = Date.now();
      await persist();
      if (this.threads.get(id) !== thread) throw new Error('Thread was deleted while the move was being saved.');
      const oldSession = this.sessions.get(id);
      if (oldSession) oldSession.close();
      this.deleteSession(id);
      this.selectedAgentRuns.delete(id);
      this.emit(id, { type: 'harness_changed', sourceHarness: harness, targetHarness: harness });
    } catch (error) {
      if (this.threads.get(id) === thread) {
        Object.assign(thread, snapshot);
        if (snapshot.remote === undefined) delete thread.remote;
        if (snapshot.sessionId === undefined) delete thread.sessionId;
        if (snapshot.originRepoPath === undefined) delete thread.originRepoPath;
        if (snapshot.pendingHarnessHandoff === undefined) delete thread.pendingHarnessHandoff;
      }
      throw error;
    } finally {
      this.harnessSwitches.delete(id);
      if (this.threads.has(id)) await this.flushQueuedMessages(id);
    }
  }

  private claimHarnessHandoff(id: string): Thread['pendingHarnessHandoff'] {
    const thread = this.threads.get(id);
    if (!thread?.pendingHarnessHandoff || this.claimedHarnessHandoffs.has(id)) return undefined;
    this.claimedHarnessHandoffs.add(id);
    return thread.pendingHarnessHandoff;
  }

  private releaseHarnessHandoffClaim(id: string): void {
    this.claimedHarnessHandoffs.delete(id);
  }

  private getHarnessSwitchBlockReasonIgnoringSelf(id: string): string | undefined {
    this.harnessSwitches.delete(id);
    const reason = this.getHarnessSwitchBlockReason(id);
    this.harnessSwitches.add(id);
    return reason;
  }

  private async flushQueuedMessages(id: string): Promise<void> {
    const queued = this.queuedMessages.get(id) ?? [];
    this.queuedMessages.delete(id);
    this.harnessSwitches.delete(id);
    this.claimedHarnessHandoffs.delete(id);
    for (const item of queued) {
      this.emit(id, { type: 'dequeued', text: item.text, images: item.images });
      try {
        await this.sendMessage(id, item.text, item.images);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The original caller already observed a successful queue operation,
        // so disposition failures must be surfaced asynchronously without
        // changing the outcome of the durable switch or stranding later items.
        this.emit(id, { type: 'notification', text: message, priority: 'high' });
      }
    }
  }

  getAgentRuns(threadId: string): AgentRun[] { return this.agentRuns.getByThread(threadId); }
  getAgentRun(agentRunId: string): AgentRun | undefined { return this.agentRuns.getById(agentRunId); }
  getSelectedAgentRun(threadId: string): string | undefined { return this.selectedAgentRuns.get(threadId); }
  selectAgentRun(threadId: string, agentRunId: string): void { this.selectedAgentRuns.set(threadId, agentRunId); this.emit(threadId, { type: 'agent_runs_changed', agentRuns: this.getAgentRuns(threadId) }); }

  /**
   * Drops the thread's selected agent. Used when the view self-heals a selection
   * that no longer matches a live run, so the child activity view falls back to
   * the main conversation instead of rendering an empty pane.
   */
  clearSelectedAgentRun(threadId: string): void {
    if (!this.selectedAgentRuns.delete(threadId)) return;
    this.emit(threadId, { type: 'agent_runs_changed', agentRuns: this.getAgentRuns(threadId) });
  }

  private persistAgentRuns(thread: Thread): void {
    thread.agentRuns = this.agentRuns.snapshot(thread.id);
    thread.updatedAt = Date.now();
    this.emit(thread.id, { type: 'agent_runs_changed', agentRuns: thread.agentRuns });
  }

  createThread(title: string, cwd?: string, projectId?: string, agentHarness?: AgentHarness, metadata?: Pick<Thread, 'origin' | 'externalJobId' | 'ephemeral' | 'background' | 'private'>): Thread {
    const thread: Thread = {
      id: crypto.randomUUID(),
      title: title || `Thread ${this.threads.size + 1}`,
      cwd: cwd ?? this.settings.defaultCwd,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectId,
      status: 'waiting',
      agentHarness: agentHarness ?? this.settings.agentHarness,
      ...metadata,
    };
    this.threads.set(thread.id, thread);
    this.emit(thread.id, { type: 'thread_created' });
    return thread;
  }

  /**
   * A thread whose session runs on the daemon `daemonId`, in `remoteCwd` on that
   * machine, with the user's chosen harness (Claude when none is given); `thread.cwd`
   * mirrors the remote path for display and is never touched on this disk.
   * Throws when the daemon is known not to offer that harness.
   */
  createRemoteThread(
    title: string,
    remote: { daemonId: string; remoteCwd: string; clientId: string; agentHarness?: AgentHarness },
    projectId?: string,
  ): Thread {
    const harness = remote.agentHarness ?? 'claude';
    // Best-effort (this method is synchronous): the last policy snapshot. The authoritative, fresh check is in
    // sendMessage and in the async callers that create threads (dispatchNewThread).
    assertLaunchAllowed(this.managedPolicy?.peek(), this.policyTargetFor(remote.daemonId), harness);
    this.assertDaemonOffersHarness(remote.daemonId, harness);
    const thread = this.createThread(title, remote.remoteCwd, projectId, harness);
    thread.remote = {
      daemonId: remote.daemonId,
      ownership: 'client',
      remoteCwd: remote.remoteCwd,
      lastSeq: 0,
      ownerClientId: remote.clientId,
    };
    return thread;
  }

  /** The harness a new local thread gets when none is chosen. */
  defaultHarness(): AgentHarness {
    return this.settings.agentHarness ?? 'claude';
  }

  /** A fresh policy read, taken in the call path that is about to start a session (no source: no restriction). */
  private async readLaunchPolicy(): Promise<LaunchPolicy> {
    return { policy: this.managedPolicy ? await this.managedPolicy.read() : undefined };
  }

  /** Throws `ManagedPolicyError` when `thread` may not run (or keep running) where and as it is configured. */
  private enforceLaunchPolicy(launch: LaunchPolicy, thread: Pick<Thread, 'remote' | 'agentHarness'>): void {
    assertLaunchAllowed(launch.policy, policyTargetOfThread(thread, this.remoteDaemons), thread.agentHarness ?? 'claude');
  }

  /** Where a thread would run if it were (re)configured to use `daemonId`, or this computer when undefined. */
  policyTargetFor(daemonId: string | undefined): PolicyTarget {
    return daemonId === undefined ? { kind: 'machine' } : this.remoteDaemons?.targetOf?.(daemonId) ?? { kind: 'remoteDaemon' };
  }

  /** Fresh answer to "may a thread of this harness run there?", for callers that create or reconfigure threads. */
  async checkLaunch(target: PolicyTarget, harness: AgentHarness): Promise<PolicyDecision> {
    return evaluateLaunch(await this.managedPolicy?.read(), target, harness);
  }

  /** Same as {@link checkLaunch} but throws `ManagedPolicyError`. */
  async assertLaunchAllowedNow(target: PolicyTarget, harness: AgentHarness): Promise<void> {
    assertLaunchAllowed(await this.managedPolicy?.read(), target, harness);
  }

  /**
   * Refuse a harness the daemon has told us it does not offer (an older daemon offers Claude only). A daemon whose
   * capabilities are not known yet is not blocked on a guess: `session.open` reports a refusal clearly.
   */
  assertDaemonOffersHarness(daemonId: string, harness: AgentHarness): void {
    const gate = gateHarness(harness, this.remoteDaemons?.capabilitiesOf?.(daemonId), this.remoteDaemons?.nameOf(daemonId) ?? daemonId);
    if (!gate.ok) throw new Error(gate.reason);
  }

  /**
   * After a restart: re-attach every remote thread whose turn was still running
   * when this process went away, so its transcript completes without anyone
   * opening the thread or sending a message. Attach-only: it never starts a
   * process on the daemon just to look at a finished turn.
   */
  resumeRemoteTurns(launch?: LaunchPolicy): string[] {
    const resumed: string[] = [];
    // The caller reads the policy fresh (this method is synchronous); without one, the last snapshot.
    const launchPolicy: LaunchPolicy = launch ?? { policy: this.managedPolicy?.peek() };
    for (const [id, thread] of this.threads) {
      if (!thread.remote?.turnPending || thread.status === 'archived' || this.sessions.has(id)) continue;
      // Attach-only still opens a connection to the daemon. A refused thread keeps `turnPending`, so it re-attaches
      // when the policy is relaxed; nothing is deleted.
      if (!evaluateLaunch(launchPolicy.policy, policyTargetOfThread(thread, this.remoteDaemons), thread.agentHarness ?? 'claude').allowed) continue;
      let session: HarnessSession;
      try {
        session = createHarnessSession(thread, this.settings, this.remoteDaemons, this.remoteHooks(thread, launchPolicy), process.env, launchPolicy);
      } catch (err) {
        // Daemon removed from Settings (or no resolver on this host): nothing to follow.
        console.warn(`[ClaudeThreads] cannot resume remote turn for "${thread.title}":`, err);
        delete thread.remote.turnPending;
        continue;
      }
      const options = this.buildThreadSessionOptions(id, thread, undefined, false);
      if (!options) continue;
      thread.status = 'active';
      this.registerSession(id, session, true);
      this.emit(id, { type: 'streaming_start' });
      resumed.push(id);
      session.start(options, { attachOnly: true }).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        thread.status = 'error';
        thread.lastError = error.message;
        this.deleteSession(id, session);
        this.emit(id, { type: 'error', error });
      });
    }
    return resumed;
  }

  private remoteHooks(thread: Thread, launch: LaunchPolicy): Pick<RemoteSessionDeps, 'onPendingChanged' | 'runAtTime' | 'hostTools' | 'hostToolSlots' | 'onNotice' | 'onCwdChanged' | 'hostName' | 'daemonName'> | undefined {
    if (!thread.remote) return undefined;
    const enabled = this.remoteDaemons?.hostToolsOf?.(thread.remote.daemonId)?.enabled === true;
    let hostTools: RemoteHostTools | undefined;
    try {
      hostTools = enabled ? this.remoteHostToolsFactory?.(thread.id, thread, {
        // What the policy said when this session was set up (decides whether the host_exec handler is even built) ...
        initial: hostExecState(launch.policy),
        // ... and a FRESH answer for every manifest and every call, so a policy change applies to a running session.
        current: async () => hostExecState(await this.managedPolicy?.read()),
      }) : undefined;
    } catch (err) {
      console.warn(`[ClaudeThreads] host tools unavailable for "${thread.title}":`, err);
    }
    return {
      onPendingChanged: () => this.emit(thread.id, { type: 'remote_pending_changed' }),
      runAtTime: (ts, fn) => this.runAtTime(ts, fn),
      ...(hostTools ? { hostTools } : {}),
      hostToolSlots: this.hostToolSlots,
      hostName: this.hostName,
      daemonName: this.remoteDaemons?.nameOf(thread.remote.daemonId) ?? thread.remote.daemonId,
      onNotice: (status, text) => this.addNoticeMessage(thread.id, status, text),
      // A worktree tool moved the session on the daemon: mirror the folder (same bookkeeping as a local cwd change).
      onCwdChanged: (cwd, origin) => this.setThreadCwd(thread.id, cwd, origin),
    };
  }

  /**
   * The host has durably saved this thread's state through `seq`: a remote session may release its
   * replay buffer up to there. `seq` is the cursor as it stood when the save was REQUESTED; the live
   * cursor may already be past what that save captured.
   */
  notifyThreadPersisted(id: string, seq?: number): void {
    this.sessions.get(id)?.notifyPersisted?.(seq);
  }

  /**
   * `artifactStorage` controls artifact directories: 'remove' (default, hard
   * delete / provisional rollback) garbage-collects hidden-root storage only;
   * 'keep' (archive) leaves all storage on disk so a restore finds its files.
   */
  deleteThread(id: string, options: { artifactStorage?: 'remove' | 'keep' } = {}): void {
    const thread = this.threads.get(id);
    // Hard-delete of a thread with no markdown note: remove its attachment dir.
    // On archive the thread has a `noteFile` (persistence.saveThread set it), and
    // a later PR embeds those images in the note, so keep the directory then.
    // Fire-and-forget so delete stays synchronous; no-op off desktop.
    if (thread && !thread.noteFile) {
      void this.attachmentWriter.removeThreadDir(id);
    }
    if (thread && options.artifactStorage !== 'keep') this.removeArtifactStorage(thread);
    const session = this.sessions.get(id);
    if (session) {
      session.close();
      this.deleteSession(id);
    }
    this.cancelPendingGoalContext(id);
    this.sessionAllow.clear(id);
    this.pendingToolResultImages.delete(id);
    this.activeBgTasks.delete(id);
    this.pendingUserMessageIds.delete(id);
    this.queuedMessages.delete(id);
    this.releasingPlanFeedback.delete(id);
    this.threadActivity.delete(id);
    this.lastActivityAt.delete(id);
    this.selectedAgentRuns.delete(id);
    this.threads.delete(id);
    this.emit(id, { type: 'thread_deleted' });
  }

  /**
   * Garbage-collects artifact storage belonging to a hard-deleted thread (ADR-0010).
   * Only roots under the hidden `.geode/artifacts/` are removed; roots in the
   * user-visible Artifacts folder are skipped (fail safe). Archive never calls this.
   *
   * Until `storageRoot` became host-visible, nothing owned these directories:
   * deleting a thread removed its attachment directory but left
   * `.geode/artifacts/<id>` on disk forever. Every root is re-validated against
   * the vault artifact root inside `removeStorageRoot` before anything is
   * removed, so a hand-edited or hostile record cannot aim the delete
   * elsewhere. Fire-and-forget, and a missing directory is not an error, so
   * deletion stays synchronous and never fails on cleanup.
   */
  private removeArtifactStorage(thread: Thread): void {
    const vaultRoot = this.vaultRoot;
    const roots = (thread.artifacts ?? []).map(artifact => artifact.storageRoot).filter((root): root is string => !!root);
    if (!vaultRoot || roots.length === 0) return;
    const pending = roots.map(root => removeStorageRoot(vaultRoot, root, this.artifactStorageFs, this.settings.visibleArtifactRoot, { hiddenOnly: true }).catch(() => undefined));
    // Chained rather than replaced, so awaiting after several deletions covers
    // all of them rather than only the most recent.
    this.artifactCleanupSettled = this.artifactCleanupSettled
      .then(() => Promise.all(pending))
      .then(() => undefined);
  }

  renameThread(id: string, title: string): void {
    const thread = this.threads.get(id);
    if (thread) {
      thread.title = title;
      thread.updatedAt = Date.now();
      this.emit(id, { type: 'thread_renamed', threadId: id, title });
    }
  }

  /**
   * `originRepoPath` semantics (see `ObsidianMcpServerOptions.onSetCwd`):
   *  - omitted (`undefined`) — plain `set_working_directory` call; leave any
   *    existing `thread.originRepoPath` untouched.
   *  - a string — `enter_worktree` captured the origin repo's git root; store it.
   *  - `null` — `exit_worktree` is back in the origin repo; clear it.
   */
  setThreadCwd(id: string, cwd: string, originRepoPath?: string | null): void {
    const thread = this.threads.get(id);
    if (thread) {
      thread.cwd = cwd;
      // `thread.cwd` mirrors the daemon-side path for a remote thread.
      if (thread.remote) thread.remote.remoteCwd = cwd;
      if (originRepoPath !== undefined) {
        thread.originRepoPath = originRepoPath ?? undefined;
      }
      // Session IDs are scoped to a Claude Code project directory. Resuming a
      // session from the old cwd in the new cwd's project directory will fail with
      // "No conversation found with session ID". Clear it so the next turn starts
      // fresh in the new directory.
      thread.sessionId = undefined;
      thread.updatedAt = Date.now();
      this.emit(id, { type: 'cwd_changed', cwd });

      // A cwd change is session-breaking (a resumed session can't cross
      // Claude Code project directories — the comment above establishes
      // that). We deliberately do NOT restart the live Query here. This call
      // path is reached synchronously mid-tool-call by enter_worktree /
      // set_working_directory (via onSetCwd), BEFORE those tools have
      // returned their tool_result. Closing the live Query here would tear
      // down the very transport that must carry that tool_result back to the
      // model — the turn would hang forever waiting for a result that can
      // never arrive (the EnterWorktree hang). Instead the rebuild is
      // DEFERRED: sendMessage() rebuilds the session against the new cwd at
      // the next safe turn boundary (see the stale-cwd guard there), which
      // restores the pre-ADR-0002 behavior where a fresh unresumed session
      // was built on the next turn anyway. The tool descriptions' "takes
      // effect next turn" wording is therefore accurate.
    }
  }

  /**
   * Scans all threads and repairs any whose `cwd` is a stale worktree path.
   *
   * Worktrees created by `enter_worktree` can disappear behind the plugin's back:
   * `exit_worktree` removes them, the Agent tool auto-removes its own, and the
   * worktree-cleanup skill prunes them on demand. Threads created before the
   * durability fix additionally lived under `<os.tmpdir()>/claude-worktrees/`,
   * which macOS clears **on reboot** — historically the single biggest cause of
   * vanished worktrees, and the reason the default root is now durable.
   *
   * Whatever the cause, the persisted `thread.cwd` becomes a dangling path.
   * Node.js throws ENOENT when spawning with a non-existent cwd, which the SDK
   * surfaces as the misleading "binary not found" error.
   *
   * **Scope**: only paths under a recognised worktree container are repaired —
   * the current root (default `~/.geode/worktrees`, or the configured override)
   * and the legacy `<os.tmpdir()>/claude-worktrees/` layout. Other missing cwds
   * (e.g. a deleted project directory) are left alone — those should surface as
   * an explicit error so the user knows to update the path.
   *
   * For each stale worktree path this method:
   *   1. Prefers rerouting straight to `thread.originRepoPath` (the origin repo's
   *      git root, captured by `enter_worktree`) when that path still exists —
   *      this recovers a working cwd AND the correct project name in one shot.
   *   2. Otherwise walks up the directory tree to the nearest valid ancestor,
   *      stopping before the worktree container dir itself.
   *   3. Falls back to `vaultRoot` or `os.homedir()` if no valid ancestor is found.
   *   4. Calls `setThreadCwd()` so the session ID is cleared and `cwd_changed` fires
   *      (giving callers a chance to persist the fix via `saveSettings()`).
   *
   * Returns the number of threads that were repaired.
   */
  repairStaleCwds(): number {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodePath = require('path') as typeof import('path');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const os = require('os') as typeof import('os');

    // Two containers must be recognised:
    //  - the current root (default ~/.geode/worktrees, or the configured override)
    //  - the legacy <os.tmpdir()>/claude-worktrees layout, because threads
    //    persisted before the durability fix still carry cwds pointing there.
    // Each is paired with its real-path twin, since both can sit behind a
    // symlink (on macOS /var/folders/... → /private/var/folders/...).
    const realTwin = (p: string) => {
      try { return fs.realpathSync(nodePath.dirname(p)) + nodePath.sep + nodePath.basename(p); }
      catch { return p; }
    };

    const containers = Array.from(new Set(
      [resolveWorktreeRoot(this.settings?.worktreeRoot), legacyWorktreeRoot()].flatMap((c) => [c, realTwin(c)]),
    ));

    const isWorktreePath = (p: string) =>
      containers.some((c) => p.startsWith(c + nodePath.sep));

    const isWorktreeContainer = (p: string) => containers.includes(p);

    let repaired = 0;

    for (const [id, thread] of this.threads) {
      // A remote thread's cwd lives on the daemon; stat-ing it here would "repair" a healthy thread.
      if (thread.remote) continue;
      // Only repair volatile worktree paths — other non-existent cwds should be
      // surfaced as an explicit error, not silently rerouted.
      if (!thread.cwd || !isWorktreePath(thread.cwd)) continue;
      if (fs.existsSync(thread.cwd)) continue;

      // Prefer rerouting straight back to the origin repo captured at
      // `enter_worktree` time (Thread.originRepoPath) — this recovers both a
      // working cwd AND the correct project name in one shot, and is
      // available even when the worktree directory itself is long gone.
      if (thread.originRepoPath && fs.existsSync(thread.originRepoPath)) {
        console.warn(
          `[ClaudeThreads] Repairing stale worktree cwd for thread "${thread.title}" via originRepoPath: ` +
          `"${thread.cwd}" → "${thread.originRepoPath}"`,
        );
        this.setThreadCwd(id, thread.originRepoPath, null);
        repaired++;
        continue;
      }

      // Walk up the tree to the nearest ancestor that both exists and is not
      // the worktree container directory itself.
      let fallback = thread.cwd;
      while (true) {
        const parent = nodePath.dirname(fallback);
        if (parent === fallback) { fallback = ''; break; } // hit filesystem root
        fallback = parent;
        if (fs.existsSync(fallback) && !isWorktreeContainer(fallback)) break;
      }

      if (!fallback || !fs.existsSync(fallback)) {
        fallback = this.vaultRoot || os.homedir();
      }

      console.warn(
        `[ClaudeThreads] Repairing stale worktree cwd for thread "${thread.title}": ` +
        `"${thread.cwd}" → "${fallback}"`,
      );
      this.setThreadCwd(id, fallback);
      repaired++;
    }

    return repaired;
  }

  /**
   * One-time migration for threads orphaned *before* `Thread.originRepoPath`
   * existed: their worktree cwd was already gone (with nothing recoverable on
   * disk) by the time this fix shipped, so `repairStaleCwds()` can only reroute
   * them to a generic ancestor/vaultRoot/homedir — which also can't resolve a
   * project name, leaving the Kanban lane showing the bare worktree hash.
   *
   * For each thread that:
   *   - has no `originRepoPath` and no `projectNameOverride` already, and
   *   - can't resolve a project name from its current `cwd` via a live git walk
   *     (`resolveGitProjectName` returns null), and
   *   - has a `prUrl` pointing at a GitHub PR (e.g.
   *     `https://github.com/<owner>/<repo>/pull/<n>`)
   *
   * ...sets `projectNameOverride` to `<repo>` extracted from the PR URL, purely
   * as a display label for `resolveThreadProjectName()` (see pathUtils.ts) —
   * it does not touch `cwd` or attempt to find a real filesystem path.
   *
   * Safe to call repeatedly / on every load: threads that already have
   * `originRepoPath` or `projectNameOverride`, or whose cwd resolves fine on
   * its own, are left untouched.
   *
   * Returns the number of threads that were backfilled.
   */
  backfillLegacyProjectNames(): number {
    let backfilled = 0;

    for (const thread of this.threads.values()) {
      if (thread.remote) continue; // cwd is not a local path
      if (thread.originRepoPath || thread.projectNameOverride) continue;
      if (!thread.prUrl) continue;
      if (resolveGitProjectName(thread.cwd)) continue; // cwd already resolves fine

      const match = thread.prUrl.match(/github\.com\/[^/]+\/([^/]+)\/pull\/\d+/);
      if (!match) continue;

      thread.projectNameOverride = match[1];
      console.warn(
        `[ClaudeThreads] Backfilled project name for orphaned thread "${thread.title}" ` +
        `from prUrl: "${match[1]}"`,
      );
      backfilled++;
    }

    return backfilled;
  }

  setThreadModel(id: string, model: string | undefined): void {
    const thread = this.threads.get(id);
    if (thread) {
      // The last reported model belongs to the previous override; the next
      // init/reply reports the new one.
      if (thread.model !== model) delete thread.activeModel;
      thread.model = model;
      thread.updatedAt = Date.now();
      // ADR-0002 §2: model changes become a direct control-request on the
      // live Query instead of waiting for the next turn to rebuild Options.
      // If the session hasn't finished start()-ing yet, swallow the error —
      // the persisted thread.model above is already correct and will be
      // picked up whenever start() actually runs.
      const session = this.sessions.get(id);
      if (session) {
        session.setModel(model).catch((err) => {
          console.error('[ClaudeThreads] setThreadModel: live setModel() failed:', err);
        });
      }
    }
  }

  setThreadPendingPlan(id: string, planText: string | undefined): void {
    const thread = this.threads.get(id);
    if (thread) {
      if (planText !== undefined) thread.pendingPlan = planText;
      else delete thread.pendingPlan;
      thread.updatedAt = Date.now();
    }
  }

  /** Returns the live approve/reject callbacks if a plan is actively awaiting user action. */
  getPendingPlanResolvers(id: string): { approve: (edited?: string) => void; reject: () => boolean } | undefined {
    return this.pendingPlanResolvers.get(id);
  }

  setThreadPendingQuestions(id: string, questions: AskQuestion[] | undefined): void {
    const thread = this.threads.get(id);
    if (thread) {
      if (questions !== undefined) thread.pendingQuestions = questions;
      else delete thread.pendingQuestions;
      thread.updatedAt = Date.now();
    }
  }

  setThreadPermissionMode(id: string, mode: PluginSettings['permissionMode'] | undefined): void {
    const thread = this.threads.get(id);
    if (thread) {
      if (mode !== undefined) thread.permissionMode = mode;
      else delete thread.permissionMode;
      thread.updatedAt = Date.now();
      this.emit(id, { type: 'permission_mode_changed', mode });
      // ADR-0002 §2: same rationale as setThreadModel() above — a direct
      // control-request on the live Query, no restart needed.
      const session = this.sessions.get(id);
      if (session) {
        const effectiveMode = mode ?? resolveDefaultPermissionMode(this.settings, thread.agentHarness);
        session.setPermissionMode(effectiveMode).catch((err) => {
          console.error('[ClaudeThreads] setThreadPermissionMode: live setPermissionMode() failed:', err);
        });
      }
    }
  }

  async setThreadCodexNetworkAccess(id: string, enabled: boolean | undefined): Promise<void> {
    const prior = this.codexNetworkUpdateTails.get(id) ?? Promise.resolve();
    const update = prior.then(async () => {
      const thread = this.threads.get(id);
      if (!thread || thread.remote || (thread.agentHarness ?? 'claude') !== 'codex') return;
      const effective = enabled ?? this.settings.codexNetworkAccessDefault === true;
      await this.sessions.get(id)?.setNetworkAccessEnabled?.(effective);
      if (enabled === undefined) delete thread.codexNetworkAccessEnabled;
      else thread.codexNetworkAccessEnabled = enabled;
      thread.updatedAt = Date.now();
    });
    const tail = update.catch(() => {});
    this.codexNetworkUpdateTails.set(id, tail);
    void tail.then(() => {
      if (this.codexNetworkUpdateTails.get(id) === tail) this.codexNetworkUpdateTails.delete(id);
    });
    return update;
  }

  /**
   * Set or clear (pass undefined) the persistent goal for a thread and
   * invalidate any adapter built with the previous initialization context.
   * Returns the new revision so callers can finish persistence before asking
   * for the matching refresh/kickoff.
   */
  setThreadGoal(id: string, goal: string | undefined): number {
    const thread = this.threads.get(id);
    if (!thread) return -1;
    const state = this.getGoalContextState(id);
    if (goal) thread.goal = goal;
    else delete thread.goal;
    thread.updatedAt = Date.now();

    state.desiredRevision += 1;
    state.refreshRequested = false;
    state.persistencePendingRevision = state.desiredRevision;
    if (state.pendingKickoff) {
      state.pendingKickoff.resolve(false);
      delete state.pendingKickoff;
    }
    if (state.inFlightKickoff) {
      state.inFlightKickoff.resolve(false);
      delete state.inFlightKickoff;
    }
    return state.desiredRevision;
  }

  /** Restore the last durable value when persistence of a requested goal fails. */
  rollbackThreadGoal(id: string, failedRevision: number): void {
    const thread = this.threads.get(id);
    const state = this.goalContextStates.get(id);
    if (!thread || !state || state.desiredRevision !== failedRevision) return;
    if (state.durableGoal) thread.goal = state.durableGoal;
    else delete thread.goal;
    thread.updatedAt = Date.now();
    state.pendingKickoff?.resolve(false);
    state.inFlightKickoff?.resolve(false);
    delete state.pendingKickoff;
    delete state.inFlightKickoff;
    state.desiredRevision = state.durableRevision;
    delete state.persistencePendingRevision;
    state.refreshRequested = state.durableRevision !== state.appliedRevision;
    if (state.refreshRequested) this.scheduleGoalContextProcessing(id);
    this.scheduleQueuedMessageFlush(id);
  }

  /** Mark a goal revision durable before any context refresh may consume it. */
  commitThreadGoal(id: string, revision: number): boolean {
    const state = this.goalContextStates.get(id);
    if (!state || state.desiredRevision !== revision) return false;
    if (state.persistencePendingRevision !== undefined && state.persistencePendingRevision !== revision) return false;
    delete state.persistencePendingRevision;
    state.durableRevision = revision;
    state.durableGoal = this.threads.get(id)?.goal;
    return true;
  }

  /** Refresh the adapter for a persisted goal change without sending a turn. */
  requestGoalContextRefresh(id: string, revision: number): void {
    const state = this.goalContextStates.get(id);
    if (!state || revision !== state.desiredRevision || !this.threads.has(id) || !this.commitThreadGoal(id, revision)) return;
    state.refreshRequested = true;
    this.scheduleGoalContextProcessing(id);
  }

  /**
   * Queue the one kickoff associated with a persisted goal revision. The
   * promise resolves false when a newer goal supersedes it or the thread is
   * deleted/shut down.
   */
  requestGoalKickoff(id: string, revision: number, message: string): Promise<boolean> {
    const state = this.goalContextStates.get(id);
    if (
      !state
      || revision !== state.desiredRevision
      || !this.threads.has(id)
      || !this.commitThreadGoal(id, revision)
    ) {
      return Promise.resolve(false);
    }
    if (state.pendingKickoff) state.pendingKickoff.resolve(false);
    state.refreshRequested = true;
    const result = new Promise<boolean>((resolve, reject) => {
      state.pendingKickoff = { revision, message, resolve, reject };
    });
    this.scheduleGoalContextProcessing(id);
    return result;
  }

  /**
   * Asks for a thread's live session to be rebuilt at the next safe turn
   * boundary, resuming the same conversation (`thread.sessionId`). Used when
   * something a session reads only at start — e.g. skill sources — changes.
   * Same deferred pattern as the cwd-change rebuild in `sendMessage`: never
   * closes a session mid-turn. Returns false when there is no live session
   * (the next turn starts fresh anyway).
   */
  requestSessionRestart(threadId: string): boolean {
    if (!this.sessions.has(threadId)) return false;
    this.sessionRestartRequested.add(threadId);
    return true;
  }

  /**
   * Flags every live session for rebuild at its next safe turn boundary. Used
   * when an MCP proxy restarts (new origin / capability secrets). Returns the
   * number of sessions flagged.
   */
  requestAllSessionsRestart(): number {
    this.statusRebuildSignatures.clear();
    let count = 0;
    for (const threadId of this.sessions.keys()) if (this.requestSessionRestart(threadId)) count++;
    return count;
  }

  private proxyMcpServers(threadId: string): Record<string, unknown> {
    try { return this.proxyMcpServersForThread?.(threadId) ?? {}; } catch { return {}; }
  }

  private proxyMcpSignature(threadId: string): string {
    return JSON.stringify(this.proxyMcpServers(threadId));
  }

  /**
   * True when an idle session's proxy-owned MCP servers can no longer work.
   * Preferred signal: SDK `mcpServerStatus()` reports one of them `failed`.
   * Fallback (also used when the SDK probe is unavailable or errors): the
   * proxy-owned config differs from what the session was built with.
   */
  private async sessionMcpStale(threadId: string, session: HarnessSession): Promise<boolean> {
    if (!this.proxyMcpServersForThread) return false;
    if (this.threads.get(threadId)?.remote) return false; // proxied MCP servers are not forwarded to a daemon yet
    const signature = this.proxyMcpSignature(threadId);
    const built = this.sessionMcpSignatures.get(session);
    if (built === undefined) { this.sessionMcpSignatures.set(session, signature); return false; }
    if (built !== signature) return true;
    if (!session.mcpServerStatus || this.statusRebuildSignatures.get(threadId) === signature) return false;
    const owned = new Set(Object.keys(this.proxyMcpServers(threadId)));
    if (owned.size === 0) return false;
    try {
      const statuses = await Promise.race([
        session.mcpServerStatus(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('mcpServerStatus timed out')), 3000)),
      ]);
      if (statuses.some(s => owned.has(s.name) && s.status === 'failed')) {
        this.statusRebuildSignatures.set(threadId, signature);
        return true;
      }
    } catch { /* probe unavailable: config comparison above is the fallback */ }
    return false;
  }

  /** ADR-0002 §2: a simple event-derived boolean off the single session map — no second map to check. */
  isRunning(id: string): boolean {
    return this.sessions.get(id)?.turnInFlight ?? false;
  }

  /**
   * Returns all threads that currently have a live `ThreadSession` (busy or
   * idle-but-warm). Used by the safe-reload guard to enumerate what would be
   * killed — under the long-lived-session model, any entry in `sessions` is
   * a real subprocess, not just threads with a turn in flight right now.
   */
  getRunningThreads(): Thread[] {
    return this.getThreads().filter((t) => this.sessions.has(t.id));
  }

  /** Shared by harness permission requests. */
  private async promptPermission(threadId: string, toolName: string, detail: string): Promise<boolean> {
    this.pendingPermissions.set(threadId, { toolName, detail, promptId: ++this.permissionPromptSeq });
    this.emit(threadId, { type: 'permission_request', toolName, detail });
    try {
      return await this.permissionHandler(threadId, toolName, detail);
    } finally {
      this.pendingPermissions.delete(threadId);
      this.permissionResolvers.delete(threadId);
      this.emit(threadId, { type: 'permission_resolved' });
    }
  }

  /**
   * Queues a permission prompt behind any already pending for the thread so
   * `pendingPermissions` and the card never hold two prompts at once. Runs after
   * the previous prompt settles (allowed, denied or threw); starts synchronously
   * when nothing is queued so state is visible to callers right away.
   * `isCurrent` re-checks session generation once the prompt reaches the front.
   */
  private enqueuePermissionPrompt(
    threadId: string,
    toolName: string,
    detail: string,
    isCurrent: () => boolean = () => true,
  ): Promise<boolean> {
    const prompt = async (): Promise<boolean> => {
      // Re-check: the session may have been replaced while we were queued.
      if (!isCurrent()) return false;
      // Checked here, at the front of the queue, so prompts queued behind the click that granted it are covered too.
      const granted = this.sessionGrantApplies(threadId, toolName);
      if (granted === true || (granted !== false && await granted)) return true;
      return this.promptPermission(threadId, toolName, detail);
    };
    const previous = this.permissionQueue.get(threadId);
    const result = previous ? previous.then(prompt, prompt) : prompt();
    const tail = result.catch(() => undefined);
    this.permissionQueue.set(threadId, tail);
    void tail.then(() => {
      if (this.permissionQueue.get(threadId) === tail) this.permissionQueue.delete(threadId);
    });
    return result;
  }

  /** "Always for this session": in-memory, per thread, never persisted. See sessionAllow.ts. */
  private readonly sessionAllow = new SessionAllowStore();

  /** Grants `toolName` for the rest of this thread (host_exec included). False when it is not allowable or already granted. */
  allowToolForSession(threadId: string, toolName: string): boolean {
    return this.sessionAllow.add(threadId, toolName);
  }

  getSessionAllowedTools(threadId: string): string[] { return this.sessionAllow.list(threadId); }

  revokeSessionAllowances(threadId: string): void { this.sessionAllow.clear(threadId); }

  /**
   * True when a prompt can be answered from a session grant. host_exec re-reads the managed policy each time, so an
   * administrator who turns `allowAlways` off ends a standing grant at once (fail open on read errors, like the card).
   */
  private sessionGrantApplies(threadId: string, toolName: string): boolean | Promise<boolean> {
    if (!this.sessionAllow.has(threadId, toolName)) return false;
    if (!isHostExecPermission(toolName)) return true;
    // Only host_exec awaits; every other prompt keeps starting synchronously (state visible to callers right away).
    return (async () => {
      try { return hostExecState(await this.managedPolicy?.read()).allowAlways; } catch { return true; }
    })();
  }

  hasPendingPermission(threadId: string): boolean {
    return this.pendingPermissions.has(threadId);
  }

  getPendingPermission(threadId: string): { toolName: string; detail: string; promptId?: number } | undefined {
    return this.pendingPermissions.get(threadId);
  }

  registerPermissionResolver(threadId: string, resolver: (allow: boolean) => void): void {
    this.permissionResolvers.set(threadId, resolver);
  }

  resolvePermission(threadId: string, allow: boolean): void {
    const resolver = this.permissionResolvers.get(threadId);
    if (resolver) resolver(allow);
  }

  hasPendingQuestion(threadId: string): boolean {
    return this.pendingQuestionResolvers.has(threadId)
      || (this.threads.get(threadId)?.pendingQuestions?.length ?? 0) > 0;
  }

  /**
   * True while a `skipTranscript` task (a `run_in_background: true` Agent
   * call, or any Workflow-tool task — both go through the same
   * `task_started`/`task_notification` protocol) has started but not yet
   * reported completion for this thread. This is what lets the UI keep a
   * thread in "Working" even after the outer turn's own `isRunning()` has
   * already flipped to false, since the outer turn's result can land before
   * a spawned subagent or workflow finishes server-side.
   */
  hasActiveBackgroundTasks(threadId: string): boolean {
    if (this.agentRuns.getByThread(threadId).some(run => run.status === 'starting' || run.status === 'working' || run.status === 'waiting')) return true;
    const live = this.activeBgTasks.get(threadId);
    if (live && live.size > 0) return true;
    return (this.threads.get(threadId)?.pendingBackgroundTasks?.length ?? 0) > 0;
  }

  /**
   * Merges the live `activeBgTasks` map (populated from `onTaskStarted`,
   * cleared on `onTaskNotification`) with `thread.pendingBackgroundTasks`
   * (the snapshot persisted in `onDone` for poll-recovery after a reload).
   * The persisted array matters for the brief window right after an
   * Obsidian reload, before `scheduleBgTaskPoll` has re-confirmed status —
   * without merging it in, a reload would briefly flash the thread back to
   * New/Reviewed until the first poll lands. Dedup by taskId; live entries
   * win on conflict since they reflect the current session's state.
   */
  getActiveBackgroundTasks(threadId: string): PendingBackgroundTask[] {
    const live = this.activeBgTasks.get(threadId);
    const persisted = this.threads.get(threadId)?.pendingBackgroundTasks ?? [];
    const result = new Map<string, PendingBackgroundTask>();
    for (const task of persisted) {
      result.set(task.taskId, task);
    }
    if (live) {
      for (const [taskId, { description, startedAt }] of live.entries()) {
        result.set(taskId, { taskId, description, startedAt, pollCount: result.get(taskId)?.pollCount ?? 0 });
      }
    }
    return Array.from(result.values());
  }

  registerQuestionResolver(threadId: string, resolver: (answers: Record<string, string>) => void): void {
    this.pendingQuestionResolvers.set(threadId, resolver);
  }

  /** Safe no-op if no resolver is currently registered for this thread. */
  resolveQuestion(threadId: string, answers: Record<string, string>): void {
    const resolver = this.pendingQuestionResolvers.get(threadId);
    if (resolver) resolver(answers);
  }

  /** Returns the live answer resolver if a question is actively awaiting user action. */
  getPendingQuestionResolver(threadId: string): ((answers: Record<string, string>) => void) | undefined {
    return this.pendingQuestionResolvers.get(threadId);
  }

  /**
   * Resolve a permission that was issued with a specific requestId (used by
   * RelayClient for remote permission resolution from a mobile client).
   */
  resolvePermissionByRequestId(requestId: string, allow: boolean): void {
    const resolver = this.remotePermissionResolvers.get(requestId);
    if (resolver) {
      this.remotePermissionResolvers.delete(requestId);
      resolver(allow);
    }
  }

  /**
   * Register a resolver keyed by a stable requestId so that RelayClient can
   * bridge remote resolve_permission commands to the correct local promise.
   */
  registerRemotePermissionResolver(requestId: string, resolver: (allow: boolean) => void): void {
    this.remotePermissionResolvers.set(requestId, resolver);
  }

  /**
   * Resolve a question that was issued with a specific requestId (used by
   * RelayClient for remote question resolution from a mobile client).
   */
  resolveQuestionByRequestId(requestId: string, answers: Record<string, string>): void {
    const resolver = this.remoteQuestionResolvers.get(requestId);
    if (resolver) {
      this.remoteQuestionResolvers.delete(requestId);
      resolver(answers);
    }
  }

  /**
   * Register a resolver keyed by a stable requestId so that RelayClient can
   * bridge remote resolve_question commands to the correct local promise.
   */
  registerRemoteQuestionResolver(requestId: string, resolver: (answers: Record<string, string>) => void): void {
    this.remoteQuestionResolvers.set(requestId, resolver);
  }

  getQueuedMessage(id: string): string | undefined {
    const queue = this.queuedMessages.get(id);
    return queue && queue.length > 0 ? queue[0].text : undefined;
  }

  getQueuedMessages(id: string): { text: string; images?: ImageAttachment[] }[] {
    return this.queuedMessages.get(id) ?? [];
  }

  getQueuedCount(id: string): number {
    return this.queuedMessages.get(id)?.length ?? 0;
  }

  removeQueuedMessageAt(id: string, index: number): void {
    const queue = this.queuedMessages.get(id);
    if (!queue || index < 0 || index >= queue.length) return;
    queue.splice(index, 1);
    if (queue.length === 0) this.queuedMessages.delete(id);
  }

  getThreadActivity(id: string): string | undefined {
    return this.threadActivity.get(id);
  }

  /**
   * Store status-line tags for a thread (from StatusLineService) and derive its
   * prUrl. prUrl is STICKY: only overwritten when the tags yield a PR url, never
   * cleared on absence — so the release archive-on-merge workflow can still match
   * a thread after its PR merges. Emits `status_tags` so views re-render.
   * Returns true if prUrl changed (so the caller can decide to persist).
   */
  applyStatusTags(threadId: string, tags: StatusTag[]): boolean {
    const thread = this.threads.get(threadId);
    if (!thread) return false;
    // Poll services re-apply tags on every pass; most passes yield identical
    // tags. Detect a genuine change BEFORE overwriting so we can skip the emit
    // (and the full Kanban rebuild it triggers) when nothing actually changed.
    const tagsChanged = !payloadsEqual(thread.statusTags, tags);
    thread.statusTags = tags;
    const pr = derivePrUrl(tags);
    let prChanged = false;
    if (pr && pr !== thread.prUrl) {
      thread.prUrl = pr;
      prChanged = true;
    }
    // Emit when the tags changed OR a new PR url appeared (so the PR chip can
    // render) — but stay silent on a no-op re-apply.
    if (tagsChanged || prChanged) {
      this.emit(threadId, { type: 'status_tags' });
    }
    return prChanged;
  }


  /**
   * Store native git plumbing info for a thread (from GitDiffService) and emit
   * `git_diff` so views re-render the git diff bar. Ephemeral like statusTags —
   * not persisted, re-derived on the next poll.
   */
  applyGitDiff(threadId: string, info: GitDiffInfo): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    // Same dedupe rationale as applyStatusTags: GitDiffService re-derives this
    // on every poll and it's usually identical — skip the emit when unchanged.
    const changed = !payloadsEqual(thread.gitDiff, info);
    thread.gitDiff = info;
    if (changed) {
      this.emit(threadId, { type: 'git_diff' });
    }
  }

  // ── Background task tracking ─────────────────────────────────────────────────

  getPendingBackgroundTasks(threadId: string): PendingBackgroundTask[] {
    return this.threads.get(threadId)?.pendingBackgroundTasks ?? [];
  }

  /** Remove a single resolved task from the thread's pending list. */
  clearPendingBackgroundTask(threadId: string, taskId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread?.pendingBackgroundTasks) return;
    thread.pendingBackgroundTasks = thread.pendingBackgroundTasks.filter(t => t.taskId !== taskId);
    if (thread.pendingBackgroundTasks.length === 0) {
      delete thread.pendingBackgroundTasks;
    }
    this.scheduleGoalContextProcessing(threadId);
  }

  /** Clear ALL pending background tasks for a thread (e.g. when giving up after max polls). */
  clearAllPendingBackgroundTasks(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (thread) delete thread.pendingBackgroundTasks;
    this.scheduleGoalContextProcessing(threadId);
  }

  /** Increment pollCount on all pending tasks for a thread. */
  incrementPendingTaskPollCount(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread?.pendingBackgroundTasks) return;
    for (const task of thread.pendingBackgroundTasks) {
      task.pollCount++;
    }
  }

  /**
   * Append a persisted 'notice' message to a thread's transcript — used when a
   * background task completes after its parent thread has gone idle. Renders as
   * a subtle centered row in the chat (see ThreadsView) instead of a global
   * toast, and survives reload because it lives in thread.messages (persisted
   * to data.json). Emits a 'message' event so any open view appends it live.
   */
  /** MCP servers a remote thread's daemon cannot use. Shown as a warnings pill in the daemon header, not in the transcript. */
  getRemoteMcpWarnings(threadId: string): DroppedMcpServer[] {
    const remote = this.getThread(threadId)?.remote;
    if (!remote) return [];
    const hostToolSettings = this.remoteDaemons?.hostToolsOf?.(remote.daemonId);
    return partitionExternalMcpServers(this.settings.mcpServers, hostToolSettings?.mcpAllowlist, this.remoteDaemons?.mcpSyncOf?.(remote.daemonId)).dropped;
  }

  addNoticeMessage(
    threadId: string,
    status: 'completed' | 'failed' | 'stopped',
    summary: string,
  ): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'notice',
      content: summary,
      noticeStatus: status,
      timestamp: Date.now(),
    };
    thread.messages.push(message);
    thread.updatedAt = Date.now();
    this.emit(threadId, { type: 'message', message });
  }

  /**
   * Messages eligible for fallback history replay on an unresumed session,
   * excluding anything before the most recent `resetThreadSession()` boundary.
   */
  private messagesAfterContextReset(thread: Thread, dropLast = false): ChatMessage[] {
    const end = dropLast ? Math.max(0, thread.messages.length - 1) : thread.messages.length;
    const start = Math.min(Math.max(0, thread.contextResetAtMessageCount ?? 0), end);
    return thread.messages.slice(start, end);
  }

  /**
   * Resets an idle thread's underlying harness session so the next turn starts with
   * a genuinely fresh context window (`resume = undefined` and zero pre-reset
   * fallback history), while keeping the visible message transcript, thread ID,
   * Project assignment, and `/goal` intact. Returns `false` if the thread does not
   * exist or is actively running a turn.
   */
  resetThreadSession(threadId: string): boolean {
    const thread = this.threads.get(threadId);
    if (!thread || this.isRunning(threadId)) return false;
    thread.sessionGeneration = (thread.sessionGeneration ?? 0) + 1;
    delete thread.sessionId;
    delete thread.pendingHarnessHandoff;
    delete thread.pendingBackgroundTasks;
    delete thread.tasks;
    delete thread.usageSnapshot;
    delete thread.lastError;
    if (thread.remote) {
      delete thread.remote.nativeSessionId;
      delete thread.remote.turnPending;
    }
    this.sessionRestartRequested.delete(threadId);
    this.threadActivity.delete(threadId);
    const oldSession = this.sessions.get(threadId);
    if (oldSession) {
      oldSession.close();
      this.deleteSession(threadId);
    }
    this.selectedAgentRuns.delete(threadId);
    if (thread.status === 'active' || thread.status === 'reconnecting' || thread.status === 'error') {
      thread.status = 'waiting';
    }
    this.addNoticeMessage(threadId, 'completed', 'Session context reset — next turn starts with a fresh context window.');
    thread.contextResetAtMessageCount = thread.messages.length;
    this.emit(threadId, { type: 'tasks_updated', tasks: [] });
    this.emit(threadId, { type: 'run_state_settled' });
    return true;
  }

  private getGoalContextState(threadId: string): GoalContextState {
    let state = this.goalContextStates.get(threadId);
    if (!state) {
      state = {
        desiredRevision: 0,
        appliedRevision: 0,
        durableRevision: 0,
        durableGoal: this.threads.get(threadId)?.goal,
        refreshRequested: false,
        processing: false,
      };
      this.goalContextStates.set(threadId, state);
    }
    return state;
  }

  private cancelPendingGoalContext(threadId: string): void {
    const state = this.goalContextStates.get(threadId);
    state?.pendingKickoff?.resolve(false);
    state?.inFlightKickoff?.resolve(false);
    this.goalContextStates.delete(threadId);
  }

  private isGoalContextRefreshSafe(threadId: string, session: HarnessSession): boolean {
    return !session.turnInFlight
      && !session.hasPendingPermission
      && !this.pendingPermissions.has(threadId)
      && !this.pendingQuestionResolvers.has(threadId)
      && !this.pendingPlanResolvers.has(threadId)
      && !this.hasActiveBackgroundTasks(threadId);
  }

  private scheduleGoalContextProcessing(threadId: string): void {
    queueMicrotask(() => { void this.processGoalContextChange(threadId); });
  }

  private scheduleQueuedMessageFlush(threadId: string): void {
    queueMicrotask(() => {
      const state = this.goalContextStates.get(threadId);
      if (!state || state.persistencePendingRevision !== undefined || state.desiredRevision !== state.appliedRevision) return;
      const queued = this.queuedMessages.get(threadId) ?? [];
      this.queuedMessages.delete(threadId);
      for (const item of queued) {
        this.emit(threadId, { type: 'dequeued', text: item.text, images: item.images });
        void this.sendMessage(threadId, item.text, item.images);
      }
    });
  }

  private releaseRejectedPlanFeedback(threadId: string): void {
    if (this.releasingPlanFeedback.has(threadId)) return;
    this.releasingPlanFeedback.add(threadId);
    void (async () => {
      try {
        while (true) {
          if (!this.threads.has(threadId)) return;
          const goalState = this.goalContextStates.get(threadId);
          if (goalState && (
            goalState.persistencePendingRevision !== undefined
            || goalState.desiredRevision !== goalState.appliedRevision
          )) {
            if (goalState.persistencePendingRevision === undefined) {
              goalState.refreshRequested = true;
              this.scheduleGoalContextProcessing(threadId);
            }
            return;
          }
          const queue = this.queuedMessages.get(threadId);
          const item = queue?.shift();
          if (!item) {
            this.queuedMessages.delete(threadId);
            return;
          }
          if (queue?.length === 0) this.queuedMessages.delete(threadId);
          this.emit(threadId, { type: 'dequeued', text: item.text, images: item.images });
          // Open the gate only for this already-dequeued item. sendMessage()
          // executes synchronously through its gate before its first await, so
          // a racing external send still sees the gate restored below.
          this.releasingPlanFeedback.delete(threadId);
          const dispatched = this.sendMessage(threadId, item.text, item.images);
          this.releasingPlanFeedback.add(threadId);
          await dispatched;
        }
      } catch (error) {
        const thread = this.threads.get(threadId);
        if (thread) {
          const dispatchError = error instanceof Error ? error : new Error(String(error));
          thread.status = 'error';
          thread.lastError = dispatchError.message;
          thread.updatedAt = Date.now();
          this.emit(threadId, { type: 'error', error: dispatchError });
        }
      } finally {
        this.releasingPlanFeedback.delete(threadId);
      }
    })();
  }

  /**
   * Retire stale initialization context only when the adapter is fully idle.
   * Closing is synchronous; the next send lazily creates a replacement and
   * resumes the same provider session id with newly-built prompt options.
   */
  private async processGoalContextChange(threadId: string): Promise<void> {
    const state = this.goalContextStates.get(threadId);
    const thread = this.threads.get(threadId);
    if (!state || !thread || state.processing || !state.refreshRequested) return;

    const session = this.sessions.get(threadId);
    if (session && !this.isGoalContextRefreshSafe(threadId, session)) return;

    state.processing = true;
    const processingRevision = state.desiredRevision;
    try {
      if (session) {
        session.close();
        this.deleteSession(threadId);
      }
      state.refreshRequested = false;

      const kickoff = state.pendingKickoff;
      if (kickoff && kickoff.revision === state.desiredRevision) {
        delete state.pendingKickoff;
        state.inFlightKickoff = kickoff;
        try {
          const sent = await this.sendGoalKickoffAtRevision(threadId, kickoff.revision, kickoff.message);
          kickoff.resolve(sent);
        } catch (error) {
          kickoff.reject(error);
        } finally {
          if (state.inFlightKickoff === kickoff) delete state.inFlightKickoff;
        }
      } else {
        // With no kickoff (notably /goal clear), there is no adapter startup
        // to await. No live adapter now exists, so the next lazy creation will
        // necessarily use the desired context.
        state.appliedRevision = state.desiredRevision;
      }

      if (state.desiredRevision !== processingRevision) return;

      // Messages submitted after invalidation but before persistence/rollover
      // must not leak into the old initialization context. Release them only
      // after the replacement adapter has been marked current.
      const queued = this.queuedMessages.get(threadId) ?? [];
      this.queuedMessages.delete(threadId);
      for (const item of queued) {
        this.emit(threadId, { type: 'dequeued', text: item.text, images: item.images });
        await this.sendMessage(threadId, item.text, item.images);
      }
    } finally {
      state.processing = false;
      if (state.refreshRequested) this.scheduleGoalContextProcessing(threadId);
    }
  }

  /**
   * Start the refreshed adapter before recording/sending the kickoff. Recheck
   * the revision after every awaited startup step so a replacement requested
   * during resume cannot leak an obsolete kickoff into the transcript.
   */
  private async sendGoalKickoffAtRevision(threadId: string, revision: number, message: string): Promise<boolean> {
    const thread = this.threads.get(threadId);
    const state = this.goalContextStates.get(threadId);
    if (!thread || !state || state.desiredRevision !== revision) return false;

    // Managed policy, fresh. A refusal is surfaced like a failed start (the goal kickoff is a session start too).
    const goalLaunch = await this.readLaunchPolicy();
    if (this.goalContextStates.get(threadId) !== state || this.threads.get(threadId) !== thread || state.desiredRevision !== revision) return false;
    try {
      this.enforceLaunchPolicy(goalLaunch, thread);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      thread.status = 'error';
      thread.lastError = error.message;
      this.emit(threadId, { type: 'error', error });
      throw error;
    }

    let session = this.sessions.get(threadId);
    if (!session) {
      session = createHarnessSession(thread, this.settings, this.remoteDaemons, this.remoteHooks(thread, goalLaunch), process.env, goalLaunch);
      this.registerSession(threadId, session, !!thread.remote);
      const options = this.buildThreadSessionOptions(threadId, thread, undefined, false);
      if (!options) {
        this.deleteSession(threadId, session);
        return false;
      }
      try {
        await session.start(options);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (
          this.goalContextStates.get(threadId) !== state
          || this.threads.get(threadId) !== thread
          || state.desiredRevision !== revision
        ) {
          session.close();
          this.deleteSession(threadId, session);
          return false;
        }
        thread.status = 'error';
        thread.lastError = error.message;
        this.emit(threadId, { type: 'error', error });
        this.deleteSession(threadId, session);
        throw error;
      }
    } else {
      this.touchSessionActivity(threadId);
    }

    if (
      this.goalContextStates.get(threadId) !== state
      || this.threads.get(threadId) !== thread
      || state.desiredRevision !== revision
    ) {
      session.close();
      this.deleteSession(threadId, session);
      return false;
    }

    const priorMessages = this.messagesAfterContextReset(thread, false);
    const effectivePrompt = !thread.sessionId && priorMessages.length > 0
      ? buildHistoryPreamble(priorMessages, thread.cwd) + message
      : message;
    await session.prepareForSend?.(effectivePrompt);

    if (
      this.goalContextStates.get(threadId) !== state
      || this.threads.get(threadId) !== thread
      || state.desiredRevision !== revision
    ) {
      session.close();
      this.deleteSession(threadId, session);
      return false;
    }

    thread.lastError = undefined;
    thread.status = 'active';
    this.threadActivity.delete(threadId);
    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: message,
      timestamp: Date.now(),
    };
    thread.messages.push(userMsg);
    thread.updatedAt = Date.now();
    this.pendingUserMessageIds.set(threadId, [...(this.pendingUserMessageIds.get(threadId) ?? []), userMsg.id]);
    state.appliedRevision = revision;
    this.emit(threadId, { type: 'user_message_added', message: userMsg });
    this.emit(threadId, { type: 'streaming_start' });
    session.send(effectivePrompt, undefined, userMsg.id);
    return true;
  }

  /**
   * Retries the turn that failed with an expired Claude sign-in (see
   * `Thread.authRequired`), typically after the user signed in again.
   * Tears down the thread's CLI session so the next spawn re-reads the
   * keychain, then resends the trailing user message without adding it to
   * the transcript a second time. Returns false when nothing is pending.
   */
  async retryAfterSignIn(threadId: string): Promise<boolean> {
    const thread = this.threads.get(threadId);
    if (!thread?.authRequired || this.isRunning(threadId)) return false;
    // Transcripts written by older builds (or a Claude CLI that surfaced the
    // synthetic "API Error: ... credentials" reply) end with that error as an
    // assistant message after the user turn. Drop it so the user turn is the
    // pending one; anything else trailing means there is genuinely nothing to resend.
    while (isAuthErrorTranscriptMessage(thread.messages[thread.messages.length - 1])) thread.messages.pop();
    const pending = thread.messages[thread.messages.length - 1];
    if (pending?.role !== 'user') {
      delete thread.authRequired;
      return false;
    }
    const session = this.sessions.get(threadId);
    if (session) {
      session.close();
      this.deleteSession(threadId);
    }
    await this.sendMessage(threadId, pending.content, pending.images, true);
    return true;
  }

  async sendMessage(threadId: string, userText: string, images?: ImageAttachment[], resend = false): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    // Managed policy, read FRESH, before anything else happens: no daemon start, secret push, MCP or skills sync, or
    // GitHub push may run for a thread the administrator has disallowed. (`beforeRemoteSend` is replaced, not chained,
    // by the local-daemon wiring, so the policy must not live in that hook.) A source-less host skips the await.
    const launchPolicy: LaunchPolicy = this.managedPolicy ? await this.readLaunchPolicy() : { policy: undefined };
    this.enforceLaunchPolicy(launchPolicy, thread);

    // Before any state changes: a remote thread with no live session may need its (managed) daemon started first.
    if (thread.remote && this.beforeRemoteSend && !this.sessions.has(threadId)) {
      await this.beforeRemoteSend(thread.remote.daemonId, threadId);
    }

    // A completed plan is a real lifecycle gate, not merely a card rendered
    // over an otherwise-sendable session. Keep fresh user input out of the
    // provider until the user approves or rejects the plan explicitly.
    if (this.harnessSwitches.has(threadId) || this.hasPendingPlan(threadId) || this.releasingPlanFeedback.has(threadId)) {
      const queue = this.queuedMessages.get(threadId) ?? [];
      queue.push({ text: userText, images });
      this.queuedMessages.set(threadId, queue);
      this.emit(threadId, { type: 'queued', text: userText, images });
      return;
    }

    const goalState = this.getGoalContextState(threadId);
    const currentSession = this.sessions.get(threadId);
    if (
      goalState.persistencePendingRevision !== undefined
      || (currentSession && goalState.desiredRevision !== goalState.appliedRevision)
    ) {
      const queue = this.queuedMessages.get(threadId) ?? [];
      queue.push({ text: userText, images });
      this.queuedMessages.set(threadId, queue);
      this.emit(threadId, { type: 'queued', text: userText, images });
      if (goalState.persistencePendingRevision === undefined) {
        goalState.refreshRequested = true;
        this.scheduleGoalContextProcessing(threadId);
      }
      return;
    }

    thread.lastError = undefined;
    delete thread.authRequired;
    thread.status = 'active';
    this.threadActivity.delete(threadId);

    const resolvedPrompt = resolveHarnessPrompt(thread.agentHarness ?? 'claude', userText, this.settings);
    // Claude escalation takes precedence. Codex rejects the Claude-only
    // keyword before creating a transcript entry or native session.
    const model = resolvedPrompt.model ?? thread.model
      ?? resolveHarnessDefaultModel(this.settings, thread.agentHarness);
    const promptText = resolvedPrompt.promptText;
    const claimedHandoff = this.claimHarnessHandoff(threadId);

    // A resend (retryAfterSignIn) reuses the transcript's existing trailing
    // user message instead of appending a duplicate.
    const lastMessage = thread.messages[thread.messages.length - 1];
    const resendMsg = resend && lastMessage?.role === 'user' ? lastMessage : undefined;
    const userMsg: ChatMessage = resendMsg ?? {
      id: crypto.randomUUID(),
      role: 'user',
      content: userText,
      timestamp: Date.now(),
      // Copy the refs: externalization later sets `path` and drops bytes on the
      // message's objects, but the session / queue / draft restore still send
      // the originals and need their bytes.
      images: images && images.length > 0 ? images.map((img) => ({ ...img })) : undefined,
    };
    thread.updatedAt = Date.now();
    if (!resendMsg) {
      thread.messages.push(userMsg);
      // Externalize pasted images to vault files so their base64 leaves data.json
      // on the next save (keeps base64 in memory for render + relay). Desktop-only.
      this.externalizeMessageImages(threadId, userMsg);
      this.emit(threadId, { type: 'user_message_added', message: userMsg });
    }

    // Track this message as unresolved until the generation it lands in
    // settles (onDone/onInterrupted/onError) — see pendingUserMessageIds'
    // doc comment. Multiple ids can accumulate here across concurrent
    // sendMessage() calls now that there's no "busy" gate.
    const pendingIds = this.pendingUserMessageIds.get(threadId) ?? [];
    pendingIds.push(userMsg.id);
    this.pendingUserMessageIds.set(threadId, pendingIds);

    // Get-or-lazily-create this thread's ThreadSession (ADR-0002 §3: lazy on
    // first message, reused for every subsequent turn — replaces `new
    // ClaudeSession()` per turn). IMPORTANT: this lookup-or-create is
    // synchronous, with no `await` before `this.sessions.set()` below — two
    // concurrent sendMessage() calls for the same thread can never both
    // observe "no session yet," because JS run-to-completion semantics mean
    // the first call's synchronous prefix (including the `.set()`) always
    // finishes before the second call's synchronous prefix starts, so the
    // second call sees the first call's session already in the map. That
    // closes the exact race this ADR exists to remove, without needing the
    // old `if (this.sessions.has(threadId)) { queue; return; }` gate — which
    // is also why that gate is gone entirely: ADR-0002 §2's live-CLI probe
    // confirmed `send()` is safe to call unconditionally even while a turn
    // is already in flight (the CLI coalesces it into the current
    // generation), so there's no need to hold messages back locally anymore.
    let session = this.sessions.get(threadId);
    // A cwd change (enter_worktree / set_working_directory) since this session
    // was built leaves its Query pinned to the old directory. setThreadCwd() no
    // longer restarts eagerly (that stranded the very tool result that triggered
    // the change — the EnterWorktree hang). Rebuild here instead, at a safe turn
    // boundary. Guard on !turnInFlight so a rare concurrent send mid-turn can't
    // re-introduce the mid-turn close(); that message coalesces into the current
    // generation and the rebuild happens on the following turn.
    const cwdChanged = !!session && session.cwd !== undefined && session.cwd !== thread.cwd;
    let restartRequested = this.sessionRestartRequested.has(threadId);
    if (session && !cwdChanged && !restartRequested && !session.turnInFlight && await this.sessionMcpStale(threadId, session)) {
      // The await above is the only yield before get-or-create; re-read so a
      // concurrent send that already rebuilt the session isn't rebuilt twice.
      if (this.sessions.get(threadId) === session) restartRequested = true;
      else session = this.sessions.get(threadId);
    }
    if (session && (cwdChanged || restartRequested) && !session.turnInFlight) {
      session.close();
      this.deleteSession(threadId);
      session = undefined;
    }
    if (!session) this.sessionRestartRequested.delete(threadId);
    const isNewSession = !session;
    if (!session) {
      // The last-resort synchronous guard, fed by the snapshot read at the top of this call.
      session = createHarnessSession(thread, this.settings, this.remoteDaemons, this.remoteHooks(thread, launchPolicy), process.env, launchPolicy);
      this.registerSession(threadId, session, !!thread.remote);
      const goalState = this.getGoalContextState(threadId);
      goalState.appliedRevision = goalState.desiredRevision;
    } else {
      this.touchSessionActivity(threadId);
    }

    this.emit(threadId, { type: 'streaming_start' });
    if (model) {
      this.emit(threadId, { type: 'escalated', model });
    }

    // Safety net against the misleading "binary not found" ENOENT the SDK
    // emits when Claude is spawned with a non-existent cwd — see
    // ensureCwdExists() for the repair strategy. Bail out (an 'error' event
    // has already been emitted) if the cwd is still missing afterward.
    const options = this.buildThreadSessionOptions(threadId, thread, model);
    if (!options) {
      if (claimedHandoff) this.releaseHarnessHandoffClaim(threadId);
      return;
    }

    // If there is no session to resume but there IS prior history after the most
    // recent context reset, the cwd must have changed mid-conversation (via
    // obsidian_set_working_directory). Inject post-reset turns as a preamble so
    // Claude isn't amnesiac after the switch, while keeping resetThreadSession()
    // genuinely fresh.
    const priorMessages = this.messagesAfterContextReset(thread, true); // excludes pre-reset msgs and the just-pushed user msg
    const isFreshUnresumedSession = !thread.sessionId && priorMessages.length > 0;
    const hasPostResetStart = !thread.sessionId && (priorMessages.length > 0 || (thread.contextResetAtMessageCount ?? 0) > 0);
    const handoffPrompt = claimedHandoff
      ? buildHarnessHandoffPrompt(thread, claimedHandoff.sourceHarness, claimedHandoff.targetHarness)
      : undefined;
    const effectivePrompt = handoffPrompt
      ? `${handoffPrompt}\n\n${promptText}`
      : isFreshUnresumedSession
        ? buildHistoryPreamble(priorMessages, thread.cwd) + promptText
        : promptText;

    // The SDK's Task board IDs are small integers that restart at 1 for every
    // new session (~/.claude/tasks/<session-uuid>/1.json, 2.json, ...). Once we
    // start a brand-new session here — rather than resuming the prior one —
    // any tasks left over on this thread belong to a session that's gone for
    // good. Leaving them in place means the new session's TaskCreate calls
    // collide by ID with these stale entries: applyTaskEvent() upserts by raw
    // ID, so a leftover incomplete task silently gets its content overwritten
    // and flipped to whatever status the new session's same-ID task reaches.
    // Clear both so the new session starts with a clean board.
    if (hasPostResetStart) {
      delete thread.tasks;
      delete thread.pendingBackgroundTasks;
      this.emit(threadId, { type: 'tasks_updated', tasks: [] });
    }

    if (isNewSession) {
      try {
        await session.start(options);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        thread.status = 'error';
        thread.lastError = error.message;
        this.emit(threadId, { type: 'error', error });
        this.deleteSession(threadId, session);
        if (claimedHandoff) this.releaseHarnessHandoffClaim(threadId);
        return;
      }
    } else {
      // ADR-0002 §2: model/permission-mode changes are a direct
      // control-request on the live Query instead of a full session
      // rebuild. Resync on every turn (not just when setThreadModel()/
      // setThreadPermissionMode() are explicitly called) so the transient
      // /escalate keyword keeps working — it was always a per-run()
      // override before; applying it for this turn and leaving it in
      // effect until a future turn resolves a different model is the
      // closest equivalent under a persistent Query.
      try {
        await session.setModel(model);
        await session.setPermissionMode(options.permissionMode);
      } catch (err) {
        console.error('[ClaudeThreads] sendMessage: failed to sync model/permission mode before send:', err);
      }
    }

    // A resend replays a turn the CLI already recorded under userMsg.id (its
    // synthetic auth-error reply carries that uuid). Resuming that session and
    // sending the same command uuid makes the CLI dedupe it: the command is
    // marked "completed" with no init/request, so the thread hangs silently.
    // Give the replay a fresh command uuid.
    const commandUuid = resendMsg ? crypto.randomUUID() : userMsg.id;
    try {
      await session.prepareForSend?.(effectivePrompt, images);
      session.send(effectivePrompt, images, commandUuid);
    } catch (err) {
      // The ThreadSession's Query had already been torn down (a prior
      // generation errored out, or the channel was otherwise closed) —
      // restart it in place (resuming thread.sessionId, same as a lazy
      // first start) and retry once. Unlike the old per-turn ClaudeSession,
      // a closed ThreadSession is reopened on the SAME instance rather than
      // raced against a second one (ADR-0002 §2).
      console.warn('[ClaudeThreads] sendMessage: send() on a closed ThreadSession — restarting:', err);
      try {
        await session.start(options);
        session.send(effectivePrompt, images, commandUuid);
      } catch (retryError) {
        if (claimedHandoff) this.releaseHarnessHandoffClaim(threadId);
        // start() reports its own failures (expired/blank sign-in, query init
        // errors) through callbacks.onError and returns with no Query open, so
        // this send() throw is only a symptom. The real error is already on
        // the thread; rethrowing would show a second, misleading "send()
        // called before start()" message on top of the sign-in card.
        // Re-read the thread: callbacks mutated it after the earlier assignments narrowed its fields.
        const failed = this.threads.get(threadId);
        if (failed?.status === 'error' && failed.lastError) {
          console.warn('[ClaudeThreads] sendMessage: restart did not open a session; surfacing the original error:', failed.lastError);
          return;
        }
        throw retryError;
      }
    }
  }

  /**
   * Checks (and best-effort repairs) a thread's cwd before opening or
   * restarting its `ThreadSession`. Moved out of `sendMessage()` so
   * `setThreadCwd()`'s restart path (via `buildThreadSessionOptions()`
   * below) can share it. Returns false — having already emitted an 'error'
   * event — if the cwd is still missing after an attempted repair.
   */
  private ensureCwdExists(threadId: string, thread: Thread): boolean {
    if (!thread.cwd) return true;
    // The cwd of a remote thread is a path on the daemon's machine. The daemon's session policy
    // validates it at `session.open`; checking it here would stat (and "repair") a local path.
    if (thread.remote) return true;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (fs.existsSync(thread.cwd)) return true;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodePath = require('path') as typeof import('path');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const os = require('os') as typeof import('os');
    const worktreeContainer = nodePath.join(os.tmpdir(), 'claude-worktrees');
    const isVolatileWorktree = thread.cwd.startsWith(worktreeContainer + nodePath.sep);

    if (isVolatileWorktree) {
      // Use the dedicated repair path for tmpdir worktrees.
      this.repairStaleCwds();
    } else {
      // Non-volatile path (e.g. a project-directory worktree or a deleted
      // folder). Walk up to the nearest valid ancestor — same strategy as
      // repairStaleCwds() — and silently reroute the thread there.
      let fallback: string = thread.cwd;
      while (true) {
        const parent = nodePath.dirname(fallback);
        if (parent === fallback) { fallback = ''; break; }
        fallback = parent;
        if (fs.existsSync(fallback)) break;
      }
      if (!fallback || !fs.existsSync(fallback)) {
        fallback = this.vaultRoot || os.homedir();
      }
      console.warn(
        `[ClaudeThreads] Auto-repairing stale cwd for thread "${thread.title}": ` +
        `"${thread.cwd}" → "${fallback}"`,
      );
      this.setThreadCwd(threadId, fallback);
    }

    // If the cwd is still missing after attempted repair, surface a clear
    // error rather than letting Node emit the confusing ENOENT.
    if (!fs.existsSync(thread.cwd!)) {
      const err = new Error(
        `Working directory no longer exists: "${thread.cwd}". ` +
        `Use set_working_directory to point this thread at a valid path.`,
      );
      this.emit(threadId, { type: 'error', error: err });
      return false;
    }
    return true;
  }

  /**
   * Builds the full options needed to open (or restart) a thread's
   * `ThreadSession`: cwd validation/repair, additional directories, the
   * per-thread system-prompt context, MCP servers, secret env, and the
   * `SessionCallbacks` that wire the session's message pump back into
   * `ThreadEvent`s. Called both from `sendMessage()` (lazy first start) and
   * `setThreadCwd()` (explicit cwd-change restart, ADR-0002 §2). Returns
   * null if the thread's cwd is missing and couldn't be repaired (an
   * 'error' event has already been emitted in that case).
   */
  private buildThreadSessionOptions(
    threadId: string,
    thread: Thread,
    modelOverride?: string,
    latestMessageIsCurrentSend = true,
  ): HarnessSessionOptions | null {
    if (!this.ensureCwdExists(threadId, thread)) return null;
    if (thread.remote) return this.buildRemoteSessionOptions(threadId, thread, modelOverride, latestMessageIsCurrentSend);

    const additionalDirs = [...new Set([this.vaultRoot, thread.cwd].filter(Boolean))];
    const project = thread.projectId ? this.getProject(thread.projectId) : undefined;
    const envContext = buildEnvironmentSystemPrompt(
      this.vaultRoot,
      thread.cwd,
      this.settings.vaultFolder,
      this.settings.saveThreadsToVault,
      this.hostName,
    );
    const orchestratorRole = describeOrchestratorThread(threadId, {
      portfolioThreadId: this.settings.orchestratorThreadId,
      projects: this.getProjects(),
    });
    const orchestratorCharter = orchestratorRole ? buildOrchestratorCharter(orchestratorRole) : undefined;
    const projectDesc = project?.description?.trim();
    const goalContext = thread.goal
      ? orchestratorRole
        ? buildOrchestratorGoalContext(thread.goal)
        : `## Active Goal\nThe user has set a persistent goal for this thread: "${thread.goal}"\n` +
          'Keep working toward this goal across turns. If a reply would leave the goal unmet, ' +
          'state what remains and continue working on it. The goal stays active until the user clears it with /goal clear.'
      : '';
    // INTENTIONAL: thread.managerNotes, thread.proposedReply and
    // thread.pendingDecisions are never included
    // here. They are thread-orchestrator bookkeeping (inferred goal/status/cursor,
    // a drafted-but-unsent reply) meant to be visible only in the UI. Unlike
    // `goal` below — which the user explicitly asks to be injected into every
    // turn — leaking these into the session context would let the model see
    // its own prior "grading" of the thread and the orchestrator's draft before
    // Rick has approved it. Do not "fix" this by adding them to the list.
    const overviewContext = buildProjectOverviewContext(readProjectOverview(project, rel => this.readVaultFileSync(rel)));
    const appendSystemPrompt = composeAppendSystemPrompt({
      envContext,
      projectDesc,
      overviewContext,
      orchestratorCharter,
      goalContext,
    });
    const sessionMcpServers = this.mcpServerFactory ? this.mcpServerFactory(threadId, thread.cwd) : this.mcpServers;
    // Baseline for stale detection: options are rebuilt every turn but only used
    // when the session (re)starts, so record once per session object.
    const builtFor = this.sessions.get(threadId);
    if (builtFor && this.proxyMcpServersForThread && !this.sessionMcpSignatures.has(builtFor)) {
      this.sessionMcpSignatures.set(builtFor, this.proxyMcpSignature(threadId));
    }
    // The Agent Threads MCP server exposes the same canonical tool definitions to
    // Codex through its app-server dynamic-tool adapter and to OpenCode through a
    // loopback MCP bridge. Serializable external stdio/HTTP/SSE servers are
    // mirrored into both harnesses' per-session config.
    const codexDynamicTools = selectCanonicalHarnessTools<import('./HarnessSession').HarnessDynamicTool>(sessionMcpServers);
    const codexMcpServers = serializableMcpServers(sessionMcpServers);
    const githubEnv = this.githubEnvResolver
      ? this.githubEnvResolver(thread.cwd, { ...process.env, ...parseExtraEnv(effectiveExtraEnv(this.settings)) })
      : {};
    const resolvedSecretEnv = { ...githubEnv, ...(this.secretEnvResolver ? this.secretEnvResolver(project?.id) : {}) };
    const agentProfiles = loadAgentProfiles(this.settings.skillSources ?? []);
    // One skill-root list for every harness that discovers by parent directory
    // (Codex via skills/extraRoots/set, OpenCode via its native skills.paths).
    const baseSkillRoots = codexSkillRoots(
      this.settings.skillSources ?? [],
      this.pluginResourceDir
        ? require('path').join(this.pluginResourceDir, 'resources', 'skills')
        : undefined,
      // Vault-installed skills. These harnesses discover by parent root, so they get
      // the skills dir itself rather than the generated plugin root Claude uses.
      pluginSkillsRootFrom(this.pluginResourceDir ?? ''),
      this.localSkillsRoot(),
    );
    const peerSkillsDirs = this.peerSkills.list().length > 0
      ? [...new Set(this.peerSkillPlugins().map(p => (require('path') as typeof import('path')).dirname(p.path)))]
      : [];
    const skillRoots = [...new Set([...baseSkillRoots, ...peerSkillsDirs])];
    const roleScopedDisallowed = orchestratorRole
      ? mergeDisallowedTools(thread.disallowedTools, ORCHESTRATOR_ROLE_DISALLOWED_TOOLS)
      : thread.disallowedTools?.length
        ? [...thread.disallowedTools]
        : undefined;

    const effectivePermissionMode = resolveEffectivePermissionMode(this.settings, thread);

    return {
      cwd: thread.cwd,
      permissionMode: effectivePermissionMode,
      // Per-thread denylist + non-inherited orchestrator role lockout (see toolRestrictions.ts & orchestratorCharter.ts).
      ...(roleScopedDisallowed?.length ? { disallowedTools: roleScopedDisallowed } : {}),
      extraEnvRaw: effectiveExtraEnv(this.settings),
      // Session IDs are harness-specific. Existing threads predate the field
      // and are Claude threads, so they never get passed to Codex.
      resume: thread.sessionId,
      callbacks: this.buildSessionCallbacks(threadId, thread),
      additionalDirectories: additionalDirs,
      // modelOverride carries sendMessage()'s escalation-aware `model` local
      // (keywordModel ?? thread.model ?? harnessDefaultModel) through to a
      // brand-new session's start(). Without it, a thread's first-ever
      // message silently dropped the /escalate keyword: this method used to
      // independently recompute `thread.model ?? settings.defaultModel`,
      // never consulting the escalation resolution sendMessage() already
      // did. On an existing session, sendMessage()'s `else` branch already
      // applies the escalation-aware value directly via `session.setModel()`
      // — this override brings the very first message in line with that.
      // Other call sites (e.g. setThreadCwd()'s cwd-change restart) omit it
      // and fall back to the plain thread.model — correct there, since a
      // cwd-change restart isn't a new user message and has no escalation
      // keyword to apply.
      model: modelOverride ?? thread.model ?? resolveHarnessDefaultModel(this.settings, thread.agentHarness),
      appendSystemPrompt,
      resumeFallbackHistory: thread.sessionId
        ? (() => {
            const fallbackMsgs = this.messagesAfterContextReset(thread, latestMessageIsCurrentSend);
            return fallbackMsgs.length > 0 ? buildHistoryPreamble(fallbackMsgs, thread.cwd) : undefined;
          })()
        : undefined,
      secretEnv: resolvedSecretEnv,
      claude: {
        mcpServers: sessionMcpServers,
        disallowedTools: mergeDisallowedTools(
          this.settings.disallowedTools,
          thread.disallowedTools,
          orchestratorRole ? ORCHESTRATOR_ROLE_DISALLOWED_TOOLS : undefined,
        ),
        sessionOptions: this.buildSessionOptions(thread, agentProfiles),
      },
      codex: {
        computerUseEnabled: this.settings.codexComputerUseEnabled === true,
        networkAccessEnabled: thread.codexNetworkAccessEnabled ?? this.settings.codexNetworkAccessDefault === true,
        localSkillsRoot: this.localSkillsRoot(),
        ...resolveCodexPermissions(effectivePermissionMode),
        ...(this.settings.codexEffort && this.settings.codexEffort !== 'default'
          ? { effort: this.settings.codexEffort }
          : {}),
        skillRoots,
        dynamicTools: codexDynamicTools,
        mcpServers: codexMcpServers,
        agentProfiles,
      },
      opencode: {
        dynamicTools: codexDynamicTools,
        mcpServers: codexMcpServers,
        skillRoots,
      },
      antigravity: {
        dynamicTools: codexDynamicTools,
        mcpServers: codexMcpServers,
      },
    };
  }

  /**
   * Options for a thread whose session runs on a daemon. Everything that names
   * a local path or carries a local secret is left out on purpose (the vault
   * root, MCP server instances, keychain-derived env, container routing); the
   * wire projection in `remote/sessionSpec.ts` is the second filter.
   */
  private buildRemoteSessionOptions(
    threadId: string,
    thread: Thread,
    modelOverride: string | undefined,
    latestMessageIsCurrentSend: boolean,
  ): HarnessSessionOptions {
    const remote = thread.remote!;
    const project = thread.projectId ? this.getProject(thread.projectId) : undefined;
    const daemonName = this.remoteDaemons?.nameOf(remote.daemonId) ?? remote.daemonId;
    const vaultMapping = this.remoteDaemons?.vaultMappingOf?.(remote.daemonId);
    const mounts = this.remoteDaemons?.mountsOf?.(remote.daemonId);
    const hostToolsEnabled = !!this.remoteHostToolsFactory && this.remoteDaemons?.hostToolsOf?.(remote.daemonId)?.enabled === true;
    const harness: AgentHarness = thread.agentHarness ?? 'claude';
    const orchestratorRole = describeOrchestratorThread(threadId, {
      portfolioThreadId: this.settings.orchestratorThreadId,
      projects: this.getProjects(),
    });
    const orchestratorCharter = orchestratorRole ? buildOrchestratorCharter(orchestratorRole) : undefined;
    const goalContext = thread.goal
      ? orchestratorRole
        ? buildOrchestratorGoalContext(thread.goal)
        : `## Active Goal\nThe user has set a persistent goal for this thread: "${thread.goal}"\n` +
          'Keep working toward this goal across turns. If a reply would leave the goal unmet, ' +
          'state what remains and continue working on it. The goal stays active until the user clears it with /goal clear.'
      : '';
    const appendSystemPrompt = [
      buildRemoteEnvironmentPrompt(
        remote.remoteCwd,
        daemonName,
        this.hostName,
        vaultMapping
          ? { mapping: vaultMapping, vaultFolder: this.settings.vaultFolder, saveThreadsToVault: this.settings.saveThreadsToVault }
          : undefined,
        { hostTools: hostToolsEnabled, ...(mounts?.length ? { mounts } : {}) },
      ),
      project?.description?.trim(),
      orchestratorCharter,
      goalContext,
    ].filter(Boolean).join('\n\n');
    const agentProfiles = loadAgentProfiles(this.settings.skillSources ?? []);
    // External MCP servers: only what a daemon can use (http/sse it can reach, no secrets) goes along; the rest is
    // dropped and the user is told once per change.
    const hostToolSettings = this.remoteDaemons?.hostToolsOf?.(remote.daemonId);
    const partition = partitionExternalMcpServers(this.settings.mcpServers, hostToolSettings?.mcpAllowlist, this.remoteDaemons?.mcpSyncOf?.(remote.daemonId));
    const resume = thread.sessionId;
    const extras = this.remoteSessionExtras?.(threadId);
    const effectivePermissionMode = resolveEffectivePermissionMode(this.settings, thread);
    const common = {
      cwd: remote.remoteCwd,
      permissionMode: effectivePermissionMode,
      extraEnvRaw: '',
      resume,
      callbacks: this.buildSessionCallbacks(threadId, thread),
      appendSystemPrompt,
      resumeFallbackHistory: resume
        ? (() => {
            const fallbackMsgs = this.messagesAfterContextReset(thread, latestMessageIsCurrentSend);
            return fallbackMsgs.length > 0 ? buildHistoryPreamble(fallbackMsgs, remote.remoteCwd) : undefined;
          })()
        : undefined,
    };
    const passthrough = Object.keys(partition.passthrough).length ? partition.passthrough : undefined;
    const remoteRoleDisallowed = orchestratorRole
      ? mergeDisallowedTools(thread.disallowedTools, ORCHESTRATOR_ROLE_DISALLOWED_TOOLS)
      : thread.disallowedTools?.length
        ? [...thread.disallowedTools]
        : undefined;
    if (harness === 'claude') {
      return {
        ...common,
        ...(remoteRoleDisallowed?.length ? { disallowedTools: remoteRoleDisallowed } : {}),
        model: modelOverride ?? thread.model ?? resolveHarnessDefaultModel(this.settings, 'claude'),
        claude: {
          disallowedTools: mergeDisallowedTools(
            this.settings.disallowedTools,
            thread.disallowedTools,
            orchestratorRole ? ORCHESTRATOR_ROLE_DISALLOWED_TOOLS : undefined,
          ),
          sessionOptions: this.buildSessionOptions(thread, agentProfiles),
          ...(passthrough ? { remoteMcpServers: passthrough } : {}),
          ...(extras?.envKind ? { remoteEnvKind: extras.envKind } : {}),
          ...(extras?.pluginPaths?.length ? { remotePluginPaths: extras.pluginPaths } : {}),
        },
      };
    }
    // Codex, OpenCode and Antigravity: resolve each harness's own default model, the
    // denylist is the top-level one (Claude's tool names are ignored by the daemon's adapters except Bash/edits), and
    // the vetted MCP servers go in the harness's own block, which `projectSessionOptions` reads back. An explicit
    // three-way choice: a new harness must be added here, not silently become OpenCode.
    const disallowed = mergeDisallowedTools(
      this.settings.disallowedTools,
      thread.disallowedTools,
      orchestratorRole ? ORCHESTRATOR_ROLE_DISALLOWED_TOOLS : undefined,
    );
    const mcpBlock = passthrough ? { mcpServers: passthrough } : {};
    return {
      ...common,
      ...(disallowed.length ? { disallowedTools: disallowed } : {}),
      model: modelOverride ?? thread.model ?? resolveHarnessDefaultModel(this.settings, harness),
      ...(harness === 'codex'
        ? {
            codex: {
              networkAccessEnabled: thread.codexNetworkAccessEnabled === true,
              ...resolveCodexPermissions(effectivePermissionMode),
              ...(this.settings.codexEffort && this.settings.codexEffort !== 'default' ? { effort: this.settings.codexEffort } : {}),
              ...mcpBlock,
            },
          }
        : harness === 'antigravity'
          ? { antigravity: { ...mcpBlock } }
          : { opencode: { ...mcpBlock } }),
      // The session environment (Extra env, keychain secrets) reaches every harness through the daemon's credential
      // kind; skill plugin paths are Claude plugins and are not sent to Codex or OpenCode.
      ...(extras?.envKind ? { claude: { remoteEnvKind: extras.envKind } } : {}),
    };
  }

  /**
   * Clears the transient `'reconnecting'` status set by `onReconnecting`
   * (see below) once the auto-retried continuation turn actually starts
   * producing events again. Under the old per-turn model, this reset
   * happened implicitly: the continuation was a brand-new `sendMessage()`
   * call, which sets `thread.status = 'active'` at its own top (`:738`).
   * Under the new long-lived-`ThreadSession` model there is no such call —
   * `ThreadSession.pumpMessages()`'s catch block calls `this.send(...)`
   * internally, with no `sendMessage()`/`ThreadManager` round-trip at all —
   * so nothing would otherwise clear `'reconnecting'` if the continuation
   * succeeds.
   *
   * Called from whichever of `onToken`/`onMessage`/`onStatus` fires first
   * once the continuation's generation resumes producing events, mirroring
   * the existing pattern elsewhere in this file of guarding a state
   * transition with "if it's currently in the state I'm about to leave"
   * (e.g. the `pendingPlan`/`pendingQuestions` safety nets in `onDone`/
   * `onError` below) rather than introducing a new dedicated signal from
   * `ThreadSession`. `onToken` is expected to fire first in the common case
   * (`includePartialMessages: true` streams text deltas before the final
   * `assistant` message), but a continuation whose first action is a tool
   * call with no preceding text would skip straight to `onMessage` (or, for
   * a `compacting`/`requesting` status flip mid-continuation, `onStatus`) —
   * covering all three is what actually guarantees the thread never gets
   * stuck showing `'reconnecting'` forever once real progress resumes,
   * regardless of what shape that progress takes.
   *
   * Deliberately NOT cleared in `onDone`/`onInterrupted`/`onError`: those
   * already unconditionally set `thread.status` to `'waiting'`/`'waiting'`/
   * `'error'` respectively, so a reconnecting thread that settles without
   * ever producing a visible event (unlikely, but not impossible) still
   * ends up in a correct terminal status without needing this helper too.
   */
  private clearReconnectingStatus(thread: Thread): void {
    if (thread.status === 'reconnecting') {
      thread.status = 'active';
      this.touch(thread);
    }
  }

  /**
   * Builds the `SessionCallbacks` that wire a `ThreadSession`'s message pump
   * back into `ThreadEvent`s for this thread. Built once per `start()`/
   * `restart()` call — NOT once per turn, unlike the old per-turn
   * `ClaudeSession`'s callback object. Per-turn accumulation that used to
   * live in local variables scoped to one `sendMessage()` call (tool-result
   * images, in-flight background tasks) now lives in instance state
   * (`pendingToolResultImages`, `activeBgTasks`) keyed by threadId, since
   * these callbacks are reused across every turn of the thread's session.
   */
  private buildSessionCallbacks(threadId: string, thread: Thread): SessionCallbacks {
    // Captured once, when this session's callbacks are built (i.e. when the
    // session is opened against a particular cwd). If a cwd change lands
    // mid-turn, thread.cwd will have moved on by the time onDone fires; the
    // guard below then refuses to write back a sessionId that belongs to the
    // OLD directory's project (see onDone).
    const cwdAtStart = thread.cwd;
    const harnessAtStart = thread.agentHarness ?? 'claude';
    const generationAtStart = thread.sessionGeneration ?? 0;
    const isCurrentGeneration = () =>
      this.threads.get(threadId) === thread
      && (thread.sessionGeneration ?? 0) === generationAtStart;
    const callbacks: SessionCallbacks = {
      onRawEvent: (event) => {
        if (!isCurrentGeneration()) return;
        if (thread.private) return;
        if (!this.settings.saveRawLogs || !this.vaultRoot) return;
        // Record the log path on the thread the first time we write, so the
        // markdown note's `raw_log` frontmatter can link to it.
        if (!thread.rawLogPath) {
          thread.rawLogPath = this.rawLogWriter.vaultRelativePath(thread.id);
        }
        this.rawLogWriter.append(
          thread.id,
          thread.sessionId,
          typeof event.type === 'string' ? event.type : 'unknown',
          event,
        );
      },
      onToken: (text) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        this.clearReconnectingStatus(thread);
        this.emit(threadId, { type: 'token', text });
      },
      onThinking: (text) => {
        if (!isCurrentGeneration()) return;
        this.clearReconnectingStatus(thread);
        this.threadActivity.set(threadId, text);
        this.emit(threadId, { type: 'thinking', text });
      },
      onStreamReset: () => {
        if (!isCurrentGeneration()) return;
        this.emit(threadId, { type: 'stream_reset' });
      },
      onToolUse: (record) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        this.threadActivity.set(threadId, record.summary);
        // Persist file paths for Write/Edit tools so they survive tab switches.
        if (record.name === 'Write' || record.name === 'Edit') {
          const filePath = record.summary.replace(/^[^:]+: /, '');
          if (filePath) {
            if (!thread.editedFiles) thread.editedFiles = [];
            if (!thread.editedFiles.includes(filePath)) thread.editedFiles.push(filePath);
          }
        }
        if (record.toolUseId) this.liveToolRecords.set(record.toolUseId, record);
        this.emit(threadId, { type: 'tool_use', record });
      },
      onFilesEdited: (paths) => {
        if (!isCurrentGeneration()) return;
        const added: string[] = [];
        if (!thread.editedFiles) thread.editedFiles = [];
        for (const filePath of paths) {
          if (!filePath || thread.editedFiles.includes(filePath)) continue;
          thread.editedFiles.push(filePath);
          added.push(filePath);
        }
        if (added.length > 0) this.emit(threadId, { type: 'files_edited', paths: added });
      },
      onRecap: (summary) => {
        if (!isCurrentGeneration()) return;
        thread.recap = summary;
        this.emit(threadId, { type: 'recap', summary });
      },
      onMessage: (content, toolCalls) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        this.clearReconnectingStatus(thread);
        const images = this.pendingToolResultImages.get(threadId);
        const assistantMsg: ChatMessage = {
          id: crypto.randomUUID(),
          role: 'assistant',
          content,
          timestamp: this.now(),
          agentHarness: harnessAtStart,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          toolResultImages: images && images.length > 0 ? [...images] : undefined,
        };
        this.pendingToolResultImages.delete(threadId);
        thread.messages.push(assistantMsg);
        this.touch(thread);
        // Externalize tool-result images to vault files (see sendMessage above).
        this.externalizeMessageImages(threadId, assistantMsg);
        // Surface links the assistant shared in the recent-files pill. Kept in
        // linkedUrls (not editedFiles) so file counts stay about files.
        const urls = extractUrls(content).filter(u => !thread.linkedUrls?.includes(u));
        if (urls.length > 0) {
          thread.linkedUrls = [...(thread.linkedUrls ?? []), ...urls].slice(-50);
          this.emit(threadId, { type: 'files_edited', paths: urls });
        }
        this.emit(threadId, { type: 'message', message: assistantMsg });
      },
      onDone: (sessionId, cost, _numTurns, metadata) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        // Only persist this sessionId if the cwd hasn't changed since this
        // session was opened. setThreadCwd() (enter_worktree /
        // set_working_directory) clears thread.sessionId and defers the
        // session rebuild to the next turn (see setThreadCwd()); if the
        // change landed mid-turn, this sessionId belongs to the OLD
        // directory's Claude Code project. Writing it back would resurrect
        // the id setThreadCwd() just cleared, and the next turn would try to
        // `resume` an old-dir session in the new dir — failing with "No
        // conversation found". The guard keeps thread.sessionId undefined so
        // the next turn starts fresh in the new cwd with a history preamble.
        if (thread.cwd === cwdAtStart) {
          thread.sessionId = sessionId;
        }
        if ((metadata?.queuedTurnCount ?? 0) > 0) {
          const pendingIds = this.pendingUserMessageIds.get(threadId);
          if (pendingIds && metadata?.userMessageUuid) {
            const remaining = pendingIds.filter((id) => id !== metadata.userMessageUuid);
            if (remaining.length > 0) this.pendingUserMessageIds.set(threadId, remaining);
            else this.pendingUserMessageIds.delete(threadId);
          }
          this.touch(thread);
          thread.status = 'active';
          return;
        }
        this.touch(thread);
        thread.status = 'waiting';
        thread.streamCloseRetryCount = 0; // TODO: likely vestigial post-Stage-C — see types.ts's doc comment on this field
        thread.rateLimitRetryCount = 0;
        const lastMsg = thread.messages[thread.messages.length - 1];
        if (lastMsg?.role === 'assistant' && cost > 0) {
          lastMsg.cost = cost;
        }
        this.threadActivity.delete(threadId);
        // This generation settled successfully — every user message pushed
        // since the last settlement (including any that coalesced into this
        // same generation per ADR-0002 §2) has now been answered. Nothing to
        // roll back, just stop tracking them.
        this.pendingUserMessageIds.delete(threadId);
        if (thread.pendingHarnessHandoff && (thread.sessionId || thread.remote?.nativeSessionId)) delete thread.pendingHarnessHandoff;
        this.releaseHarnessHandoffClaim(threadId);

        // Safety net: if a pending plan somehow survived to onDone (e.g. the
        // session completed without user action), clear it so a stale card
        // can't reappear on the next focus.
        if (thread.pendingPlan) {
          delete thread.pendingPlan;
          this.pendingPlanResolvers.delete(threadId);
          this.emit(threadId, { type: 'pending_plan_changed', planText: undefined });
        }

        // Same safety net for a dangling pending question.
        if (thread.pendingQuestions) {
          delete thread.pendingQuestions;
          this.pendingQuestionResolvers.delete(threadId);
          this.emit(threadId, { type: 'pending_question_changed', questions: undefined });
        }

        // If any background tasks started but never notified, persist them so
        // main.ts can schedule polling resumption after the session closes.
        const activeBgTasksForThread = this.activeBgTasks.get(threadId);
        if (activeBgTasksForThread && activeBgTasksForThread.size > 0) {
          const newPending: PendingBackgroundTask[] = Array.from(activeBgTasksForThread.entries()).map(
            ([taskId, { description, startedAt }]) => ({ taskId, description, startedAt, pollCount: 0 }),
          );
          // Merge with any already-persisted tasks (dedup by taskId).
          const existing = thread.pendingBackgroundTasks ?? [];
          const existingIds = new Set(existing.map(t => t.taskId));
          thread.pendingBackgroundTasks = [
            ...existing,
            ...newPending.filter(t => !existingIds.has(t.taskId)),
          ];
          this.emit(threadId, { type: 'background_tasks_pending', tasks: thread.pendingBackgroundTasks });
        }

        // Peer review does not require a mounted list/board. Invalidate here
        // before persistence listeners run, so completed work is always New.
        thread.reviewed = false;
        this.emit(threadId, { type: 'done' });
        this.emitRunStateSettledWhenIdle(threadId);
        this.scheduleQueuedMessageFlush(threadId);
      },
      onInterrupted: (_sessionId) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        this.releaseHarnessHandoffClaim(threadId);
        // Roll back every orphaned, unresolved user message — not just the
        // trailing one. Under the old per-turn model, sendMessage() gated on
        // "busy," so at most one user message could ever be unresolved when
        // an interrupt landed, and matching its exact userMsg.id (captured
        // in that turn's own closure) was enough. Under ADR-0002 §2's
        // confirmed always-safe-to-send() model there's no such gate: a
        // follow-up (or several) can be pushed to thread.messages while a
        // prior generation is still in flight and coalesce into it (or land
        // just before the interrupt), so more than one trailing message can
        // be unresolved at once. pendingUserMessageIds tracks every id
        // pushed since the last settlement, so roll back all of them — not
        // just the last — or an earlier one is left in the transcript
        // looking answered when it never was.
        const pendingIds = this.pendingUserMessageIds.get(threadId);
        if (pendingIds && pendingIds.length > 0) {
          const idSet = new Set(pendingIds);
          thread.messages = thread.messages.filter((m) => !idSet.has(m.id));
        }
        this.pendingUserMessageIds.delete(threadId);
        this.touch(thread);
        thread.status = 'waiting';
        // Do NOT update thread.sessionId — the last successful session ID is still valid
        this.threadActivity.delete(threadId);
        this.queuedMessages.delete(threadId);
        this.emit(threadId, { type: 'interrupted' });
        this.emitRunStateSettledWhenIdle(threadId);
      },
      onError: (err) => {
        if (!isCurrentGeneration()) return;
        this.touchSessionActivity(threadId);
        this.releaseHarnessHandoffClaim(threadId);
        // Safety net: always clean up a pending plan card here, mirroring
        // the onDone safety net above — otherwise an errored session (e.g.
        // during a long ExitPlanMode wait) leaves the card stuck forever
        // and its resolvers leak, since they resolve a promise for a
        // session that has already exited.
        if (thread.pendingPlan) {
          delete thread.pendingPlan;
          this.pendingPlanResolvers.delete(threadId);
          this.emit(threadId, { type: 'pending_plan_changed', planText: undefined });
        }

        // Transport-error auto-retry is now entirely ThreadSession's job
        // (ADR-0002 §2: "process died → respawn with resume" becomes
        // `session.restart('transport-error')`, handled internally in
        // ThreadSession's pump loop before this callback is ever reached —
        // see the `catch` block in `ThreadSession.pumpMessages()`). By the
        // time onError fires here, ThreadSession has already either
        // exhausted its own one-shot retry budget or determined the error
        // isn't transport-related — either way it's terminal from
        // ThreadManager's perspective, so there is no longer a second
        // retry-and-requeue branch here.
        this.touch(thread);
        thread.lastError = err.message;
        thread.status = 'error';
        thread.streamCloseRetryCount = 0; // TODO: likely vestigial post-Stage-C — see types.ts's doc comment on this field
        thread.rateLimitRetryCount = 0;
        this.threadActivity.delete(threadId);
        this.queuedMessages.delete(threadId);
        // Terminal, like onDone — stop tracking these ids as unresolved.
        // Unlike onInterrupted, an error doesn't roll the messages back
        // (matches the pre-existing behavior: only an explicit interrupt
        // ever popped messages).
        this.pendingUserMessageIds.delete(threadId);
        this.emit(threadId, { type: 'error', error: err });
        this.emitRunStateSettledWhenIdle(threadId);
      },
      onPermissionRequest: (toolName, detail) => {
        if (!isCurrentGeneration()) return Promise.resolve(false);
        return this.enqueuePermissionPrompt(threadId, toolName, detail, isCurrentGeneration);
      },
      onAskUserQuestion: (questions) => {
        if (!isCurrentGeneration()) return Promise.resolve({});
        const epochAtEnqueue = this.questionInterruptEpoch.get(threadId) ?? 0;
        const prompt = async (): Promise<Record<string, string>> => {
          // Re-check: the session may have been replaced or interrupted while queued.
          if (!isCurrentGeneration()) return {};
          if ((this.questionInterruptEpoch.get(threadId) ?? 0) !== epochAtEnqueue) return {};
          // Persist the question set so the card can be restored after a
          // reload/crash OR after the user switches threads mid-session,
          // mirroring the pendingPlan pattern.
          thread.pendingQuestions = questions;
          this.touch(thread);
          this.emit(threadId, { type: 'pending_question_changed', questions });
          this.emit(threadId, { type: 'question_ready', questions });
          try {
            return await this.questionHandler(threadId, questions);
          } finally {
            delete thread.pendingQuestions;
            this.touch(thread);
            this.pendingQuestionResolvers.delete(threadId);
            this.emit(threadId, { type: 'pending_question_changed', questions: undefined });
          }
        };
        // Start immediately (synchronously) when nothing is queued so state is
        // visible to callers right away; otherwise wait for the predecessor.
        const previous = this.questionQueue.get(threadId);
        const result = previous ? previous.then(prompt, prompt) : prompt();
        const tail = result.catch(() => undefined);
        this.questionQueue.set(threadId, tail);
        void tail.then(() => {
          if (this.questionQueue.get(threadId) === tail) this.questionQueue.delete(threadId);
        });
        return result;
      },
      onAskUserQuestionCanceled: () => {
        if (!isCurrentGeneration()) return;
        this.pendingQuestionResolvers.get(threadId)?.({});
      },
      onOpenNewTab: (title, initialPrompt) => isCurrentGeneration()
        ? this.openNewTabHandler(title, initialPrompt)
        : Promise.resolve({ threadId: '', title: '' }),
      onStatus: (status) => {
        if (!isCurrentGeneration()) return;
        this.clearReconnectingStatus(thread);
        this.emit(threadId, { type: 'status', status });
      },
      onReconnecting: (error) => {
        if (!isCurrentGeneration()) return;
        // Mirrors the old per-turn model's ThreadManager.sendMessage()
        // onError branch (see ClaudeSession.ts's SessionCallbacks.onReconnecting
        // doc comment) as closely as possible: mark the thread as
        // reconnecting and emit the same 'reconnecting' event the UI
        // (ThreadsView.ts's `case 'reconnecting':`) already knows how to
        // render. Cleared by clearReconnectingStatus() once the internally
        // auto-retried continuation turn actually starts producing events
        // again (see that method's doc comment for why onDone/onError don't
        // also need to clear it).
        thread.status = 'reconnecting';
        this.touch(thread);
        this.emit(threadId, { type: 'reconnecting', error });
      },
      onRateLimitRetry: (attempt, maxRetries, delayMs) => {
        if (!isCurrentGeneration()) return;
        // A rate-limit / overload reject that ThreadSession is silently
        // replaying after a backoff (see its pumpMessages() catch block).
        // Share the transport-error path's transient 'reconnecting' status —
        // both are auto-recovered, non-terminal, and cleared by
        // clearReconnectingStatus() once the replayed turn produces events —
        // but emit a distinct event so the UI can show rate-limit-specific
        // copy (attempt N/M, retrying in Ns).
        thread.status = 'reconnecting';
        thread.rateLimitRetryCount = attempt;
        this.touch(thread);
        this.emit(threadId, { type: 'rate_limit_retry', attempt, maxRetries, delayMs });
      },
      onAuthRetry: (error) => {
        if (!isCurrentGeneration()) return;
        // Expired sign-in: ThreadSession is restarting its CLI process (the
        // new one re-reads the keychain) and replaying the turn once. Same
        // transient treatment as the other auto-recoveries above.
        thread.status = 'reconnecting';
        this.touch(thread);
        this.emit(threadId, { type: 'auth_retry', error });
      },
      onAuthRequired: (message) => {
        if (!isCurrentGeneration()) return;
        // The silent retry failed too. Record the state that drives the
        // in-thread "Sign in to Claude" banner, then settle exactly like any
        // terminal error (the user message stays in the transcript, once).
        thread.authRequired = { message, at: this.now() };
        callbacks.onError(new Error(message));
      },
      onCompact: (trigger, preTokens) => {
        if (!isCurrentGeneration()) return;
        const compactMsg: ChatMessage = {
          id: crypto.randomUUID(),
          role: 'compact',
          content: '',
          timestamp: this.now(),
          compactTrigger: trigger,
          preTokens,
        };
        thread.messages.push(compactMsg);
        this.touch(thread);
        this.emit(threadId, { type: 'compact', message: compactMsg });
      },
      onTaskStarted: (taskId, description, skipTranscript, taskType, workflowName, subagentType, parentNativeAgentId, model) => {
        if (!isCurrentGeneration()) return;
        this.threadActivity.set(threadId, description);
        // Background tasks use skipTranscript=true. Track them so we can detect
        // if they're still running when the session ends.
        if (skipTranscript) {
          const active = this.activeBgTasks.get(threadId) ?? new Map<string, { description: string; startedAt: number }>();
          active.set(taskId, { description, startedAt: this.now() });
          this.activeBgTasks.set(threadId, active);
        }
        if (AgentRunStore.isAgentTask({ skipTranscript, taskType, subagentType })) {
          this.agentRuns.observeStart({
            threadId, harness: harnessAtStart, nativeAgentId: taskId, sessionGeneration: generationAtStart,
            taskId, description, role: subagentType, parentNativeAgentId, model,
          }, this.now());
          this.persistAgentRuns(thread);
        }
        this.emit(threadId, { type: 'task_started', taskId, description, skipTranscript, taskType, workflowName, subagentType });
      },
      onTaskUpdated: (taskId, patch) => {
        if (!isCurrentGeneration()) return;
        const run = this.agentRuns.getByNativeId(threadId, harnessAtStart, taskId, generationAtStart);
        if (run) {
          if (patch.description) run.description = patch.description;
          const status = patch.status === 'completed' ? 'completed' : patch.status === 'failed' ? 'failed' : patch.status === 'killed' ? 'interrupted' : patch.status === 'pending' ? 'waiting' : 'working';
          this.agentRuns.observeStatus(threadId, run.harness, taskId, status, undefined, patch.error, this.now(), generationAtStart);
          this.persistAgentRuns(thread);
        }
        this.emit(threadId, { type: 'task_updated', taskId, ...patch });
      },
      onTaskProgress: (taskId, description, lastToolName) => {
        if (!isCurrentGeneration()) return;
        const suffix = lastToolName ? ` · ${lastToolName}` : '';
        this.threadActivity.set(threadId, description + suffix);
        const run = this.agentRuns.getByNativeId(threadId, harnessAtStart, taskId, generationAtStart);
        if (run) {
          this.agentRuns.observeActivity(threadId, run.harness, taskId, { kind: lastToolName ? 'tool' : 'activity', text: description, toolName: lastToolName, timestamp: this.now() }, generationAtStart);
          this.persistAgentRuns(thread);
        }
        this.emit(threadId, { type: 'task_progress', taskId, description, lastToolName });
      },
      onTaskNotification: (taskId, status, summary) => {
        if (!isCurrentGeneration()) return;
        // Task resolved — remove from background tracking set.
        this.activeBgTasks.get(threadId)?.delete(taskId);
        // Also clear from persisted state (handles notifications that arrive
        // on a poll-resume after a previous session missed them).
        this.clearPendingBackgroundTask(threadId, taskId);
        const run = this.agentRuns.getByNativeId(threadId, harnessAtStart, taskId, generationAtStart);
        if (run) {
          this.agentRuns.observeStatus(threadId, run.harness, taskId, status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'interrupted', summary, undefined, this.now(), generationAtStart);
          this.persistAgentRuns(thread);
        }
        this.emit(threadId, { type: 'task_notification', taskId, status, summary });
        this.scheduleGoalContextProcessing(threadId);
      },
      onNotification: (text, priority) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'notification', text, priority }); },
      onApiRetry: (attempt, maxRetries, error, meta) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'api_retry', attempt, maxRetries, error, errorStatus: meta?.errorStatus, retryDelayMs: meta?.retryDelayMs }); },
      onPermissionDenied: (toolName, toolUseId, message, agentId, decisionReasonType) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'permission_denied', toolName, toolUseId, message, agentId, decisionReasonType }); },
      onRateLimit: (limitStatus, resetsAt) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'rate_limit', limitStatus, resetsAt }); },
      onUsage: (usage) => {
        if (!isCurrentGeneration()) return;
        thread.usageSnapshot = usage;
        this.touch(thread);
        this.emit(threadId, { type: 'usage', usage });
      },
      onActiveModel: (model) => {
        if (!isCurrentGeneration() || thread.activeModel === model) return;
        thread.activeModel = model;
        this.emit(threadId, { type: 'active_model', model });
      },
      onModelFallback: (trigger, fromModel, toModel) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'model_fallback', trigger, fromModel, toModel }); },
      onModelRefusalFallback: (refusal) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'model_refusal_fallback', ...refusal }); },
      onModelRefusalNoFallback: (refusal) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'model_refusal_no_fallback', ...refusal }); },
      onToolProgress: (toolUseId, toolName, elapsedSeconds) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'tool_progress', toolUseId, toolName, elapsedSeconds }); },
      onMemoryRecall: (paths, mode) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'memory_recall', paths, mode }); },
      onMcpServerStatus: (servers) => {
        // A daemon's MCP health is a property of the daemon, shown in its settings; a local session has no such view.
        if (isCurrentGeneration() && thread.remote) this.daemonMcpStatus?.set(thread.remote.daemonId, servers);
      },
      onCommandsChanged: (commands) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'commands_changed', commands }); },
      onTaskProgressSummary: (taskId, summary) => {
        if (!isCurrentGeneration()) return;
        const run = this.agentRuns.getByNativeId(threadId, harnessAtStart, taskId, generationAtStart);
        if (run) {
          this.agentRuns.observeActivity(threadId, run.harness, taskId, { kind: 'activity', text: summary, timestamp: this.now() }, generationAtStart);
          this.persistAgentRuns(thread);
        }
        this.emit(threadId, { type: 'task_progress_summary', taskId, summary });
      },
      onGitOperation: (summary) => { if (isCurrentGeneration()) this.emit(threadId, { type: 'git_operation', summary }); },
      onToolResult: (toolUseId, status, durationMs) => {
        if (!isCurrentGeneration()) return;
        // Local sessions mutate the shared record in place, but a remote
        // session replays wire events, so the records held by the streaming
        // buffer and by committed messages are separate copies: settle every
        // copy here or finished calls keep showing as running.
        const settle = (r: ToolCallRecord | undefined): void => {
          if (!r || r.toolUseId !== toolUseId) return;
          r.status = status;
          if (durationMs !== undefined) r.durationMs = durationMs;
        };
        settle(this.liveToolRecords.get(toolUseId));
        this.liveToolRecords.delete(toolUseId);
        for (let i = thread.messages.length - 1; i >= 0 && i >= thread.messages.length - 50; i--) {
          for (const r of thread.messages[i].toolCalls ?? []) settle(r);
        }
        this.emit(threadId, { type: 'tool_result_status', toolUseId, status, durationMs });
      },
      onEnterPlanMode: () => { if (isCurrentGeneration()) this.emit(threadId, { type: 'enter_plan_mode' }); },
      onPlanModeRequested: () => {
        if (!isCurrentGeneration()) return;
        // Codex crosses a safe turn boundary before entering Plan mode. Persist
        // the reduced-capability state here; the adapter owns the matching
        // app-server settings update so there is one live control request.
        thread.permissionMode = 'plan';
        this.touch(thread);
        this.emit(threadId, { type: 'permission_mode_changed', mode: 'plan' });
      },
      onPlanApprovalCommitted: () => {
        if (!isCurrentGeneration()) return;
        thread.permissionMode = 'default';
        this.touch(thread);
        this.emit(threadId, { type: 'permission_mode_changed', mode: 'default' });
        delete thread.pendingPlan;
        this.pendingPlanResolvers.delete(threadId);
        this.emit(threadId, { type: 'pending_plan_changed', planText: undefined });
      },
      onPlanTransitionError: (error) => {
        if (!isCurrentGeneration()) return;
        thread.lastError = error.message;
        this.touch(thread);
        this.emit(threadId, { type: 'plan_transition_error', error });
      },
      onPlanReady: (planText, approve, reject) => {
        if (!isCurrentGeneration()) return;
        // Persist the plan text so the card can be restored after a reload/crash
        // OR after the user switches threads mid-session.
        thread.pendingPlan = planText;
        this.touch(thread);
        this.emit(threadId, { type: 'pending_plan_changed', planText });
        // Wrap callbacks to clear both the persisted plan and the in-memory
        // resolvers when the user acts on the card.
        const wrappedApprove = (editedPlan?: string) => {
          // Both harnesses leave plan mode on approval. Persist that transition
          // before emitting any save-triggering event so data.json can never
          // capture a cleared card with stale Plan mode.
          if (thread.agentHarness === 'codex') {
            approve(editedPlan);
            return;
          } else {
            this.setThreadPermissionMode(threadId, 'default');
          }
          delete thread.pendingPlan;
          this.touch(thread);
          this.pendingPlanResolvers.delete(threadId);
          this.emit(threadId, { type: 'pending_plan_changed', planText: undefined });
          approve(editedPlan);
        };
        const wrappedReject = (): boolean => {
          delete thread.pendingPlan;
          this.touch(thread);
          this.pendingPlanResolvers.delete(threadId);
          this.emit(threadId, { type: 'pending_plan_changed', planText: undefined });
          const adapterHadFeedback = reject();
          const queued = this.queuedMessages.get(threadId) ?? [];
          const managerHadFeedback = queued.length > 0;
          if (managerHadFeedback) {
            this.releaseRejectedPlanFeedback(threadId);
          }
          return adapterHadFeedback || managerHadFeedback;
        };
        // Store resolvers in-memory so restorePendingPlanCard() can re-wire the
        // card after the user switches threads and switches back mid-session.
        this.pendingPlanResolvers.set(threadId, { approve: wrappedApprove, reject: wrappedReject });
        this.emit(threadId, { type: 'plan_ready', planText, approve: wrappedApprove, reject: wrappedReject });
      },
      onCapabilitiesDiscovered: (models, agents) => {
        if (isCurrentGeneration()) this.emit(threadId, { type: 'capabilities_discovered', models, agents });
      },
      onElicitation: (request, signal) => {
        if (!isCurrentGeneration()) {
          return Promise.resolve({ action: 'cancel' } as import('@anthropic-ai/claude-agent-sdk').ElicitationResult);
        }
        return new Promise<import('@anthropic-ai/claude-agent-sdk').ElicitationResult>((resolve) => {
          this.emit(threadId, { type: 'elicitation_request', request, signal, respond: resolve });
        });
      },
      onFileUserModified: (filePath) => {
        if (!isCurrentGeneration()) return;
        if (!thread.userModifiedFiles) thread.userModifiedFiles = [];
        if (!thread.userModifiedFiles.includes(filePath)) thread.userModifiedFiles.push(filePath);
        this.emit(threadId, { type: 'file_user_modified', filePath });
      },
      onToolResultImages: (images) => {
        if (!isCurrentGeneration()) return;
        const existing = this.pendingToolResultImages.get(threadId) ?? [];
        existing.push(...images);
        this.pendingToolResultImages.set(threadId, existing);
        this.emit(threadId, { type: 'tool_result_images', images });
      },
      onTaskEvent: (event) => {
        if (!isCurrentGeneration()) return;
        this.applyTaskEvent(thread, event);
        this.emit(threadId, { type: 'tasks_updated', tasks: thread.tasks ?? [] });
      },
    };
    return callbacks;
  }

  /**
   * `ThreadSession._turnInFlight` flips to `false` immediately AFTER
   * onDone/onInterrupted/onError returns (see the `case 'result':` handler
   * in `ThreadSession.pumpMessages()` — the callback fires, THEN
   * `_turnInFlight = false` runs), so emitting `run_state_settled`
   * synchronously from inside those callbacks would race a stale `true`
   * value for `isRunning()`/`turnInFlight`. Deferring to a microtask lets
   * that flip happen first (it runs synchronously, before the pump loop's
   * `for await` can yield control back to the event loop), so listeners
   * re-checking `isRunning()` on this event always see the settled value.
   */
  private emitRunStateSettledWhenIdle(threadId: string): void {
    queueMicrotask(() => {
      debugLog('[ClaudeThreads] run state settled', threadId, 'isRunning:', this.isRunning(threadId));
      this.emit(threadId, { type: 'run_state_settled' });
      void this.processGoalContextChange(threadId);
    });
  }

  /** Merge a task-tracker event from the session into the thread's task list. */
  private applyTaskEvent(thread: Thread, event: TaskTrackerEvent): void {
    if (event.kind === 'replace') {
      thread.tasks = event.tasks.map((t, i) => ({
        id: String(i + 1),
        content: t.content,
        status: t.status,
      }));
    } else if (event.kind === 'create') {
      const tasks = (thread.tasks ??= []);
      const existing = tasks.find(t => t.id === event.id);
      if (existing) existing.content = event.content;
      else tasks.push({ id: event.id, content: event.content, status: 'pending' });
    } else {
      const tasks = (thread.tasks ??= []);
      const existing = tasks.find(t => t.id === event.id);
      if (event.status === 'deleted') {
        if (existing) thread.tasks = tasks.filter(t => t.id !== event.id);
        return;
      }
      const status =
        event.status === 'pending' || event.status === 'in_progress' || event.status === 'completed'
          ? (event.status as TaskItemStatus)
          : undefined;
      if (existing) {
        if (status) existing.status = status;
        if (event.content) existing.content = event.content;
      } else if (event.content) {
        tasks.push({ id: event.id, content: event.content, status: status ?? 'pending' });
      }
    }
    this.touch(thread);
  }

  /** Skills registered by peer plugins, materialized under the plugin directory (or the OS temp dir when unresolvable). */
  readonly peerSkills = new PeerSkillRegistry();

  private peerSkillPlugins(): Array<{ type: 'local'; path: string }> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path = require('path') as typeof import('path');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const os = require('os') as typeof import('os');
      const root = this.pluginResourceDir ? path.join(this.pluginResourceDir, '.peer-skills') : path.join(os.tmpdir(), `claude-threads-peer-skills-${
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require('crypto') as typeof import('crypto')).createHash('sha256').update(`${this.vaultRoot ?? ''}|${os.userInfo().username}`).digest('hex').slice(0, 12)}`);
      return this.peerSkills.materialize(root);
    } catch (error) {
      console.warn('[ClaudeThreads] Peer skills unavailable:', error);
      return [];
    }
  }

  /** Skill plugins as host paths. */
  buildHostSkillPlugins(): Array<{ type: 'local'; path: string }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require('path') as typeof import('path');
    return buildSkillPlugins({
      localSkillsRoot: this.localSkillsRoot(),
      skillSources: this.settings.skillSources ?? [],
      pluginSkillsRoot: pluginSkillsRootFrom(this.pluginResourceDir ?? ''),
      peerSkillPlugins: this.peerSkillPlugins(),
    });
  }

  /** Build the sessionOptions object from plugin settings (and thread-level overrides). */
  private buildSessionOptions(
    thread: Thread,
    agentProfiles: AgentProfileMap,
  ): NonNullable<HarnessSessionOptions['claude']>['sessionOptions'] {
    const s = this.settings;
    const opts: {
      thinking?: Options['thinking'];
      effort?: Options['effort'];
      agentProgressSummaries?: boolean;
      betas?: SdkBeta[];
      persistSession?: boolean;
      plugins?: import('@anthropic-ai/claude-agent-sdk').SdkPluginConfig[];
      agents?: Record<string, import('@anthropic-ai/claude-agent-sdk').AgentDefinition>;
    } = {};

    // Thinking mode
    if (s.thinkingMode && s.thinkingMode !== 'disabled') {
      if (s.thinkingMode === 'adaptive') {
        opts.thinking = { type: 'adaptive' };
      } else {
        opts.thinking = { type: 'enabled', budgetTokens: s.thinkingBudgetTokens ?? 8000 };
      }
    }

    // Effort level
    if (s.effort && s.effort !== 'default') {
      opts.effort = s.effort as Options['effort'];
    }

    // Agent progress summaries
    opts.agentProgressSummaries = s.agentProgressSummaries ?? true;

    // 1M context beta
    if (s.enable1MContext) {
      opts.betas = ['context-1m-2025-08-07'];
    }

    // Ephemeral session (thread-level flag)
    if (thread.ephemeral || thread.private) {
      opts.persistSession = false;
    }

    // Skill plugins. Nothing is ever copied into ~/.claude/skills/ to make a
    // skill loadable — the SDK takes paths directly.
    //
    // Configured sources register one local plugin per skill directory, which
    // the SDK names `<skill>:<skill>`. The vault skills root registers once, as
    // a plugin root holding a generated `.claude-plugin/plugin.json` plus its
    // `skills/` subdir, which the SDK names `vault:<skill>`. (An earlier
    // comment here claimed plugins:{type:'local'} requires an individual skill
    // directory rather than a plugin root. That is wrong: verified against the
    // real `claude` CLI, the root form registers fine and yields better names.)
    {
      const plugins = this.buildHostSkillPlugins();
      if (plugins.length > 0) opts.plugins = plugins;
    }

    // Claude retains its native agent profile support. The same already-loaded
    // map is rendered into Codex instructions by its harness adapter.
    if (Object.keys(agentProfiles).length > 0) opts.agents = agentProfiles;

    return opts;
  }

  /**
   * Returns a context usage snapshot for the active session on the given thread.
   * Returns null when no session is running or the SDK call fails.
   */
  async getContextUsage(threadId: string): Promise<HarnessContextUsage | null> {
    const session = this.sessions.get(threadId);
    if (!session) return null;
    return session.getContextUsage();
  }

  /** Returns the latest cross-provider usage/quota snapshot, refreshing account activity on demand. */
  async getUsageSnapshot(threadId: string): Promise<import('./Usage').UsageSnapshot | null> {
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    const session = this.sessions.get(threadId);
    if (!session) return thread.usageSnapshot ?? null;
    const usage = await session.getUsageSnapshot(true);
    if (usage) thread.usageSnapshot = usage;
    return usage ?? thread.usageSnapshot ?? null;
  }

  async interrupt(threadId: string): Promise<void> {
    // ADR-0002 §2: a single ThreadSession per thread — no more lingering-
    // session fallback needed, since the same session that's mid-turn is
    // the same session that would otherwise have "lingered."
    const session = this.sessions.get(threadId);
    if (session) {
      // AskUserQuestion blocks inside canUseTool until its answer promise
      // resolves. Release that promise before interrupting the query so the
      // question card and resolver cannot survive into later turns.
      this.questionInterruptEpoch.set(threadId, (this.questionInterruptEpoch.get(threadId) ?? 0) + 1);
      this.pendingQuestionResolvers.get(threadId)?.({});
      await session.interrupt();
    }
  }

  subscribe(listener: ThreadStateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyActiveThreadChanged(threadId: string): void {
    this.emit(threadId, { type: 'active_thread_changed' });
  }

  notifyActiveThreadCleared(): void {
    this.emit('', { type: 'active_thread_cleared' });
  }

  notifySummaryUpdated(threadId: string): void {
    this.emit(threadId, { type: 'summary_updated' });
  }

  /**
   * Notify listeners that a thread's pending ScheduleWakeup set changed
   * (registered, fired, or cancelled). The wake-up timers themselves live in
   * the plugin (alongside the background-task poll timers), so this is a thin
   * pass-through that lets the dashboard and chat view re-read wake-up state.
   */
  notifyWakeupChanged(threadId: string): void {
    this.emit(threadId, { type: 'wakeup_changed' });
  }

  notifyReviewedChanged(threadId: string): void {
    this.emit(threadId, { type: 'reviewed_changed' });
  }

  /** Notify listeners that a thread's orchestrator tracking notes changed. */
  notifyManagerNotesChanged(threadId: string): void {
    this.emit(threadId, { type: 'manager_notes_changed' });
  }

  /** Notify listeners that a thread's proposed reply was set or cleared. */
  notifyProposedReplyChanged(threadId: string): void {
    this.emit(threadId, { type: 'proposed_reply_changed' });
  }

  /** Notify listeners that a thread's orchestrator decisions changed. */
  notifyPendingDecisionsChanged(threadId: string): void {
    this.emit(threadId, { type: 'pending_decisions_changed' });
  }

  /** Posts an orchestrator decision on `subjectThreadId`; `callerThreadId` becomes the answer's recipient. */
  postDecision(subjectThreadId: string, callerThreadId: string, input: PostDecisionInput): PendingDecision {
    const thread = this.threads.get(subjectThreadId);
    if (!thread) throw new Error(`Thread not found: ${subjectThreadId}`);
    const decision = postDecisionOn(thread, callerThreadId, input);
    this.notifyPendingDecisionsChanged(subjectThreadId);
    return decision;
  }

  /** Clears a decision; throws when it belongs to another orchestrator. False when it was not pending. */
  clearDecision(subjectThreadId: string, callerThreadId: string, decisionId: string): boolean {
    const thread = this.threads.get(subjectThreadId);
    if (!thread) throw new Error(`Thread not found: ${subjectThreadId}`);
    const cleared = clearDecisionOn(thread, callerThreadId, decisionId);
    if (cleared) this.notifyPendingDecisionsChanged(subjectThreadId);
    return cleared;
  }

  /** Unconditionally dismisses all pending decisions on `threadId` (e.g. when Rick manually messages it). */
  dismissDecisions(threadId: string): boolean {
    const thread = this.threads.get(threadId);
    if (!thread) return false;
    const cleared = clearAllDecisions(thread);
    if (cleared) this.notifyPendingDecisionsChanged(threadId);
    return cleared;
  }

  /**
   * Rick answered a decision. Removes it, then delivers the answer to the
   * POSTING orchestrator thread as a user message. Never touches the subject
   * thread's session. Throws (leaving the decision pending) when the posting
   * orchestrator no longer exists, so the answer is not silently lost.
   */
  async answerDecision(subjectThreadId: string, decisionId: string, answer: string): Promise<void> {
    const thread = this.threads.get(subjectThreadId);
    const decision = thread?.pendingDecisions?.find((d) => d.id === decisionId);
    if (!thread || !decision) return;
    if (!this.threads.has(decision.sourceThreadId)) {
      throw new Error('The orchestrator that posted this decision no longer exists.');
    }
    removeDecision(thread, decisionId);
    this.notifyPendingDecisionsChanged(subjectThreadId);
    await this.sendMessage(decision.sourceThreadId, formatDecisionAnswer(decision, answer, { id: thread.id, title: thread.title }));
  }

  /**
   * Progress-bearing event types that count as "the thread is actually doing
   * something." Any of these resets the thread's activity heartbeat (see
   * `lastActivityAt`). `streaming_start` covers send-start, since it is emitted
   * as each turn begins. Waits (permission/plan/question) deliberately do NOT
   * appear here: parking at a prompt keeps `isRunning` true but is exactly the
   * "no progress" condition `isRunStale` exists to detect.
   */
  private static readonly ACTIVITY_EVENTS: ReadonlySet<ThreadEvent['type']> = new Set([
    'streaming_start',
    'token',
    'tool_use',
    'message',
    'task_started',
    'task_progress',
    'compact',
  ]);

  private emit(threadId: string, event: ThreadEvent): void {
    if (threadId && ThreadManager.ACTIVITY_EVENTS.has(event.type)) {
      this.lastActivityAt.set(threadId, Date.now());
    }
    for (const listener of this.listeners) {
      listener(threadId, event);
    }
  }

  /**
   * Milliseconds since this thread last emitted a progress-bearing event.
   * Returns `Infinity` when no activity has ever been recorded (a thread that
   * has never run is trivially "stale," but `isRunStale` gates on `isRunning`
   * first so that never matters in practice).
   */
  msSinceActivity(id: string): number {
    const last = this.lastActivityAt.get(id);
    return last === undefined ? Infinity : Date.now() - last;
  }

  /**
   * True when a thread is `isRunning` but has made no progress for `staleMs`
   * (default `STALE_MS`). Views use this to pause its spinner animations so a
   * thread wedged at an unanswered prompt stops compositing at 60fps forever.
   * Does NOT touch run-state: the pending answer still needs the live session,
   * and the next progress event clears staleness automatically.
   */
  isRunStale(id: string, staleMs: number = STALE_MS): boolean {
    return this.isRunning(id) && this.msSinceActivity(id) > staleMs;
  }

  /**
   * True while a thread is parked at an ExitPlanMode plan-approval prompt.
   * Plan state lives in `pendingPlanResolvers` / `thread.pendingPlan`, separate
   * from `hasPendingPermission`/`hasPendingQuestion`, so classifiers must OR
   * this in to treat a plan-parked thread as 'awaiting' rather than 'running'.
   */
  hasPendingPlan(id: string): boolean {
    return this.pendingPlanResolvers.has(id) || this.threads.get(id)?.pendingPlan !== undefined;
  }

  /**
   * Gracefully shuts down all live sessions by sending an interrupt signal
   * to each one, waiting briefly for in-flight turns to settle, then closing
   * every `ThreadSession` (idle or not) and clearing the map.
   *
   * ADR-0002 §4: under the long-lived-session model, a `sessions` entry no
   * longer self-removes when a turn finishes (unlike the old per-turn
   * `ClaudeSession`, whose `onDone`/`onInterrupted` deleted it) — the
   * `ThreadSession` stays warm, idle, for the thread's whole lifetime. So
   * "poll until the map drains" no longer signals anything: an idle session
   * would sit in the map forever and the old poll loop would spin until
   * `timeoutMs` on every shutdown. Instead, poll only until no session has a
   * turn in flight (or the deadline passes), then force `close()` on
   * everything unconditionally — a graceful shutdown always tears every
   * subprocess down; `timedOut` just reports whether interrupted turns had
   * time to settle cleanly first. This also means "how many active threads
   * exist" (not "how many have a turn in flight right now") sets the real
   * blast radius on an ungraceful reload — see ADR-0002 §4's note to
   * re-verify this budget once real concurrency is observed.
   *
   * @param timeoutMs  Maximum milliseconds to wait for in-flight turns to
   *                   settle before force-closing. Defaults to 10 000 (10s).
   */
  async gracefulShutdown(timeoutMs = 10_000): Promise<{ timedOut: boolean }> {
    for (const threadId of this.goalContextStates.keys()) this.cancelPendingGoalContext(threadId);
    if (this.sessions.size === 0) return { timedOut: false };

    // A remote turn survives this process, so it is neither interrupted nor waited on.
    const busyIds = [...this.sessions.entries()]
      .filter(([id, s]) => s.turnInFlight && !this.threads.get(id)?.remote)
      .map(([id]) => id);

    // Fire interrupt signals in parallel — errors are non-fatal.
    // We deliberately do NOT await these: interrupt() may not resolve until the
    // session's internal turn completes, which could take longer than our timeout.
    for (const id of busyIds) {
      this.interrupt(id).catch(() => {});
    }

    // Poll until every session has settled (no turn in flight) or we hit the deadline.
    const deadline = Date.now() + timeoutMs;
    const anyBusy = () => [...this.sessions.entries()].some(([id, s]) => s.turnInFlight && !this.threads.get(id)?.remote);
    while (anyBusy() && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }

    const timedOut = anyBusy();

    // Force-close every session regardless of whether it settled in time —
    // idle sessions never would have drained from the map on their own.
    // A remote session is only detached: its turn belongs to the daemon and
    // must outlive this process.
    for (const session of this.sessions.values()) {
      this.releaseSession(session);
    }
    this.sessions.clear();
    this.sessionLastActiveAt.clear();

    return { timedOut };
  }

  /** Record activity for a live session so the idle reaper and LRU cap track recency. */
  private touchSessionActivity(threadId: string, now = this.now()): void {
    if (this.sessions.has(threadId)) {
      this.sessionLastActiveAt.set(threadId, now);
    }
  }

  /** Register a live session, stamp its activity time, and enforce the local live-session LRU cap. */
  private registerSession(threadId: string, session: HarnessSession, isRemote: boolean): void {
    this.sessions.set(threadId, session);
    this.sessionLastActiveAt.set(threadId, this.now());
    if (!isRemote) {
      this.enforceLiveSessionCap(threadId);
    }
  }

  /** Remove a session from the live map and clear its activity timestamp. */
  private deleteSession(threadId: string, expectedSession?: HarnessSession): void {
    if (expectedSession && this.sessions.get(threadId) !== expectedSession) return;
    this.sessions.delete(threadId);
    this.sessionLastActiveAt.delete(threadId);
  }

  /**
   * Start the periodic idle-session sweep timer (default 60 s).
   *
   * A periodic sweep is required here because none of the underlying harness
   * SDKs/CLIs (Claude, Codex, Antigravity, OpenCode) provide a native idle
   * timeout that tears down warm subprocesses and their child MCP trees.
   */
  startIdleReaper(intervalMs = 60_000): void {
    if (this.idleReaperTimer) return;
    this.idleReaperTimer = setInterval(() => {
      this.reapIdleSessions();
    }, intervalMs);
    (this.idleReaperTimer as { unref?: () => void }).unref?.();
  }

  /** Stop the periodic idle-session sweep timer. Safe to call repeatedly. */
  stopIdleReaper(): void {
    if (!this.idleReaperTimer) return;
    clearInterval(this.idleReaperTimer);
    this.idleReaperTimer = null;
  }

  private isSessionEligibleForIdleReap(threadId: string, session: HarnessSession): boolean {
    const thread = this.threads.get(threadId);
    if (thread?.remote) return false;
    if (typeof session.canIdleReap !== 'function' || !session.canIdleReap()) return false;
    if (session.turnInFlight) return false;
    if (session.hasPendingPermission) return false;
    if (this.pendingPermissions.has(threadId)) return false;
    if (this.permissionResolvers.has(threadId)) return false;
    if (this.pendingQuestionResolvers.has(threadId)) return false;
    if (this.pendingPlanResolvers.has(threadId)) return false;
    if (this.remotePermissionResolvers.has(threadId)) return false;
    if (this.remoteQuestionResolvers.has(threadId)) return false;
    if (this.hasActiveBackgroundTasks(threadId)) return false;
    return true;
  }

  private reapSession(threadId: string, session: HarnessSession, reason: 'idle' | 'lru'): void {
    const thread = this.threads.get(threadId);
    const harness = thread?.agentHarness ?? 'claude';
    try {
      session.close();
    } catch (err) {
      console.warn(`[ClaudeThreads] Error closing reaped session for thread ${threadId}:`, err);
    }
    // Preserve thread.sessionId so the next turn cold-resumes seamlessly.
    this.deleteSession(threadId, session);
    console.log(`[ClaudeThreads] Reaped ${reason} session for thread ${threadId} (${harness})`);
  }

  /**
   * Reap eligible idle local sessions past `idleReapMinutes` (Pass 1) and
   * enforce the `maxLiveSessions` LRU cap across remaining local sessions
   * (Pass 2). Remote sessions and active/protected sessions are never touched.
   */
  reapIdleSessions(now = this.now()): number {
    let reaped = 0;
    const idleMinutes = this.settings.idleReapMinutes ?? 15;
    if (idleMinutes > 0) {
      const idleMs = idleMinutes * 60_000;
      for (const [threadId, session] of [...this.sessions.entries()]) {
        if (!this.isSessionEligibleForIdleReap(threadId, session)) continue;
        const thread = this.threads.get(threadId);
        const lastActiveAt = this.sessionLastActiveAt.get(threadId) ?? thread?.updatedAt ?? 0;
        if (now - lastActiveAt >= idleMs) {
          this.reapSession(threadId, session, 'idle');
          reaped++;
        }
      }
    }
    reaped += this.enforceLiveSessionCap();
    return reaped;
  }

  /**
   * Evict oldest eligible idle local sessions when the total count of live
   * local sessions exceeds `maxLiveSessions`. Never evicts protected/active
   * sessions or `excludeThreadId`.
   */
  private enforceLiveSessionCap(excludeThreadId?: string): number {
    const maxLive = this.settings.maxLiveSessions ?? 4;
    if (maxLive <= 0) return 0;

    let liveLocalCount = 0;
    const eligible: Array<{ threadId: string; session: HarnessSession; lastActiveAt: number }> = [];
    for (const [threadId, session] of this.sessions.entries()) {
      const thread = this.threads.get(threadId);
      if (thread?.remote) continue;
      liveLocalCount++;
      if (threadId === excludeThreadId) continue;
      if (!this.isSessionEligibleForIdleReap(threadId, session)) continue;
      const lastActiveAt = this.sessionLastActiveAt.get(threadId) ?? thread?.updatedAt ?? 0;
      eligible.push({ threadId, session, lastActiveAt });
    }

    if (liveLocalCount <= maxLive) return 0;
    eligible.sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    let reaped = 0;
    let excess = liveLocalCount - maxLive;
    for (const entry of eligible) {
      if (excess <= 0) break;
      this.reapSession(entry.threadId, entry.session, 'lru');
      reaped++;
      excess--;
    }
    return reaped;
  }

  /**
   * Let go of a session because the HOST is going away (reload, quit). Local
   * sessions are closed (the child process dies with us anyway); a session that
   * can `detach()` — a remote one — stops listening and leaves its turn running.
   */
  private releaseSession(session: HarnessSession): void {
    if (typeof session.detach === 'function') session.detach();
    else session.close();
  }

  destroy(): void {
    this.stopIdleReaper();
    for (const threadId of this.goalContextStates.keys()) this.cancelPendingGoalContext(threadId);
    for (const session of this.sessions.values()) {
      this.releaseSession(session);
    }
    this.sessions.clear();
    this.sessionLastActiveAt.clear();
    this.releasingPlanFeedback.clear();
  }
}

const HARNESS_HANDOFF_SUMMARY_LIMIT = 2400;

export function resolveHarnessPrompt(
  harness: AgentHarness,
  userText: string,
  settings: Pick<PluginSettings, 'escalationEnabled' | 'escalationKeyword' | 'escalationModel'>,
): { promptText: string; model: string | undefined } {
  if (!settings.escalationEnabled) return { promptText: userText, model: undefined };
  const keyword = (settings.escalationKeyword ?? '/escalate').trim();
  if (!keyword) return { promptText: userText, model: undefined };
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i');
  if (!match.test(userText)) return { promptText: userText, model: undefined };
  if (harness !== 'claude') {
    const name = agentHarnessLabel(harness);
    throw new Error(`${keyword} is a Claude-only model escalation command and cannot be used in a ${name} thread. Choose a ${name} model from the thread menu instead.`);
  }
  const strip = new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'gi');
  return {
    promptText: userText.replace(strip, ' ').replace(/\s{2,}/g, ' ').trim(),
    model: settings.escalationModel || 'opus',
  };
}

function createHarnessHandoff(
  thread: Thread,
  sourceHarness: AgentHarness,
  targetHarness: AgentHarness,
): NonNullable<Thread['pendingHarnessHandoff']> {
  const messageSummary = [...thread.messages].reverse().find(message => message.summary?.trim())?.summary;
  const fallback = `Continue the thread titled "${thread.title}"${thread.goal ? ` toward this goal: ${thread.goal}` : ''}.`;
  return {
    sourceHarness, targetHarness, threadId: thread.id,
    summary: (thread.summary?.trim() || messageSummary?.trim() || fallback).slice(0, HARNESS_HANDOFF_SUMMARY_LIMIT),
    noteFile: thread.noteFile, rawLogPath: thread.rawLogPath, createdAt: Date.now(),
  };
}

/** Builds the one-time provider-neutral bridge; it deliberately contains no transcript replay. */
export function buildHarnessHandoffPrompt(
  thread: Thread,
  sourceHarness: AgentHarness,
  targetHarness: AgentHarness,
): string {
  const handoff = thread.pendingHarnessHandoff ?? createHarnessHandoff(thread, sourceHarness, targetHarness);
  const references = [
    `Use threads_get_messages with thread ID ${thread.id} when exact visible history is needed.`,
    ...(handoff.rawLogPath ? [`Use threads_get_log for raw events; the persisted log path is ${handoff.rawLogPath}.`] : []),
    ...(handoff.noteFile ? [`The archived thread note is ${handoff.noteFile}.`] : []),
  ];
  return [
    `## Harness handoff (${sourceHarness} → ${targetHarness})`,
    'This is the same Agent Threads conversation, but a fresh provider-native session.',
    `Summary: ${handoff.summary.slice(0, HARNESS_HANDOFF_SUMMARY_LIMIT)}`,
    ...references,
    'Continue from the user message below. Do not claim native-session continuity.',
  ].join('\n');
}

/**
 * Builds a text preamble that summarises prior conversation turns when session
 * continuity is lost (e.g. after a working-directory change). Capped at the
 * most recent 20 messages to avoid bloating the context window.
 */
function buildHistoryPreamble(priorMessages: ChatMessage[], newCwd: string): string {
  const MAX_MESSAGES = 20;
  const messages = priorMessages.length > MAX_MESSAGES
    ? priorMessages.slice(-MAX_MESSAGES)
    : priorMessages;

  const omitted = priorMessages.length - messages.length;
  const lines: string[] = [
    `[Note: the native session could not be resumed. The current working directory is ${newCwd}. The prior conversation is summarised below to restore context.]`,
    '',
  ];

  if (omitted > 0) {
    lines.push(`[... ${omitted} earlier message${omitted > 1 ? 's' : ''} omitted ...]`, '');
  }

  for (const msg of messages) {
    if (msg.role === 'compact') {
      lines.push('[— context compacted here —]', '');
      continue;
    }
    // 'notice' rows are display-only UI (background-task completions) and must
    // never enter the model's context — skip them in the resume preamble.
    if (msg.role === 'notice') continue;

    const label = msg.role === 'user' ? 'User' : 'Assistant';
    const toolSuffix =
      msg.toolCalls && msg.toolCalls.length > 0
        ? ` [used: ${msg.toolCalls.map(t => t.summary).join(', ')}]`
        : '';

    lines.push(`${label}: ${msg.content}${toolSuffix}`, '');
  }

  lines.push('[End of prior context. Continue from here.]', '');

  return lines.join('\n');
}

/**
 * Builds the base system-prompt context injected into every session.
 * Tells the agent where it is running, path semantics for Obsidian vs
 * filesystem tools, and key behavioral notes about session-affecting tools.
 */
export function buildEnvironmentSystemPrompt(
  vaultRoot: string,
  cwd: string,
  vaultFolder: string,
  saveThreadsToVault: boolean,
  hostName: 'Geode' | 'Obsidian' = 'Obsidian',
): string {
  const lines = [
    `You are running inside the ${hostName} Agent Threads plugin.`,
    '',
    `Vault root (filesystem path): ${vaultRoot}`,
    `Working directory: ${cwd}`,
    '',
    'Path semantics:',
    '- vault_* tools use vault-relative paths (e.g. "Daily/2026-05-18.md")',
    '- Filesystem tools (Read, Write, Bash) use absolute paths',
  ];

  if (saveThreadsToVault) {
    lines.push(
      '',
      `Conversation history: completed threads are auto-saved as Markdown notes to "${vaultFolder}/YYYY-MM-DD-<title-slug>.md" in the vault. Use vault_search or Read to look up prior conversations.`,
    );
  }

  lines.push(
    '',
    'Tool notes:',
    '- set_working_directory takes effect on the next turn and resets session continuity. Set it before starting a task, not mid-conversation.',
    '- EnterWorktree / ExitWorktree are automatically routed to the plugin\'s MCP versions (enter_worktree / exit_worktree), which read the effective cwd set by set_working_directory.',
    '- ScheduleWakeup injects the given prompt as a new message into this thread after the delay.',
    '- host_list_commands returns all registered host commands (id + name); pass a query to filter. Call this before host_execute_command to look up the correct command ID.',
    '- host_execute_command triggers any host command by ID — useful for vault-bridge sync, git push, toggling editor modes, etc.',
    '- host_open_url opens a URL directly in the host Web Viewer panel (reuses an existing tab by default). Use this to open local dev servers, HTML files, or any web page without the user having to type the URL.',
  );

  return lines.join('\n');
}
