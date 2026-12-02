/**
 * Generic Agent Client Protocol session (`HarnessSession` over an `AcpClient` child process).
 *
 * Owns the plumbing every ACP agent shares: the handshake, `session/new` / `session/load` (replay swallowed, zero replayed
 * history treated as a failed resume), mode and model switching, relaunching the child when its launch arguments must
 * change, prompt turns with queued follow-ups, text/tool segmentation, permission and elicitation requests, usage, and
 * teardown. Everything that differs per agent lives in an `AcpAgentProfile`; behaviour that needs session state (for
 * example Antigravity's brain-transcript wakeups) plugs in through the protected no-op hooks below.
 *
 * Hook contract (all optional, default no-op):
 * - `createStartState`, `onInitialized`, `onSessionEstablished`, `wrapHostToolInvoke`: start-up.
 * - `onTurnStarting` (before turn state resets), `onTurnReset('start' | 'end' | 'complete')`: turn lifecycle.
 * - `beforeInbound` ('skip' drops the update), `afterMessageChunk`, `afterThoughtChunk`, `onToolAnnounced`,
 *   `onToolSettled`, `onPendingInteractionChanged`: inbound updates.
 * - `beforePromptFlush`, `onPromptResolved` (`holdOpen` keeps the turn alive), `beforeTurnComplete`: turn end.
 * - `abortBackgroundWork`, `hasBackgroundWork`, `onClosing`, `onClientClosedUnexpectedly`: teardown and idle checks.
 *
 * Desktop only at runtime (the child process is spawned lazily by `AcpClient`); importing this module is inert on mobile.
 */
import { formatCurrentTimeContext, shouldAddCurrentTimeContext } from './currentTimeContext';
import type { ImageAttachment, ToolCallRecord } from './types';
import { parseExtraEnv } from './types';
import { isEditDenied, isShellDenied } from './toolRestrictions';
import type { SessionCallbacks } from './ClaudeSession';
import type {
  HarnessContextUsage,
  HarnessPermissionMode,
  HarnessSession,
  HarnessSessionOptions,
} from './HarnessSession';
import { mergeUsageSnapshot, type UsageSnapshot, type UsageTokenTotals } from './Usage';
import { AcpClient, type AcpLauncher } from './AcpClient';
import { OPENCODE_HOST_TOOLS_SERVER, OpenCodeHostToolsBridge } from './OpenCodeHostTools';
import type { AcpAgentProfile } from './AcpAgentProfile';
import { ACP_EDIT_KINDS, type AcpToolCall } from './acpTools';
import { acpMcpServers } from './acpMcp';
import { acpContextUsage, acpTurnTokens } from './acpUsage';

/** Streaming chunks are covered by the finished message; logging each would bloat the raw log. */
const UNLOGGED_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'usage_update', 'user_message_chunk', 'available_commands_update']);
/** Updates that are part of the conversation history replayed by `session/load`. */
const HISTORY_UPDATES = new Set(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);

export type AcpInboundKind = 'message_chunk' | 'thought_chunk' | 'tool_call' | 'tool_call_update' | 'permission_request' | 'elicitation';
export type AcpTurnResetReason = 'start' | 'end' | 'complete';

export abstract class AcpSession implements HarnessSession {
  protected client: AcpClient | null = null;
  protected bridge: OpenCodeHostToolsBridge | null = null;
  protected mcpServers: Array<Record<string, unknown>> = [];
  protected resolvedEnv: Record<string, string | undefined> = {};
  protected options: HarnessSessionOptions | null = null;
  protected sessionId: string | undefined;
  protected closed = true;
  protected _turnInFlight = false;
  protected acpPromptInFlight = false;
  protected turnText = '';
  protected turnThought = '';
  protected lastEmittedThoughtSummary = '';
  /** Tool calls made since the last finished message; they ride with the text that precedes them, as Claude's do. */
  protected pendingTools: ToolCallRecord[] = [];
  protected queuedTurns: Array<{ text: string; images?: ImageAttachment[]; userMessageUuid?: string }> = [];
  protected activeUserMessageUuid: string | undefined;
  protected resumeFallbackPending = false;
  protected systemPromptPending = false;
  protected loading = false;
  /** True from `start()` (or mid-session relaunch) until the handshake completes. */
  protected starting = false;
  /** `buildLaunchArgs(...)` of the running child, NUL-joined; a different wanted key means the agent must relaunch. */
  protected spawnedLaunchKey = '';
  protected relaunchPending = false;
  protected restartingClient: Promise<void> | null = null;
  protected replayedHistory = 0;
  protected announcedTools = new Map<string, AcpToolCall>();
  protected settledTools = new Set<string>();
  protected toolStartedAt = new Map<string, number>();
  protected pendingPermissions = new Map<string, (outcome: Record<string, unknown>) => void>();
  protected pendingElicitations = new Map<string, (result: Record<string, unknown>) => void>();
  protected elicitationSeq = 0;
  protected currentMode: string | undefined;
  protected activeModel = '';
  protected latestContextUsage: HarnessContextUsage | null = null;
  protected latestUsage: UsageSnapshot | null = null;
  protected cumulativeTokens: UsageTokenTotals = {};
  protected turns = 0;
  protected hostToolNames = new Set<string>();

  /**
   * `launcher` replaces process spawning (tests); `startTimeoutMs` bounds the handshake and session setup, which on a
   * cold start of a real agent exceeds 20s.
   */
  constructor(
    protected readonly profile: AcpAgentProfile,
    protected binaryPath: string,
    protected launcher?: AcpLauncher,
    protected startTimeoutMs?: number,
  ) {}

  get turnInFlight(): boolean { return this._turnInFlight; }
  get cwd(): string | undefined { return this.options?.cwd; }
  get hasPendingPermission(): boolean { return this.pendingPermissions.size > 0; }
  get hasPendingElicitation(): boolean { return this.pendingElicitations.size > 0; }
  canIdleReap(): boolean {
    return !this._turnInFlight && !this.hasPendingPermission && !this.hasPendingElicitation && !this.restartingClient && !this.hasBackgroundWork();
  }

  // ── Hooks (no-ops; subclasses override what they need) ───────────────────

  /** Reset subclass state and create per-session helpers. Runs in `start()` once `resolvedEnv` is known. */
  protected createStartState(_options: HarnessSessionOptions): void {}
  /** Wrap a host-tool bridge call (tool invocation or its permission prompt) to track it. */
  protected wrapHostToolInvoke<T>(run: () => Promise<T>): Promise<T> { return run(); }
  /** `initialize` answered. */
  protected onInitialized(_init: any): void {}
  /** `this.sessionId` is set (new or loaded) and the setup result has not been applied yet. */
  protected onSessionEstablished(_sessionId: string, _phase: 'initial' | 'respawn'): void {}
  /** A turn is starting; `_turnInFlight`/`acpPromptInFlight` are already true and turn text is not yet reset. */
  protected onTurnStarting(_callbacks: SessionCallbacks, _sessionId: string): void {}
  /** Turn state was reset: at `start` (after the base reset), at `end` (`resetTurnState`), at `complete` (`completeTurn`). */
  protected onTurnReset(_reason: AcpTurnResetReason): void {}
  /** Runs before the base handles an inbound update; return 'skip' to drop it. */
  protected beforeInbound(_kind: AcpInboundKind, _context: { callbacks: SessionCallbacks; text?: string; tool?: AcpToolCall }): 'skip' | 'continue' { return 'continue'; }
  /** The message chunk was appended to the turn text and streamed (only while a turn is in flight). */
  protected afterMessageChunk(_text: string, _callbacks: SessionCallbacks): void {}
  /** A thought chunk was accumulated (only while a turn is in flight and no text has streamed). */
  protected afterThoughtChunk(_callbacks: SessionCallbacks): void {}
  /** A tool update with an id arrived, before it is announced. `isNew` is true for the first sighting. */
  protected onToolAnnounced(_callId: string, _isNew: boolean): void {}
  /** A tool update was applied. `settledNow` is true when this update completed or failed the tool. */
  protected onToolSettled(_tool: AcpToolCall, _settledNow: boolean): void {}
  /** A permission prompt or elicitation opened or closed. */
  protected onPendingInteractionChanged(): void {}
  /** Before the prompt's final text is flushed (prompt resolved normally). */
  protected beforePromptFlush(_callbacks: SessionCallbacks): void {}
  /** `session/prompt` resolved and its text was flushed; return `holdOpen` to keep the turn alive. */
  protected onPromptResolved(_result: any, _callbacks: SessionCallbacks): { holdOpen: boolean } { return { holdOpen: false }; }
  /** Before `completeTurn` flushes the final text. */
  protected beforeTurnComplete(_callbacks: SessionCallbacks): void {}
  /** Stop background work. `settleTools` is true on failure, interrupt and crash paths. */
  protected abortBackgroundWork(_callbacks: SessionCallbacks, _reason: string, _settleTools = false): void {}
  /** Whether background work (subagents, wakeups) keeps the session from being idle-reaped. */
  protected hasBackgroundWork(): boolean { return false; }
  /** `close()` is tearing down; runs after the turn state reset and before pending prompts are answered. */
  protected onClosing(): void {}
  /** The child exited unexpectedly mid-session; the session is already marked closed. */
  protected onClientClosedUnexpectedly(_error: Error): void {}
  /** A one-line "thinking" label from accumulated thought text; undefined emits nothing. */
  protected thoughtSummary(_thought: string): string | undefined { return undefined; }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async start(options: HarnessSessionOptions): Promise<void> {
    this.close();
    this.options = options;
    this.closed = false;
    this.resetTurnState();
    this.announcedTools.clear();
    this.settledTools.clear();
    this.toolStartedAt.clear();
    this.latestContextUsage = null;
    this.latestUsage = null;
    this.cumulativeTokens = {};
    this.turns = 0;
    this.activeModel = options.model ?? '';
    this.resumeFallbackPending = false;
    this.systemPromptPending = false;
    this.currentMode = undefined;
    this.sessionId = undefined;
    this.loading = false;
    this.starting = true;
    this.spawnedLaunchKey = '';
    this.relaunchPending = false;
    this.restartingClient = null;
    this.replayedHistory = 0;

    this.resolvedEnv = { ...process.env, ...parseExtraEnv(options.extraEnvRaw), ...(options.secretEnv ?? {}) };
    this.createStartState(options);

    const harnessOptions = this.profile.readHarnessOptions(options);
    const externalServers = harnessOptions.mcpServers ?? {};
    const mcpServers = acpMcpServers(externalServers);
    const hostTools = harnessOptions.dynamicTools ?? [];
    this.hostToolNames = new Set(hostTools.map((tool) => tool.name));
    if (hostTools.length > 0 || Object.keys(externalServers).length > 0) {
      if (this.profile.hostBridgeDispatcherTool) this.hostToolNames.add(this.profile.hostBridgeDispatcherTool);
      const trackedHostTools = hostTools.map((tool) => ({
        ...tool,
        invoke: (args: Record<string, unknown>) => this.wrapHostToolInvoke(() => tool.invoke(args)),
      }));
      const bridge = new OpenCodeHostToolsBridge(
        trackedHostTools,
        {
          permissionMode: () => this.options?.permissionMode ?? 'default',
          requestPermission: (toolName, detail) => this.wrapHostToolInvoke(
            async () => await (this.options?.callbacks.onPermissionRequest(toolName, detail) ?? Promise.resolve(false)),
          ),
        },
        {
          enableMcpDispatcher: true,
          externalMcpServers: externalServers,
          cwd: options.cwd,
          env: this.resolvedEnv,
        },
      );
      await bridge.start();
      this.bridge = bridge;
      mcpServers.push({
        type: 'http',
        name: this.profile.hostBridgeServerName ?? OPENCODE_HOST_TOOLS_SERVER,
        url: bridge.url,
        headers: Object.entries(bridge.headers).map(([name, value]) => ({ name, value })),
      });
    }
    this.mcpServers = mcpServers;
    this.systemPromptPending = Boolean(this.effectiveSystemPrompt());

    try {
      await this.connectClient(options.resume, 'initial');
    } catch (error) {
      this.starting = false;
      this.close();
      throw error;
    }
    this.starting = false;
  }

  /** Spawn an `AcpClient`, run `initialize`, and create or `session/load` the conversation. */
  protected async connectClient(resumeSessionId: string | undefined, phase: 'initial' | 'respawn'): Promise<void> {
    const options = this.options;
    if (!options) return;
    const mode = options.permissionMode ?? 'default';
    const profile = this.profile;
    const launchArgs = profile.buildLaunchArgs(mode, options.disallowedTools);
    const client = new AcpClient({
      binaryPath: this.binaryPath,
      args: launchArgs,
      cwd: options.cwd,
      env: this.resolvedEnv,
      launcher: this.launcher,
      startTimeoutMs: this.startTimeoutMs,
      installHint: profile.installHint,
      label: profile.label,
    });
    this.client = client;
    this.spawnedLaunchKey = launchArgs.join('\0');
    client.onNotification('session/update', (params) => this.handleSessionUpdate(params));
    client.onRequest('session/request_permission', (params) => this.handlePermissionRequest(params));
    client.onRequest('elicitation/create', (params) => this.handleElicitationCreate(params));
    client.onProtocolError((line, error) => console.warn(`[ClaudeThreads] Unparseable ${profile.label} line:`, line.slice(0, 200), error.message));
    client.onClose((error) => this.handleClientClosed(client, error));
    client.spawn();

    const init = await client.request('initialize', {
      protocolVersion: profile.protocolVersion ?? 1,
      clientCapabilities: profile.clientCapabilities,
    }, client.startTimeoutMs);
    options.callbacks.onRawEvent?.({ type: `${profile.rawEventPrefix}/initialize`, agentInfo: init?.agentInfo, protocolVersion: init?.protocolVersion });
    this.onInitialized(init);
    const canLoad = Boolean(init?.agentCapabilities?.loadSession ?? init?.agentCapabilities?.load_session);
    const expectHistory = phase === 'initial' ? Boolean(resumeSessionId) : (this.turns > 0 || Boolean(options.resume && !this.resumeFallbackPending));
    let setup: any;
    if (resumeSessionId && canLoad) {
      setup = await this.loadSession(client, resumeSessionId, options.cwd, this.mcpServers, phase, expectHistory);
      if (setup && phase === 'initial' && !this.resumeFallbackPending) {
        // Replayed history succeeded: the saved conversation already carries `<system-instructions>`.
        this.systemPromptPending = false;
      }
    }
    if (!setup) {
      if (phase === 'initial' && resumeSessionId) this.resumeFallbackPending = true;
      if (phase === 'respawn') this.systemPromptPending = Boolean(this.effectiveSystemPrompt());
      setup = await client.request('session/new', { cwd: options.cwd, mcpServers: this.mcpServers }, client.startTimeoutMs);
    }
    const sessionId = typeof setup?.sessionId === 'string' ? setup.sessionId : undefined;
    if (!sessionId) throw new Error(`${profile.label} did not return a session id.${profile.compatibilityHint ?? ''}`);
    this.sessionId = sessionId;
    this.onSessionEstablished(sessionId, phase);
    this.currentMode = setup?.modes?.currentModeId;
    if (phase === 'initial') {
      if (!this.activeModel) this.activeModel = String(setup?.models?.currentModelId ?? '');
      const models = profile.parseModels(setup);
      if (models.length > 0) options.callbacks.onCapabilitiesDiscovered?.(models as any, []);
    }
    await this.applyInitialSettings(setup);
  }

  /** `session/load`, swallowing replayed history. Returns undefined when the load fails. */
  protected async loadSession(
    client: AcpClient,
    resume: string,
    cwd: string,
    mcpServers: Array<Record<string, unknown>>,
    phase: 'initial' | 'respawn',
    expectHistory: boolean,
  ): Promise<any | undefined> {
    this.loading = true;
    this.replayedHistory = 0;
    this.sessionId = resume; // so replayed updates are recognised as ours and dropped
    try {
      const response = await client.request('session/load', { sessionId: resume, cwd, mcpServers }, client.startTimeoutMs);
      // A bad id "succeeds" as a fresh session. No replayed history when history was expected means the resume missed.
      if (this.replayedHistory === 0 && expectHistory) {
        if (phase === 'initial') {
          this.resumeFallbackPending = true;
          console.warn(`[ClaudeThreads] ${this.profile.label} replayed no history for the saved session; the transcript will be sent with the next prompt.`);
        } else {
          // A mid-session respawn whose session vanished on disk starts clean under the same id; re-arm system prompt.
          this.systemPromptPending = Boolean(this.effectiveSystemPrompt());
        }
      }
      return { ...response, sessionId: typeof response?.sessionId === 'string' ? response.sessionId : resume };
    } catch (error) {
      console.warn(`[ClaudeThreads] Could not resume ${this.profile.label} session; starting a new one:`, error);
      return undefined;
    } finally {
      this.loading = false;
      this.sessionId = undefined;
    }
  }

  /** Put a session in the thread's permission mode and model, when they differ from the agent's defaults. */
  protected async applyInitialSettings(setup: any): Promise<void> {
    const options = this.options;
    if (!options || !this.sessionId) return;
    const wantedMode = this.profile.sessionModeFor(options.permissionMode ?? 'default', options.disallowedTools);
    if (wantedMode !== this.currentMode) await this.setAgentMode(wantedMode);
    const available: string[] = (setup?.models?.availableModels ?? []).map((model: any) => String(model?.modelId));
    if (options.model && options.model !== setup?.models?.currentModelId) {
      if (available.length === 0 || available.includes(options.model)) await this.setAgentModel(options.model);
      else console.warn(`[ClaudeThreads] ${this.profile.label} does not offer model "${options.model}"; using ${setup?.models?.currentModelId}.`);
    }
  }

  protected async setAgentMode(modeId: string): Promise<void> {
    if (!this.client || !this.sessionId) return;
    try {
      await this.client.request('session/set_mode', { sessionId: this.sessionId, modeId }, 15_000);
      this.currentMode = modeId;
    } catch (error) {
      console.warn(`[ClaudeThreads] Could not set ${this.profile.label} mode:`, error);
    }
  }

  protected async setAgentModel(modelId: string): Promise<void> {
    if (!this.client || !this.sessionId) return;
    try {
      await this.client.request('session/set_model', { sessionId: this.sessionId, modelId }, 15_000);
      this.activeModel = modelId;
    } catch (error) {
      console.warn(`[ClaudeThreads] Could not set ${this.profile.label} model:`, error);
    }
  }

  async setModel(model: string | undefined): Promise<void> {
    if (this.options) this.options.model = model;
    if (model) await this.setAgentModel(model);
  }

  protected wantedLaunchKey(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): string {
    return this.profile.buildLaunchArgs(mode, disallowedTools).join('\0');
  }

  async setPermissionMode(mode: HarnessPermissionMode): Promise<void> {
    if (this.options) this.options.permissionMode = mode;
    if (this.closed || !this.options) return;
    const wantedMode = this.profile.sessionModeFor(mode, this.options.disallowedTools);
    if (this.wantedLaunchKey(mode, this.options.disallowedTools) !== this.spawnedLaunchKey) {
      if (this._turnInFlight) {
        // Defer process respawn until the active turn settles; still apply the ACP mode immediately.
        this.relaunchPending = true;
        if (wantedMode !== this.currentMode) await this.setAgentMode(wantedMode);
        return;
      }
      await this.ensurePermissionFlagSynced();
      return;
    }
    this.relaunchPending = false;
    if (wantedMode !== this.currentMode) await this.setAgentMode(wantedMode);
  }

  /** Respawn `AcpClient` and `session/load` the current session when the agent's launch arguments need to change. */
  protected async ensurePermissionFlagSynced(): Promise<void> {
    if (this.restartingClient) {
      await this.restartingClient;
      return;
    }
    const run = (async () => {
      while (!this.closed && this.options && this.sessionId) {
        const currentMode = this.options.permissionMode ?? 'default';
        if (this.wantedLaunchKey(currentMode, this.options.disallowedTools) === this.spawnedLaunchKey) {
          const wantedMode = this.profile.sessionModeFor(currentMode, this.options.disallowedTools);
          if (wantedMode !== this.currentMode) await this.setAgentMode(wantedMode);
          break;
        }
        this.relaunchPending = false;
        const resumeId = this.sessionId;
        const oldClient = this.client;
        this.client = null;
        oldClient?.close();
        this.starting = true;
        try {
          await this.connectClient(resumeId, 'respawn');
        } finally {
          this.starting = false;
        }
      }
    })();
    this.restartingClient = run;
    try {
      await run;
    } finally {
      if (this.restartingClient === run) this.restartingClient = null;
      if (!this.closed && !this._turnInFlight && this.queuedTurns.length > 0) {
        const next = this.queuedTurns.shift()!;
        this.startTurn(next.text, next.images, next.userMessageUuid);
      }
    }
  }

  send(text: string, images?: ImageAttachment[], userMessageUuid?: string): void {
    if (this.closed || (!this.restartingClient && (!this.sessionId || !this.client))) {
      throw new Error(`${this.profile.label} session is not running`);
    }
    if (this._turnInFlight || this.restartingClient) {
      this.queuedTurns.push({ text, images, userMessageUuid });
      return;
    }
    const wantedKey = this.options
      ? this.wantedLaunchKey(this.options.permissionMode ?? 'default', this.options.disallowedTools)
      : this.spawnedLaunchKey;
    if (this.relaunchPending || wantedKey !== this.spawnedLaunchKey) {
      this.queuedTurns.push({ text, images, userMessageUuid });
      void this.ensurePermissionFlagSynced().catch((error) => {
        if (!this.closed) this.options?.callbacks.onError(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    this.startTurn(text, images, userMessageUuid);
  }

  protected startTurn(text: string, images?: ImageAttachment[], userMessageUuid?: string): void {
    const options = this.options;
    const client = this.client;
    const sessionId = this.sessionId;
    if (!options || !client || !sessionId) return;
    this._turnInFlight = true;
    this.acpPromptInFlight = true;
    this.activeUserMessageUuid = userMessageUuid;
    this.onTurnStarting(options.callbacks, sessionId);
    this.turnText = '';
    this.turnThought = '';
    this.lastEmittedThoughtSummary = '';
    this.pendingTools = [];
    this.onTurnReset('start');
    const mode = options.permissionMode ?? 'default';

    let effectiveText = text;
    const history = options.resumeFallbackHistory;
    if (this.resumeFallbackPending && history) effectiveText = history + effectiveText;
    this.resumeFallbackPending = false;
    // The system prompt rides the first prompt of each fresh conversation (a resumed conversation already has it in history).
    const systemPrompt = this.effectiveSystemPrompt();
    if (this.systemPromptPending && systemPrompt) {
      effectiveText = `<system-instructions>\n${systemPrompt}\n</system-instructions>\n\n${effectiveText}`;
      this.systemPromptPending = false;
    }
    const prompt: Array<Record<string, unknown>> = [{ type: 'text', text: effectiveText }];
    // Per-turn clock as its own text block (see currentTimeContext.ts).
    if (shouldAddCurrentTimeContext(text)) prompt.push({ type: 'text', text: formatCurrentTimeContext() });
    for (const image of images ?? []) prompt.push({ type: 'image', mimeType: image.mediaType, data: image.base64 });

    if (mode === 'plan') options.callbacks.onEnterPlanMode?.();
    this.sendPrompt(client, sessionId, prompt, options.callbacks);
  }

  /** Issue `session/prompt` and route its result (or failure) into the turn lifecycle. */
  protected sendPrompt(client: AcpClient, sessionId: string, prompt: Array<Record<string, unknown>>, callbacks: SessionCallbacks): void {
    client.request('session/prompt', { sessionId, prompt })
      .then((result) => this.finishTurn(result))
      .catch((error) => {
        if (this.closed || !this._turnInFlight) return;
        for (const resolve of [...this.pendingPermissions.values()]) resolve({ outcome: 'cancelled' });
        this.pendingPermissions.clear();
        this.settleUnfinishedAnnouncedTools(callbacks);
        this.abortBackgroundWork(callbacks, 'Failed', true);
        this.cancelPendingElicitations();
        this.resetTurnState();
        callbacks.onError(error instanceof Error ? error : new Error(String(error)));
      });
  }

  async interrupt(): Promise<void> {
    if (!this.client || !this.sessionId || !this._turnInFlight) return;
    this.queuedTurns = [];
    // A pending approval or question would otherwise keep the agent waiting on us: answer it as cancelled first.
    for (const resolve of [...this.pendingPermissions.values()]) resolve({ outcome: 'cancelled' });
    this.pendingPermissions.clear();
    this.cancelPendingElicitations();
    this.client.notify('session/cancel', { sessionId: this.sessionId });
    // When `session/prompt` already ended and the turn is held open for background work, no pending `session/prompt` RPC
    // is left to resolve `stopReason: cancelled`: settle the interrupted turn right here.
    if (!this.acpPromptInFlight) {
      const callbacks = this.options?.callbacks;
      const sessionId = this.sessionId;
      if (callbacks) {
        this.settleUnfinishedAnnouncedTools(callbacks);
        this.abortBackgroundWork(callbacks, 'Interrupted', true);
      }
      this.resetTurnState();
      callbacks?.onInterrupted(sessionId);
      if (callbacks) this.maybeSyncPermissionFlagAfterTurn(callbacks);
    }
  }

  close(): void {
    this.closed = true;
    this.resetTurnState();
    this.onClosing();
    for (const resolve of [...this.pendingPermissions.values()]) resolve({ outcome: 'cancelled' });
    this.pendingPermissions.clear();
    this.cancelPendingElicitations();
    // `session/close` is advertised but not called: the process is killed instead, and the saved session must stay
    // loadable for resume.
    const oldClient = this.client;
    this.client = null;
    oldClient?.close();
    this.bridge?.close();
    this.bridge = null;
  }

  async getContextUsage(): Promise<HarnessContextUsage | null> { return this.latestContextUsage; }

  async getUsageSnapshot(_includeAccountUsage = false): Promise<UsageSnapshot | null> { return this.latestUsage; }

  protected resetTurnState(): void {
    this._turnInFlight = false;
    this.acpPromptInFlight = false;
    this.activeUserMessageUuid = undefined;
    this.turnText = '';
    this.turnThought = '';
    this.lastEmittedThoughtSummary = '';
    this.pendingTools = [];
    this.queuedTurns = [];
    this.onTurnReset('end');
  }

  protected allAnnouncedToolsSettled(): boolean {
    for (const [callId] of this.announcedTools) {
      if (!this.settledTools.has(callId)) return false;
    }
    return true;
  }

  protected settleUnfinishedAnnouncedTools(callbacks: SessionCallbacks): void {
    for (const [callId] of this.announcedTools) {
      if (!this.settledTools.has(callId)) {
        this.settledTools.add(callId);
        callbacks.onToolResult?.(callId, 'error', undefined);
      }
    }
  }

  protected effectiveSystemPrompt(): string | undefined {
    const base = this.options?.appendSystemPrompt ? this.options.appendSystemPrompt : undefined;
    const notes = this.profile.systemPromptNotes?.({ hasHostBridge: Boolean(this.bridge) });
    if (base && notes) return `${base}\n\n${notes}`;
    return base ?? notes;
  }

  protected handleClientClosed(client: AcpClient, error?: Error): void {
    if (this.client !== client || this.closed || this.starting) return;
    const failure = error ?? new Error(`${this.profile.label} exited unexpectedly.`);
    const callbacks = this.options?.callbacks;
    for (const resolve of [...this.pendingPermissions.values()]) resolve({ outcome: 'cancelled' });
    this.pendingPermissions.clear();
    if (callbacks) {
      this.settleUnfinishedAnnouncedTools(callbacks);
      this.abortBackgroundWork(callbacks, `${this.profile.label} exited unexpectedly`, true);
    }
    // The process is gone: further sends fail fast so the manager starts a fresh session instead of writing to a dead pipe.
    this.closed = true;
    this.resetTurnState();
    this.cancelPendingElicitations();
    this.bridge?.close();
    this.bridge = null;
    this.onClientClosedUnexpectedly(failure);
    callbacks?.onError(failure);
  }

  // ── Updates ──────────────────────────────────────────────────────────────

  /** Public for tests: route one `session/update` notification to the session callbacks. */
  handleSessionUpdate(params: { sessionId?: string; update?: any } | undefined): void {
    const callbacks = this.options?.callbacks;
    const update = params?.update;
    if (!callbacks || this.closed || !update || params?.sessionId !== this.sessionId) return;
    const kind = String(update.sessionUpdate ?? '');
    if (this.loading) {
      // Replay of saved history: counted (it is the only proof the resume worked) and otherwise dropped.
      if (HISTORY_UPDATES.has(kind)) this.replayedHistory++;
      if (kind === 'available_commands_update') this.handleCommands(update, callbacks);
      return;
    }
    if (!UNLOGGED_UPDATES.has(kind)) callbacks.onRawEvent?.({ type: `${this.profile.rawEventPrefix}/${kind}`, ...(update as Record<string, unknown>) });

    switch (kind) {
      case 'agent_message_chunk': {
        const text = update.content?.type === 'text' ? update.content.text : undefined;
        if (typeof text === 'string' && text) {
          if (this.beforeInbound('message_chunk', { callbacks, text }) === 'skip') break;
          if (this._turnInFlight) {
            this.turnThought = '';
            this.lastEmittedThoughtSummary = '';
            // Text after tool calls starts a new message; the previous one closes with its tools.
            if (this.pendingTools.length > 0) this.flushText(callbacks);
            this.turnText += text;
            callbacks.onToken(text);
            this.afterMessageChunk(text, callbacks);
          }
        }
        break;
      }
      case 'agent_thought_chunk': {
        const thought = update.content?.type === 'text' ? update.content.text : undefined;
        if (typeof thought === 'string' && thought) {
          if (thought.trim().length > 0) this.beforeInbound('thought_chunk', { callbacks, text: thought });
          if (this._turnInFlight && !this.turnText.trim()) {
            this.turnThought += thought;
            const summary = this.thoughtSummary(this.turnThought);
            if (summary && summary !== this.lastEmittedThoughtSummary) {
              this.lastEmittedThoughtSummary = summary;
              callbacks.onThinking?.(summary);
            }
            this.afterThoughtChunk(callbacks);
          }
        }
        break;
      }
      case 'tool_call':
        if (this.beforeInbound('tool_call', { callbacks, tool: update as AcpToolCall }) === 'skip') break;
        this.handleTool(update as AcpToolCall, callbacks);
        break;
      case 'tool_call_update':
        if (this.beforeInbound('tool_call_update', { callbacks, tool: update as AcpToolCall }) === 'skip') break;
        this.handleTool(update as AcpToolCall, callbacks);
        break;
      case 'usage_update':
        this.latestContextUsage = (this.profile.usage?.contextUsage ?? acpContextUsage)(Number(update.used), Number(update.size), this.activeModel);
        break;
      case 'available_commands_update':
        this.handleCommands(update, callbacks);
        break;
      case 'current_mode_update':
        if (typeof update.currentModeId === 'string') this.currentMode = update.currentModeId;
        break;
      // user_message_chunk is an echo of our own prompt; session_info_update and config_option_update carry nothing the thread needs.
      default:
        break;
    }
  }

  protected handleCommands(update: any, callbacks: SessionCallbacks): void {
    if (!Array.isArray(update.availableCommands)) return;
    const commands = update.availableCommands
      .filter((command: any) => typeof command?.name === 'string' && command.name)
      .map((command: any) => ({ name: command.name, description: String(command.description ?? ''), argumentHint: '' }));
    callbacks.onCommandsChanged?.(commands);
  }

  protected handleTool(tool: AcpToolCall, callbacks: SessionCallbacks): void {
    if (!this._turnInFlight) return;
    const callId = String(tool.toolCallId ?? '');
    if (!callId) return;
    const known = this.announcedTools.get(callId);
    this.onToolAnnounced(callId, !known);
    const merged: AcpToolCall = {
      ...known,
      ...tool,
      content: tool.content ?? known?.content,
      rawInput: tool.rawInput ?? known?.rawInput,
      args: tool.args ?? known?.args,
    };
    if (!known) {
      this.turnThought = '';
      this.lastEmittedThoughtSummary = '';
      this.announcedTools.set(callId, merged);
      this.toolStartedAt.set(callId, Date.now());
      const record: ToolCallRecord = {
        toolUseId: callId,
        name: this.profile.toolName(merged),
        summary: this.profile.toolSummary(merged),
        status: 'pending',
        timestamp: Date.now(),
      };
      // The same object the manager tracks: its status is updated in place when the result arrives.
      this.pendingTools.push(record);
      callbacks.onToolUse(record);
    } else {
      this.announcedTools.set(callId, merged);
    }
    const status = tool.status;
    let settledNow = false;
    if ((status === 'completed' || status === 'failed') && !this.settledTools.has(callId)) {
      settledNow = true;
      this.settledTools.add(callId);
      if (status === 'completed' && (this.profile.isEditTool?.(merged) ?? ACP_EDIT_KINDS.has(merged.kind ?? ''))) {
        const paths = this.profile.editedPaths(merged);
        if (paths.length > 0) callbacks.onFilesEdited?.(paths);
      }
      const started = this.toolStartedAt.get(callId);
      callbacks.onToolResult?.(callId, status === 'completed' ? 'success' : 'error', started ? Math.max(0, Date.now() - started) : undefined);
    }
    this.onToolSettled(merged, settledNow);
  }

  /** Close the current assistant message: its text and the tool calls that followed it. */
  protected flushText(callbacks: SessionCallbacks): void {
    const text = this.turnText;
    const tools = this.pendingTools;
    this.turnText = '';
    this.turnThought = '';
    this.lastEmittedThoughtSummary = '';
    this.pendingTools = [];
    if (!text.trim() && tools.length === 0) return;
    callbacks.onMessage(text, tools);
  }

  protected maybeSyncPermissionFlagAfterTurn(callbacks: SessionCallbacks): boolean {
    if (this.closed || !this.options) return false;
    const wantedKey = this.wantedLaunchKey(this.options.permissionMode ?? 'default', this.options.disallowedTools);
    if (!this.relaunchPending && wantedKey === this.spawnedLaunchKey) return false;
    void this.ensurePermissionFlagSynced().catch((error) => {
      if (!this.closed) callbacks.onError(error instanceof Error ? error : new Error(String(error)));
    });
    return true;
  }

  protected finishTurn(result: any): void {
    const callbacks = this.options?.callbacks;
    if (!callbacks || this.closed || !this._turnInFlight) return;
    const stopReason = String(result?.stopReason ?? 'end_turn');
    this.applyTurnUsage(result?.usage, callbacks);
    const sessionId = this.sessionId ?? '';
    // Settle tools the agent never reported as finished (cancelled mid-call) so no card spins forever.
    this.settleUnfinishedAnnouncedTools(callbacks);
    if (stopReason === 'cancelled') {
      // The streamed tokens already cover any partial text, so no late message is appended.
      this.abortBackgroundWork(callbacks, 'Interrupted');
      this.resetTurnState();
      callbacks.onInterrupted(sessionId);
      this.maybeSyncPermissionFlagAfterTurn(callbacks);
      return;
    }
    if (stopReason === 'refusal') {
      this.abortBackgroundWork(callbacks, 'Stopped');
      this.resetTurnState();
      callbacks.onError(new Error(`${this.profile.label} declined to continue with this request.`));
      this.maybeSyncPermissionFlagAfterTurn(callbacks);
      return;
    }

    this.beforePromptFlush(callbacks);
    this.flushText(callbacks);
    if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      callbacks.onNotification?.(`${this.profile.label} stopped early (${stopReason.replace(/_/g, ' ')}).`, 'medium');
    }
    this.acpPromptInFlight = false;
    if (this.onPromptResolved(result, callbacks).holdOpen) return;

    this.completeTurn(callbacks);
  }

  protected completeTurn(callbacks: SessionCallbacks): void {
    if (this.closed || !this._turnInFlight) return;
    const sessionId = this.sessionId ?? '';
    const completedUuid = this.activeUserMessageUuid;
    this.activeUserMessageUuid = undefined;
    this.settleUnfinishedAnnouncedTools(callbacks);
    this.beforeTurnComplete(callbacks);
    this.flushText(callbacks);
    this._turnInFlight = false;
    this.acpPromptInFlight = false;
    this.onTurnReset('complete');
    this.turns++;
    if (this.queuedTurns.length > 0 || completedUuid) {
      callbacks.onDone(sessionId, 0, 1, {
        ...(this.queuedTurns.length > 0 ? { queuedTurnCount: this.queuedTurns.length } : {}),
        ...(completedUuid ? { userMessageUuid: completedUuid } : {}),
      });
    } else {
      callbacks.onDone(sessionId, 0, 1);
    }

    if (this.maybeSyncPermissionFlagAfterTurn(callbacks)) return;
    const next = this.queuedTurns.shift();
    if (next && !this.closed) this.startTurn(next.text, next.images, next.userMessageUuid);
  }

  protected applyTurnUsage(usage: any, callbacks: SessionCallbacks): void {
    const turn = (this.profile.usage?.turnTokens ?? acpTurnTokens)(usage);
    if (!turn) return;
    const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
    const totals = this.cumulativeTokens;
    this.cumulativeTokens = {
      total: sum(totals.total, turn.total), input: sum(totals.input, turn.input), output: sum(totals.output, turn.output),
      cachedInput: sum(totals.cachedInput, turn.cachedInput), cacheWriteInput: sum(totals.cacheWriteInput, turn.cacheWriteInput),
      reasoning: sum(totals.reasoning, turn.reasoning),
    };
    this.latestUsage = mergeUsageSnapshot(this.latestUsage, {
      provider: this.profile.harness, updatedAt: Date.now(), quotaWindows: [], tokens: this.cumulativeTokens, lastTurnTokens: turn, turns: this.turns + 1,
    });
    callbacks.onUsage?.(this.latestUsage);
  }

  // ── Permissions ──────────────────────────────────────────────────────────

  /** Public for tests: answer one `session/request_permission` (the AcpClient wiring calls this). */
  async handlePermissionRequest(params: { sessionId?: string; toolCall?: AcpToolCall; options?: Array<{ optionId?: string; kind?: string }> } | undefined): Promise<Record<string, unknown>> {
    const callbacks = this.options?.callbacks;
    const tool = params?.toolCall ?? {};
    const optionId = (kind: string, fallback: string) => params?.options?.find((option) => option.kind === kind)?.optionId ?? fallback;
    const select = (kind: string, fallback: string) => ({ outcome: { outcome: 'selected', optionId: optionId(kind, fallback) } });
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (!callbacks || this.closed) return cancelled;
    if (params?.sessionId && params.sessionId === this.sessionId && !this.loading) {
      this.beforeInbound('permission_request', { callbacks, tool });
    }
    // Mirror the permission card into the raw log so a recorded thread shows what was asked.
    callbacks.onRawEvent?.({ type: `${this.profile.rawEventPrefix}/permission_request`, toolCall: tool });

    const kind = tool.kind;
    const disallowed = this.options?.disallowedTools;
    // Defence in depth for the per-thread denylist: refuse the shell and file edits whatever mode the agent is in.
    const denied = (kind === 'execute' && isShellDenied(disallowed)) || (ACP_EDIT_KINDS.has(kind ?? '') && isEditDenied(disallowed));
    const hostTool = this.isBridgedHostTool(tool);
    const decision = denied
      ? 'deny'
      : hostTool
        ? 'allow' // bridged host tools are approved by the MCP bridge itself
        : this.profile.mapPermission(this.options?.permissionMode ?? 'default', kind);
    if (decision === 'allow') return select('allow_once', 'allow');
    if (decision === 'deny') return select('reject_once', 'deny');

    const key = String(tool.toolCallId ?? `perm-${this.pendingPermissions.size}`);
    return new Promise<Record<string, unknown>>((resolve) => {
      let answered = false;
      const settle = (outcome: Record<string, unknown>) => {
        if (answered) return;
        answered = true;
        this.pendingPermissions.delete(key);
        this.onPendingInteractionChanged();
        resolve(outcome);
      };
      this.pendingPermissions.set(key, (outcome) => settle(outcome.outcome === 'cancelled' ? cancelled : outcome));
      this.onPendingInteractionChanged();
      callbacks.onPermissionRequest(`${this.profile.label}: ${this.profile.toolName(tool)}`, this.profile.permissionDetail(tool))
        .then((allow) => settle(allow ? select('allow_once', 'allow') : select('reject_once', 'deny')))
        .catch(() => settle(select('reject_once', 'deny')));
    });
  }

  /** Public for tests: answer one ACP `elicitation/create` request (wired to `callbacks.onAskUserQuestion`). */
  async handleElicitationCreate(params: { sessionId?: string; toolCallId?: string; elicitationId?: string; mode?: string; message?: string; requestedSchema?: Record<string, any> } | undefined): Promise<Record<string, unknown>> {
    const callbacks = this.options?.callbacks;
    if (!callbacks || this.closed) return { action: 'cancel' };
    if (params?.sessionId && params.sessionId === this.sessionId && !this.loading) {
      this.beforeInbound('elicitation', { callbacks });
    }
    callbacks.onRawEvent?.({
      type: `${this.profile.rawEventPrefix}/elicitation_create`,
      toolCallId: params?.toolCallId,
      mode: params?.mode,
      message: params?.message,
      requestedSchema: params?.requestedSchema,
    });
    // Never stall an unattended/scheduled `dontAsk` run; `{ action: 'cancel' }` resolves as skipped on the agent
    // without triggering a JSON-RPC error fallback that dumps questions into chat.
    if ((this.options?.permissionMode ?? 'default') === 'dontAsk') return { action: 'cancel' };

    const elicitation = this.profile.elicitation;
    if (!elicitation) return { action: 'decline' };
    const fields = elicitation.parse(params);
    if (!fields) return { action: 'decline' };
    if (!callbacks.onAskUserQuestion) return { action: 'cancel' };

    const key = `${params?.elicitationId ?? params?.toolCallId ?? 'elicitation'}-${++this.elicitationSeq}`;
    return new Promise<Record<string, unknown>>((resolve) => {
      let answered = false;
      const settle = (result: Record<string, unknown>) => {
        if (answered) return;
        answered = true;
        this.pendingElicitations.delete(key);
        this.onPendingInteractionChanged();
        resolve(result);
      };
      this.pendingElicitations.set(key, settle);
      this.onPendingInteractionChanged();
      callbacks.onAskUserQuestion(fields.map((field) => field.askQuestion))
        .then((answers) => settle(elicitation.buildReply(fields, answers)))
        .catch(() => settle({ action: 'cancel' }));
    });
  }

  protected cancelPendingElicitations(): void {
    if (this.pendingElicitations.size === 0) return;
    for (const resolve of [...this.pendingElicitations.values()]) resolve({ action: 'cancel' });
    this.pendingElicitations.clear();
    this.options?.callbacks.onAskUserQuestionCanceled?.();
  }

  protected isBridgedHostTool(tool: AcpToolCall): boolean {
    if (!this.bridge) return false;
    const name = tool.name ?? '';
    const prefix = this.profile.hostBridgeToolPrefix ?? `mcp_${this.profile.hostBridgeServerName ?? OPENCODE_HOST_TOOLS_SERVER}_`;
    return name.startsWith(prefix) && this.hostToolNames.has(name.slice(prefix.length));
  }
}
