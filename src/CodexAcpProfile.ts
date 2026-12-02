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
 * - There is no network switch. The four built-in modes hard-code `networkAccess: false` (except full access), and
 *   codex-acp 2.x ignores argv `-c` flags and `CODEX_CONFIG` for the sandbox. The only working per-session opt-in seen on
 *   the wire is a USER-DEFINED Codex permission profile (`[permissions.<name>]` in config.toml) that codex-acp offers as
 *   the mode `permission-profile:<name>` (k_network_profile.jsonl: curl 200 where workspace-write gave DNS failure).
 * - MCP tool calls are `tool_call` with `kind: 'execute'`, no `name`, and `rawInput: { server, tool, arguments }`.
 */
import type { AcpAgentProfile, AcpModelInfo } from './AcpAgentProfile';
import type { AskQuestion } from './types';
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
 * Mode id of the user-defined Codex permission profile that grants network access on top of the workspace sandbox.
 * The plugin cannot create it (it lives in the user's Codex config), so network opt-in works only where the user has
 * defined a profile with this name; `CodexAcpSession` reports it as unavailable otherwise.
 */
export const CODEX_ACP_NETWORK_PROFILE = 'agent-threads-network';
export const CODEX_ACP_NETWORK_MODE = `permission-profile:${CODEX_ACP_NETWORK_PROFILE}`;

/** Live per-session state the profile reads at call time (the profile object is created before the session exists). */
export interface CodexAcpProfileState {
  /** The thread's explicit network opt-in (`setNetworkAccessEnabled`). */
  networkAccess: boolean;
  /** Whether `session/new` offered `CODEX_ACP_NETWORK_MODE`. */
  networkProfileAvailable: boolean;
}

/**
 * The ACP mode to select, including the network opt-in. Network applies only where the sandbox is `workspace-write`
 * (the read-only modes stay offline, as on the app-server) and only when the user's profile exists.
 */
export function codexAcpSelectedMode(mode: HarnessPermissionMode, disallowedTools: readonly string[] | undefined, state: CodexAcpProfileState): string {
  const base = codexAcpModeFor(mode, disallowedTools);
  return base === 'workspace-write' && state.networkAccess && state.networkProfileAvailable ? CODEX_ACP_NETWORK_MODE : base;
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

// ── Structured questions (`elicitation/create`) ──────────────────────────────

export interface CodexElicitationField {
  id: string;
  /** Option labels paired with the schema `const` the reply must carry. */
  options: Array<{ label: string; constValue: string }>;
  /** `const` of the trailing "None of the above" entry Codex adds when it allows a free-form answer. */
  otherConst?: string;
  /** Key of the paired `role: user_note` string property that carries the free-form text. */
  noteKey?: string;
  askQuestion: AskQuestion;
}

/**
 * Parse Codex's `elicitation/create` form (its `request_user_input` tool) into question cards. Recorded shape
 * (h_question.jsonl): one `oneOf` property per question plus a `<id>_note` string property tagged
 * `_meta.codex.role: 'user_note'`; `_meta.codex.isOther` adds a trailing "None of the above" option. Returns null for
 * anything else (url mode, non-question forms) so the session declines it.
 */
export function parseCodexElicitation(params: any): CodexElicitationField[] | null {
  if (!params || (params.mode !== undefined && params.mode !== 'form')) return null;
  const properties = params.requestedSchema?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return null;
  const entries = Object.entries<any>(properties);
  const noteKeyFor = new Map<string, string>();
  for (const [key, prop] of entries) {
    const meta = prop?._meta?.codex;
    if (meta?.role === 'user_note' && typeof meta.questionId === 'string') noteKeyFor.set(meta.questionId, key);
  }
  const fields: CodexElicitationField[] = [];
  for (const [key, prop] of entries) {
    if (!prop || typeof prop !== 'object') return null;
    if (prop._meta?.codex?.role === 'user_note') continue;
    const choices: any[] = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : [];
    if (choices.length === 0 && prop.type !== 'string') return null;
    const allowOther = prop._meta?.codex?.isOther === true || choices.length === 0;
    const all = choices
      .filter((choice) => choice && choice.const !== undefined && choice.const !== null)
      .map((choice) => ({
        constValue: String(choice.const),
        label: typeof choice.title === 'string' && choice.title.trim() ? choice.title : String(choice.const),
        description: typeof choice.description === 'string' ? choice.description : '',
      }));
    const otherConst = prop._meta?.codex?.isOther === true && all.length > 0 ? all[all.length - 1].constValue : undefined;
    const real = otherConst === undefined ? all : all.slice(0, -1);
    const question = [prop.title, prop.description].find((text) => typeof text === 'string' && text.trim()) ?? key;
    fields.push({
      id: key,
      options: real.map(({ label, constValue }) => ({ label, constValue })),
      otherConst,
      noteKey: noteKeyFor.get(key),
      askQuestion: {
        id: key,
        question: String(question).trim(),
        header: '',
        options: real.map(({ label, description }) => ({ label, description })),
        multiSelect: false,
        allowOther,
        isSecret: prop._meta?.codex?.isSecret === true,
        source: 'codex',
        ...(typeof params.toolCallId === 'string' ? { requestItemId: params.toolCallId } : {}),
      },
    });
  }
  return fields.length > 0 ? fields : null;
}

/** Build the `elicitation/create` result from `onAskUserQuestion` answers. An empty answers map means cancelled. */
export function buildCodexElicitationReply(fields: readonly CodexElicitationField[], answers: Record<string, string>): Record<string, unknown> {
  if (!answers || Object.keys(answers).length === 0) return { action: 'cancel' };
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = (answers[field.id] ?? answers[field.askQuestion.question] ?? '').trim();
    if (!raw) continue;
    if (field.options.length === 0) { content[field.id] = raw; continue; }
    const match = field.options.find((option) => option.label === raw);
    if (match) { content[field.id] = match.constValue; continue; }
    // A free-form answer: select the "None of the above" entry and carry the text in the paired note.
    if (field.otherConst !== undefined) {
      content[field.id] = field.otherConst;
      if (field.noteKey) content[field.noteKey] = raw;
    }
  }
  return { action: 'accept', content };
}

/** The live model catalog out of `session/new` / `session/load`. Ids carry the effort, e.g. `gpt-6-luna[low]`. */
export function codexAcpModels(setup: any): AcpModelInfo[] {
  const models: any[] = Array.isArray(setup?.models?.availableModels) ? setup.models.availableModels : [];
  return models
    .filter((model) => typeof model?.modelId === 'string' && model.modelId)
    .map((model) => ({ value: String(model.modelId), displayName: String(model.name ?? model.modelId), description: typeof model.description === 'string' ? model.description : '' }));
}

/**
 * `state` is read on every call, so one profile object follows the session's live network opt-in.
 */
export function createCodexAcpProfile(state: CodexAcpProfileState = { networkAccess: false, networkProfileAvailable: false }): AcpAgentProfile {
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
    // Nothing about Codex's sandbox can be set on the command line (see header), so the child never needs a relaunch.
    buildLaunchArgs: () => [],
    sessionModeFor: (mode, disallowed) => codexAcpSelectedMode(mode, disallowed, state),
    mapPermission: resolveCodexAcpPermission,
    toolName: codexAcpToolName,
    toolSummary: codexAcpToolSummary,
    editedPaths: codexAcpEditedPaths,
    permissionDetail: codexAcpPermissionDetail,
    isEditTool: (tool) => ACP_EDIT_KINDS.has(tool.kind ?? ''),
    parseModels: codexAcpModels,
    readHarnessOptions: (options) => ({ mcpServers: options.codex?.mcpServers, dynamicTools: options.codex?.dynamicTools }),
    elicitation: { parse: parseCodexElicitation, buildReply: buildCodexElicitationReply },
    usage: { contextUsage: acpContextUsage, turnTokens: acpTurnTokens },
  };
}
