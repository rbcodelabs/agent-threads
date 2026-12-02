/**
 * Codex over the Agent Client Protocol (`codex-acp`): everything Codex-specific that the generic `AcpSession` needs,
 * as one `AcpAgentProfile`. SPIKE, behind the hidden `codexTransport: 'acp'` setting; see
 * docs/spikes/codex-acp-gap-matrix.md for the evidence behind each mapping and for what ACP cannot carry.
 *
 * Pure module (types, `acpTools`, `acpPermissions`, `acpMcp`, `acpUsage`; no Node built-ins), so it stays in the
 * daemon-safe core closure.
 *
 * Wire facts this mapping rests on (recorded in test/fixtures/codex-acp, `@agentclientprotocol/codex-acp` 2.13.0):
 * - Modes (`session/set_mode`): `read-only`, `workspace-write`, `agent` (auto review), `agent-full-access`.
 * - Plan vs default collaboration is NOT a mode: it is the separate config option `collaboration_mode`
 *   (`session/set_config_option`), see `codexAcpCollaborationModeFor`.
 * - The plan hand-off arrives as a `session/request_permission` with `toolCall.kind: 'switch_mode'` and the plan in
 *   `rawInput.plan`; the shared ACP permission mapper would auto-allow that kind, so this profile never does.
 * - MCP tool calls are `tool_call` with `kind: 'execute'`, no `name`, and `rawInput: { server, tool, arguments }`.
 */
import type { AcpAgentProfile, AcpModelInfo } from './AcpAgentProfile';
import { ACP_EDIT_KINDS, acpDiffDetail, acpEditedPaths, defaultAcpToolSummary, firstSummaryLine, type AcpToolCall } from './acpTools';
import { resolveAcpPermission } from './acpPermissions';
import { acpContextUsage, acpTurnTokens } from './acpUsage';
import type { HarnessPermissionMode } from './HarnessSession';
import { isEditDenied, isShellDenied } from './toolRestrictions';

export const CODEX_ACP_INSTALL_HINT = 'Install codex-acp (npm i -g @agentclientprotocol/codex-acp) and sign in once with `codex login`, or set the hidden codexAcpBinaryPath setting to its full path.';
/** `agentInfo.version` of the `codex-acp` the spike recorded its fixtures from. */
export const CODEX_ACP_VERIFIED_VERSION = '2.13.0';

export type CodexAcpMode = 'read-only' | 'workspace-write' | 'agent' | 'agent-full-access';

/**
 * The ACP mode (approval plus sandbox preset) for a plugin permission mode.
 *
 * - `default` and `plan` use `read-only`: Codex asks before any edit or network access, the closest ACP preset to the
 *   app-server's `untrusted` policy (which has no preset of its own).
 * - Every unattended or edit-accepting mode uses `workspace-write`, keeping the sandbox exactly as the app-server path
 *   does (`workspace-write`); the session then answers the resulting approval requests itself (`mapPermission`).
 *   `agent-full-access` is never selected: it would widen the sandbox beyond what `bypassPermissions` means today.
 * - A per-thread denylist that forbids edits or the shell forces `read-only`, so Codex can never act past it.
 */
export function codexAcpModeFor(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): CodexAcpMode {
  if (mode === 'plan' || isEditDenied(disallowedTools) || isShellDenied(disallowedTools)) return 'read-only';
  switch (mode) {
    case 'acceptEdits':
    case 'auto':
    case 'bypassPermissions':
    case 'dontAsk':
      return 'workspace-write';
    default:
      return 'read-only';
  }
}

/** The `collaboration_mode` config option value: Codex's Plan mode is a collaboration mode, not an ACP mode. */
export function codexAcpCollaborationModeFor(mode: HarnessPermissionMode): 'plan' | 'default' {
  return mode === 'plan' ? 'plan' : 'default';
}

/**
 * Launch argv. Network access has no ACP method or config option (the probe's `nonexistent` option check and the
 * advertised `configOptions` show only model, reasoning_effort, mode, collaboration_mode), so the explicit per-thread
 * network opt-in is a Codex `-c` override on the child process; changing it relaunches the agent.
 */
export function codexAcpLaunchArgs(networkAccessEnabled: boolean): string[] {
  return networkAccessEnabled ? ['-c', 'sandbox_workspace_write.network_access=true'] : [];
}

/** ACP permission for one request: Codex's plan hand-off (`switch_mode`) always reaches the user. */
export function resolveCodexAcpPermission(mode: HarnessPermissionMode, kind: string | undefined): 'allow' | 'deny' | 'prompt' {
  if (kind === 'switch_mode') return mode === 'dontAsk' ? 'deny' : 'prompt';
  return resolveAcpPermission(mode, kind);
}

function mcpTarget(tool: AcpToolCall): { server: string; tool: string } | undefined {
  const input = tool.rawInput;
  if (input && typeof input.server === 'string' && typeof input.tool === 'string') return { server: input.server, tool: input.tool };
  return undefined;
}

const KIND_TOOL_NAMES: Record<string, string> = {
  execute: 'Bash', read: 'Read', search: 'Grep', fetch: 'WebFetch', think: 'Think', edit: 'Edit', delete: 'Edit', move: 'Edit', switch_mode: 'ExitPlanMode',
};

/** Plugin display name (drives tool icons): MCP calls surface as `mcp__<server>__<tool>`, the rest by ACP kind. */
export function codexAcpToolName(tool: AcpToolCall): string {
  const mcp = mcpTarget(tool);
  if (mcp) return `mcp__${mcp.server}__${mcp.tool}`;
  if (tool.kind && KIND_TOOL_NAMES[tool.kind]) return KIND_TOOL_NAMES[tool.kind];
  return tool.name || 'tool';
}

export function codexAcpToolSummary(tool: AcpToolCall): string {
  const mcp = mcpTarget(tool);
  if (mcp) return `${mcp.server}/${mcp.tool}`;
  if (tool.kind === 'switch_mode') return firstSummaryLine(tool.title) ?? 'Implement this plan?';
  const command = tool.rawInput?.command;
  if (tool.kind === 'execute' && Array.isArray(command)) return command.map(String).join(' ').split('\n')[0].slice(0, 200);
  return defaultAcpToolSummary(tool);
}

export function codexAcpEditedPaths(tool: AcpToolCall): string[] {
  return acpEditedPaths(tool, (call) => {
    const input = call.rawInput ?? {};
    const raw = input.path ?? input.file_path ?? input.filePath;
    return typeof raw === 'string' ? raw : undefined;
  });
}

/** What the approval card shows: the plan for a plan hand-off, else the command or file plus any diff. */
export function codexAcpPermissionDetail(tool: AcpToolCall): string {
  if (tool.kind === 'switch_mode' && typeof tool.rawInput?.plan === 'string') return tool.rawInput.plan;
  const summary = codexAcpToolSummary(tool);
  const diff = acpDiffDetail(tool.content);
  return diff ? `${summary}\n\n${diff}` : summary;
}

/** The live model catalog out of `session/new` / `session/load`. Ids carry the effort, e.g. `gpt-6-luna[low]`. */
export function codexAcpModels(setup: any): AcpModelInfo[] {
  const models: any[] = Array.isArray(setup?.models?.availableModels) ? setup.models.availableModels : [];
  return models
    .filter((model) => typeof model?.modelId === 'string' && model.modelId)
    .map((model) => ({ value: String(model.modelId), displayName: String(model.name ?? model.modelId), description: typeof model.description === 'string' ? model.description : '' }));
}

/**
 * `networkAccessEnabled` is read at launch time, so the same profile object follows the session's live opt-in
 * (`CodexAcpSession.setNetworkAccessEnabled` relaunches when it changes).
 */
export function createCodexAcpProfile(networkAccessEnabled: () => boolean = () => false): AcpAgentProfile {
  return {
    harness: 'codex',
    label: 'Codex (ACP)',
    rawEventPrefix: 'codex-acp',
    installHint: CODEX_ACP_INSTALL_HINT,
    protocolVersion: 1,
    // Codex owns its tools, files and shell. `terminal: false` keeps it from asking us to host terminals; form
    // elicitation is advertised so its structured questions arrive as `elicitation/create` when it uses them.
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    },
    compatibilityHint: ` The spike is verified against codex-acp ${CODEX_ACP_VERIFIED_VERSION}; check \`codex-acp --version\`.`,
    buildLaunchArgs: () => codexAcpLaunchArgs(networkAccessEnabled()),
    sessionModeFor: codexAcpModeFor,
    mapPermission: resolveCodexAcpPermission,
    toolName: codexAcpToolName,
    toolSummary: codexAcpToolSummary,
    editedPaths: codexAcpEditedPaths,
    permissionDetail: codexAcpPermissionDetail,
    isEditTool: (tool) => ACP_EDIT_KINDS.has(tool.kind ?? ''),
    parseModels: codexAcpModels,
    readHarnessOptions: (options) => ({ mcpServers: options.codex?.mcpServers, dynamicTools: options.codex?.dynamicTools }),
    usage: { contextUsage: acpContextUsage, turnTokens: acpTurnTokens },
  };
}
