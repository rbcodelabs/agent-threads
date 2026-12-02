/**
 * Everything that differs between ACP agents (`agy acp`, and future ones) behind one object, so `AcpSession` can own the
 * generic Agent Client Protocol plumbing. A profile is pure data plus pure mapping functions: no I/O, no session state.
 * Pure module (types only plus no Node built-ins), safe in the daemon-safe core closure.
 */
import type { AgentHarness, AskQuestion } from './types';
import type { HarnessContextUsage, HarnessDynamicTool, HarnessMcpServerConfig, HarnessPermissionMode, HarnessSessionOptions } from './HarnessSession';
import type { UsageTokenTotals } from './Usage';
import type { AcpToolCall } from './acpTools';

/** One model the agent offers (the plugin's model menu entry). */
export interface AcpModelInfo { value: string; displayName: string; description: string }

/** What `elicitation/create` support needs from an agent (form requests the agent sends mid-turn). */
export interface AcpElicitationSupport {
  /** Parse the request into question fields, or `null` when it is not a supported form (the session then declines). */
  parse(params: any): Array<{ askQuestion: AskQuestion }> | null;
  /** Translate the answers map returned by `callbacks.onAskUserQuestion` into the ACP elicitation result. */
  buildReply(fields: any, answers: Record<string, string>): Record<string, unknown>;
}

export interface AcpAgentProfile {
  /** Provider tag on usage snapshots and question cards. */
  harness: AgentHarness;
  /** Human label used in errors and the spawn failure message ("Antigravity"). */
  label: string;
  /** Raw-log event prefix: events are logged as `<prefix>/<update kind>`. */
  rawEventPrefix: string;
  installHint?: string;
  /** ACP protocol version sent in `initialize`. Defaults to 1. */
  protocolVersion?: number;
  /** `initialize.clientCapabilities`. */
  clientCapabilities: Record<string, unknown>;
  /** Appended to a "no session id" failure to point at version skew. */
  compatibilityHint?: string;

  /** CLI argv for the given permission mode and denylist. A change in this array relaunches the agent. */
  buildLaunchArgs(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): string[];
  /** ACP session mode (`session/set_mode`) for the given permission mode. */
  sessionModeFor(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): string;
  /** Decide one permission request by ACP tool kind. */
  mapPermission(mode: HarnessPermissionMode, kind: string | undefined): 'allow' | 'deny' | 'prompt';

  toolName(tool: AcpToolCall): string;
  toolSummary(tool: AcpToolCall): string;
  editedPaths(tool: AcpToolCall): string[];
  permissionDetail(tool: AcpToolCall): string;
  /** Whether a completed tool changed files (drives `onFilesEdited`). Defaults to the ACP edit kinds. */
  isEditTool?(tool: AcpToolCall): boolean;

  /** The live model catalog out of a `session/new` / `session/load` result. */
  parseModels(setup: any): AcpModelInfo[];
  /** Notes appended to the system prompt (e.g. how to reach tools through the host bridge). */
  systemPromptNotes?(context: { hasHostBridge: boolean }): string | undefined;

  /** MCP server name the host-tool bridge registers as. Defaults to the shared host-tools server. */
  hostBridgeServerName?: string;
  /** Prefix the agent gives bridged tools (`mcp_<server>_`). Defaults from `hostBridgeServerName`. */
  hostBridgeToolPrefix?: string;
  /** An extra tool name served by the bridge itself (e.g. a catalog dispatcher), treated as a host tool. */
  hostBridgeDispatcherTool?: string;
  /** Pull this harness's slice of the session options. */
  readHarnessOptions(options: HarnessSessionOptions): {
    mcpServers?: Record<string, HarnessMcpServerConfig>;
    dynamicTools?: HarnessDynamicTool[];
  };

  elicitation?: AcpElicitationSupport;
  usage?: {
    contextUsage?(used: number, size: number, model: string): HarnessContextUsage | null;
    turnTokens?(usage: any): UsageTokenTotals | undefined;
  };
}
