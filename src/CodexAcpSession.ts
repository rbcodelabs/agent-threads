/**
 * Codex over ACP (`codex-acp`) as a thin `AcpSession` profile. SPIKE behind the hidden `codexTransport: 'acp'`
 * setting (see HarnessFactory): the thread, its `agentHarness === 'codex'`, persistence and UI are unchanged; only the
 * transport differs. The user supplies the `codex-acp` binary (never bundled, no daemon-image pin).
 *
 * Everything pure lives in `CodexAcpProfile`. This class adds only what needs session state:
 * - Plan mode is a second ACP setting (`collaboration_mode` config option), applied wherever the ACP mode is.
 * - The explicit per-thread network opt-in (`setNetworkAccessEnabled`) selects a user-defined Codex permission profile
 *   as the ACP mode; ACP has no network switch (docs/spikes/codex-acp-gap-matrix.md, area 1).
 * - Host-tool bridge calls are recognised from `rawInput.{server,tool}` (Codex MCP tool calls carry no `name`), so a
 *   bridged host tool is approved by the bridge once instead of prompting twice.
 *
 * The gaps this spike measured (usage and rate limits, subagent cards, structured plan card, compaction events) are
 * deliberately NOT papered over here; they are scored in the gap matrix.
 */
import { AcpSession } from './AcpSession';
import type { AcpLauncher } from './AcpClient';
import type { AcpToolCall } from './acpTools';
import { CODEX_ACP_NETWORK_MODE, CODEX_ACP_NETWORK_PROFILE, codexAcpCollaborationModeFor, createCodexAcpProfile, type CodexAcpProfileState } from './CodexAcpProfile';
import { OPENCODE_HOST_TOOLS_SERVER } from './OpenCodeHostTools';
import type { HarnessPermissionMode, HarnessSessionOptions } from './HarnessSession';

/** Resolved from PATH when the user has not set `codexAcpBinaryPath`; a spawn failure then shows the install hint. */
export const CODEX_ACP_DEFAULT_BINARY = 'codex-acp';

export class CodexAcpSession extends AcpSession {
  /** Shared with the profile (it is built before `this` exists), read on every mode decision. */
  private readonly state: CodexAcpProfileState;
  private collaborationMode: 'plan' | 'default' | undefined;

  constructor(binaryPath: string = CODEX_ACP_DEFAULT_BINARY, launcher?: AcpLauncher, startTimeoutMs?: number) {
    const state: CodexAcpProfileState = { networkAccess: false, networkProfileAvailable: false };
    super(createCodexAcpProfile(state), binaryPath, launcher, startTimeoutMs);
    this.state = state;
  }

  override async start(options: HarnessSessionOptions): Promise<void> {
    this.state.networkAccess = options.codex?.networkAccessEnabled === true;
    this.state.networkProfileAvailable = false;
    this.collaborationMode = undefined;
    await super.start(options);
  }

  /** Codex only: the explicit per-thread network opt-in. Reselects the ACP mode; no relaunch, no wire method for it. */
  async setNetworkAccessEnabled(enabled: boolean): Promise<void> {
    if (this.options?.codex) this.options.codex.networkAccessEnabled = enabled;
    if (enabled === this.state.networkAccess) return;
    this.state.networkAccess = enabled;
    if (this.closed || !this.options || !this.sessionId) return;
    if (enabled && !this.state.networkProfileAvailable) {
      console.warn(`[ClaudeThreads] Codex over ACP has no network switch. Define a [permissions.${CODEX_ACP_NETWORK_PROFILE}] profile with network.enabled = true in your Codex config to allow network access.`);
    }
    await this.setPermissionMode(this.options.permissionMode ?? 'default');
  }

  protected override async applyInitialSettings(setup: any): Promise<void> {
    const modes: Array<{ id?: string }> = Array.isArray(setup?.modes?.availableModes) ? setup.modes.availableModes : [];
    this.state.networkProfileAvailable = modes.some((mode) => mode.id === CODEX_ACP_NETWORK_MODE);
    await super.applyInitialSettings(setup);
    await this.syncCollaborationMode(setup);
  }

  override async setPermissionMode(mode: HarnessPermissionMode): Promise<void> {
    await super.setPermissionMode(mode);
    // The base only issues `session/set_mode` when the ACP mode changed; default to plan flips collaboration alone.
    await this.syncCollaborationMode();
  }

  /** Plan is not an ACP mode: it is the `collaboration_mode` config option, set separately from `session/set_mode`. */
  private async syncCollaborationMode(setup?: any): Promise<void> {
    if (!this.client || !this.sessionId || !this.options) return;
    const wanted = codexAcpCollaborationModeFor(this.options.permissionMode ?? 'default');
    const current = this.collaborationMode
      ?? (setup?.configOptions as Array<{ id?: string; currentValue?: string }> | undefined)?.find((option) => option.id === 'collaboration_mode')?.currentValue;
    if (current === wanted) { this.collaborationMode = wanted; return; }
    try {
      await this.client.request('session/set_config_option', { sessionId: this.sessionId, configId: 'collaboration_mode', value: wanted }, 15_000);
      this.collaborationMode = wanted;
    } catch (error) {
      console.warn('[ClaudeThreads] Could not set Codex collaboration mode over ACP:', error);
    }
  }

  /** A bridged host tool is `rawInput.server === <bridge>`; the permission request itself carries only the call id. */
  protected override isBridgedHostTool(tool: AcpToolCall): boolean {
    if (!this.bridge) return false;
    const known = tool.toolCallId ? this.announcedTools.get(tool.toolCallId) : undefined;
    const input = tool.rawInput ?? known?.rawInput;
    const server = this.profile.hostBridgeServerName ?? OPENCODE_HOST_TOOLS_SERVER;
    return input?.server === server && typeof input.tool === 'string' && this.hostToolNames.has(input.tool);
  }
}
