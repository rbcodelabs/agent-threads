/**
 * Plain data types and the options object of the thread-coordination tools (`threads_*`). No `obsidian` import, no
 * ThreadManager: both Geode (`ObsidianTools.ts`) and the daemon (`daemon/coordination/`) bind `createThreadTools` to
 * this shape, so the daemon bundle never reaches ObsidianTools.ts.
 */
import type { PendingDecision } from '../types';

export type UiStatus = 'working' | 'new' | 'reviewed' | 'failed' | 'ready';

export interface ThreadSnapshot {
  id: string;
  title: string;
  /**
   * Internal lifecycle status (waiting | active | error | archived).
   * @deprecated Prefer `uiStatus` for display logic — it matches the Agents List UI labels.
   * Use `isRunning` to check whether Claude is actively processing.
   */
  status: string;
  /**
   * The Agents List UI bucket this thread belongs to.
   * One of: 'working' | 'new' | 'reviewed' | 'failed' | 'ready'
   */
  uiStatus: UiStatus;
  /** True while Claude is actively processing a request on this thread */
  isRunning: boolean;
  /** Error message if the thread is in the Failed state, undefined otherwise */
  lastError?: string;
  /** True if the user has opened and reviewed this thread's completed output */
  reviewed?: boolean;
  projectId?: string;
  cwd?: string;
  /** Git root of the origin repo a worktree cwd was cut from, if `cwd` is a worktree. See Thread.originRepoPath. */
  originRepoPath?: string;
  /** Display-only project name for legacy orphaned threads with no other way to resolve one. See Thread.projectNameOverride. */
  projectNameOverride?: string;
  /** URL of the most recent GitHub PR opened during this thread, if any (e.g. https://github.com/owner/repo/pull/42) */
  prUrl?: string;
  /** ID of the scheduled item (cron) whose fire() created this thread, if any. */
  scheduledItemId?: string;
  /** Name of the scheduled item at the time this thread was created, if any. */
  scheduledItemName?: string;
  updatedAt: number;
  /** Number of non-compact messages */
  messageCount: number;
  /** Vault-relative path to the thread's raw JSONL conversation log, if raw logging is enabled. Read it with obsidian_get_thread_log. */
  rawLogPath?: string;
  /**
   * Orchestrator tracking notes for this thread (inferred goal, status, last-reviewed
   * cursor), written via obsidian_set_thread_notes. Never injected into any session's
   * context — visible here purely so the orchestrator can read back its own prior notes.
   */
  managerNotes?: string;
  managerNotesSourceThreadId?: string;
  managerNotesUpdatedAt?: number;
  /** An AI-proposed reply awaiting human approval, set via obsidian_set_thread_proposed_reply. */
  proposedReply?: { text: string; generatedAt: number; sourceThreadId?: string };
  /** Decisions an orchestrator has asked Rick to make about this thread, posted via threads_post_decision. */
  pendingDecisions?: PendingDecision[];
}

export interface ThreadMessageSnapshot {
  id: string;
  /** 'user' | 'assistant' */
  role: string;
  content: string;
  timestamp: number;
}

export interface ThreadDetail extends ThreadSnapshot {
  /** Persistent goal set on this thread via /goal, if any. */
  goal?: string;
  messages: ThreadMessageSnapshot[];
}

export interface ProjectSnapshot {
  id: string;
  name: string;
  description?: string;
  vaultFolder?: string;
  overviewPath?: string;
  cwdOverride?: string;
  effectiveCwd: string;
  orchestratorThreadId?: string;
}

export interface ProjectUpdatePatch {
  name?: string;
  description?: string;
  cwdOverride?: string;
  overviewPath?: string;
}

/** Mirrors `OrchestratorSnapshot` in PublicApi.ts (structurally identical; declared here to keep this file dependency-free). */
export interface ThreadToolsOrchestratorSnapshot {
  readonly id: string; readonly kind: 'portfolio' | 'project'; readonly threadId: string; readonly title: string; readonly projectId?: string;
  readonly enabled: boolean;
}

/** The members of `ObsidianMcpServerOptions` the `threads_*` tools read. */
export interface ThreadToolsOptions {
  /** Creates a persistent thread and queues its initial prompt. */
  createThread?: (params: {
    prompt: string;
    title?: string;
    cwd?: string;
    projectId?: string | null;
    runOn?: string;
    elevatedProjectId?: string;
  }) => Promise<{ threadId: string; title: string }>;
  /** ID of the current thread. Used by obsidian_get_current_thread. */
  threadId?: string;
  /** Returns the ID of the thread running the bundled orchestrator skill, if one has been created. */
  getOrchestratorThreadId?: () => string | undefined;
  /** Returns whether a thread is any referenced portfolio or Project orchestrator. */
  isOrchestratorThread?: (threadId: string) => boolean;
  /** Returns full detail (metadata + messages) for a thread by ID. */
  getThreadDetail?: (id: string) => ThreadDetail | undefined;
  /** Opens and focuses a thread by ID through the host UI. */
  openThread?: (id: string) => Promise<void>;
  /** True only when the calling thread is the Portfolio orchestrator. Gates the orchestrator-management tools. */
  authorizeOrchestratorManagement?: () => boolean;
  /** Snapshots of the Portfolio orchestrator and every Project's orchestrator. */
  listOrchestrators?: () => ThreadToolsOrchestratorSnapshot[];
  /** Enables (ensure, creating the thread if needed) or disables a Project's orchestrator. Null for an unknown Project. */
  setProjectOrchestratorEnabled?: (projectId: string, enabled: boolean) => Promise<ThreadToolsOrchestratorSnapshot | null>;
  /** Returns metadata snapshots for all threads. */
  getAllThreads?: () => ThreadSnapshot[];
  /** Central coordination boundary. False must be reported without target disclosure. */
  authorizeThread?: (threadId: string, elevatedProjectId: string | undefined, operation: 'read' | 'write' | 'notes') => boolean;
  /**
   * Optional: why a read/write access to this thread is denied (undefined when allowed or
   * unknown). Lets Portfolio orchestrator denials name `elevatedProjectId` without changing
   * `authorizeThread`'s boolean or disclosing target Project details.
   */
  explainAccessDenial?: (threadId: string, elevatedProjectId: string | undefined) => string | undefined;
  /**
   * Optional: why a Project-scoped coordination call is denied (undefined when allowed or
   * unknown).
   */
  explainProjectDenial?: (projectId: string | undefined, elevatedProjectId: string | undefined) => string | undefined;
  /**
   * Optional: why a Manager notes write to this thread is denied (undefined when allowed or
   * unknown). Lets denials be self-explanatory without changing `authorizeThread`'s boolean.
   */
  explainNotesDenial?: (threadId: string, elevatedProjectId: string | undefined) => string | undefined;
  /**
   * Authorizes the requested destination Project for reassignment. `targetThreadId` lets
   * the implementation detect self-assignment, which an unassigned thread is allowed to do
   * even though it may not move any other thread into a Project. Omitted for call sites
   * (like updating a Project's own settings) where the self-assignment carve-out must
   * never apply.
   */
  authorizeProjectDestination?: (
    projectId: string | undefined,
    elevatedProjectId: string | undefined,
    targetThreadId?: string,
  ) => boolean;
  /**
   * Reads parsed entries from a thread's raw JSONL conversation log, filtered
   * by `type` and tailed to the most recent `limit` entries. Resolves null if
   * no log exists for the thread (raw logging disabled or no events yet).
   */
  readThreadLog?: (
    id: string,
    opts: { limit?: number; type?: string },
  ) => Promise<{ path: string; total: number; returned: number; entries: unknown[] } | null>;
  /** Returns all projects. */
  getAllProjects?: () => ProjectSnapshot[];
  /** Creates a new project and persists it. Returns the created project snapshot. */
  createProject?: (name: string, vaultFolder: string, description?: string, cwdOverride?: string, overviewPath?: string) => ProjectSnapshot;
  /** Updates editable Project settings, persists them, and returns the durable snapshot. */
  updateProject?: (projectId: string, patch: ProjectUpdatePatch) => Promise<ProjectSnapshot>;
  /** Assigns or clears the project on a thread. Pass null to detach. */
  setThreadProject?: (threadId: string, projectId: string | null, alignCwd?: boolean) => void;
  /** Returns true if the given thread is currently processing a request. */
  isThreadRunning?: (id: string) => boolean;
  /** Sends a message to a thread, triggering Claude to process it. */
  sendMessageToThread?: (id: string, message: string) => Promise<void>;
  /**
   * Archives a thread: saves it to the vault (if vault persistence is enabled)
   * then removes it from memory. Scheduled current-thread requests are deferred
   * through requestDeferredArchive; other current threads are rejected.
   */
  archiveThread?: (id: string) => Promise<void>;
  /** Requests that the current scheduled thread be archived after its run settles. */
  requestDeferredArchive?: (id: string) => void;
  /** Sets (or clears, with an empty string) a thread's orchestrator tracking notes. */
  setThreadNotes?: (threadId: string, notes: string) => void;
  /** Reads the caller-authorized Tier 2 orchestrator campaign ledger note in the vault. */
  getOrchestratorLedger?: (params: { projectId?: string | null; elevatedProjectId?: string }) => Promise<{ path: string; exists: boolean; content: string }>;
  /** Writes (or clears with an empty string) the caller-owned Tier 2 orchestrator campaign ledger note in the vault. */
  setOrchestratorLedger?: (params: { content: string; projectId?: string | null; elevatedProjectId?: string }) => Promise<{ path: string; bytes: number }>;
  /** Sets an AI-proposed reply awaiting human approval on a thread. */
  setThreadProposedReply?: (threadId: string, text: string) => void;
  /** Clears a thread's pending proposed reply, if any. */
  clearThreadProposedReply?: (threadId: string) => void;
  /** Posts an orchestrator decision on a thread (author = the calling thread). Returns the decision id. */
  postThreadDecision?: (threadId: string, input: { question: string; header?: string; options: Array<{ label: string; description: string }>; multiSelect?: boolean; allowOther?: boolean; recommended?: string }) => string;
  /** Clears a decision the calling thread posted. Returns false when it was not pending. */
  clearThreadDecision?: (threadId: string, decisionId: string) => boolean;
}
