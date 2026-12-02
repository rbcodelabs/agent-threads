/**
 * Codex over ACP (`codex-acp`) as a thin `AcpSession` profile. SPIKE behind the hidden `codexTransport: 'acp'`
 * setting (see HarnessFactory): the thread, its `agentHarness === 'codex'`, persistence and UI are unchanged; only the
 * transport differs. The user supplies the `codex-acp` binary (never bundled, no daemon-image pin).
 *
 * Everything pure lives in `CodexAcpProfile`. This class adds only the three things the profile cannot express:
 * - Plan mode is a second ACP setting (`collaboration_mode` config option), applied wherever the ACP mode is.
 * - The explicit per-thread network opt-in (`setNetworkAccessEnabled`) is a launch `-c` override, so toggling it
 *   relaunches the child through the base's existing relaunch-on-launch-arg-change path.
 * - Host-tool bridge calls are recognised from `rawInput.{server,tool}` (Codex MCP tool calls carry no `name`), so a
 *   bridged host tool is approved by the bridge once instead of prompting twice.
 *
 * The gaps this spike measured (usage and rate limits, subagent cards, structured plan card, compaction events) are
 * deliberately NOT papered over here; they are scored in docs/spikes/codex-acp-gap-matrix.md.
 */
import { AcpSession } from './AcpSession';
import type { AcpLauncher } from './AcpClient';
import type { AcpToolCall } from './acpTools';
import { codexAcpCollaborationModeFor, createCodexAcpProfile } from './CodexAcpProfile';
import { OPENCODE_HOST_TOOLS_SERVER } from './OpenCodeHostTools';
import type { HarnessPermissionMode, HarnessSessionOptions } from './HarnessSession';

/** Resolved from PATH when the user has not set `codexAcpBinaryPath`; a spawn failure then shows the install hint. */
export const CODEX_ACP_DEFAULT_BINARY = 'codex-acp';

export class CodexAcpSession extends AcpSession {
  private networkAccess = false;
  private collaborationMode: 'plan' | 'default' | undefined;

  constructor(binaryPath: string = CODEX_ACP_DEFAULT_BINARY, launcher?: AcpLauncher, startTimeoutMs?: number) {
    // The profile reads the live opt-in through a shared cell: `this` is not available before `super`.
    const cell = { enabled: false };
    super(createCodexAcpProfile(() => cell.enabled), binaryPath, launcher, startTimeoutMs);
    this.networkCell = cell;
  }

  private readonly networkCell: { enabled: boolean };

  override async start(options: HarnessSessionOptions): Promise<void> {
    this.networkAccess = options.codex?.networkAccessEnabled === true;
    this.networkCell.enabled = this.networkAccess;
    this.collaborationMode = undefined;
    await super.start(options);
  }

  /** Codex only: the explicit per-thread network opt-in. ACP has no method for it, so a change relaunches the child. */
  async setNetworkAccessEnabled(enabled: boolean): Promise<void> {
    if (this.options?.codex) this.options.codex.networkAccessEnabled = enabled;
    if (enabled === this.networkAccess) return;
    this.networkAccess = enabled;
    this.networkCell.enabled = enabled;
    if (this.closed || !this.options || !this.sessionId) return;
    // The base compares the wanted launch key with the running child's: it defers the relaunch until the turn ends.
    await this.setPermissionMode(this.options.permissionMode ?? 'default');
  }

  /** Apply the ACP mode and, separately, Codex's collaboration mode (Plan is not an ACP mode). */
  protected override async setAgentMode(modeId: string): Promise<void> {
    await super.setAgentMode(modeId);
    await this.syncCollaborationMode();
  }

  protected override async applyInitialSettings(setup: any): Promise<void> {
    await super.applyInitialSettings(setup);
    await this.syncCollaborationMode(setup);
  }

  override async setPermissionMode(mode: HarnessPermissionMode): Promise<void> {
    await super.setPermissionMode(mode);
    // `super` only calls `setAgentMode` when the ACP mode changes; default to plan flips collaboration alone.
    await this.syncCollaborationMode();
  }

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
