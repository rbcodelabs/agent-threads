/**
 * OpenCode over the Agent Client Protocol (`opencode acp`), as a thin profile on the generic `AcpSession`.
 *
 * SPIKE (Workstream C): this is an opt-in alternative to the HTTP/SSE `OpenCodeSession` (still the default). It is
 * selected only by the hidden `openCodeTransport: 'acp'` setting (see `createHarnessSession`). Everything shared with
 * other ACP agents (handshake, turns, permissions, usage, relaunch) lives in `AcpSession`; this file only carries what
 * is OpenCode-specific. Verified against `opencode` 2.0.32 by probing `initialize` / `session/new` / `session/set_mode`
 * / `session/set_config_option` / `session/set_model`; no prompt turn was recorded against a live model (see GAPS).
 *
 * GAPS (OpenCode ACP vs the HTTP `OpenCodeSession`; each degrades gracefully, none throws):
 * - No `session/set_model`: it answers -32601. The model is changed through `session/set_config_option` (configId
 *   `model`) instead, and the catalog comes from `configOptions[category=model]`, not `models.availableModels`.
 * - No `modes` block in `session/new`: modes are a `configOptions` entry (`mode`: `build` | `plan`); `session/set_mode`
 *   does work and is used.
 * - Permissions: OpenCode decides what to ask by its own config; the plugin permission mode only changes the ACP agent
 *   (`plan` vs `build`) and how this adapter answers each `session/request_permission` by tool kind. There is no
 *   per-thread denylist in the agent itself; `AcpSession` refuses denied shell/edit kinds as defence in depth.
 * - Skills (`options.opencode.skillPaths`), per-thread agents/subagent definitions, `permission` config injection and the
 *   HTTP-only features of `OpenCodeSession` (todo list events, session revert/fork, share) are not mapped: ignored,
 *   never errored.
 * - Questions: the `question` tool works through `elicitation/create` forms (advertised in `clientCapabilities`); without
 *   that capability OpenCode fails the tool at once. Replies are keyed by the schema property name (`q0`), and the
 *   free-text answer by its `<key>_custom` sibling. Wrong keys read as "Unanswered".
 * - A rejected permission ends the whole OpenCode turn with `stopReason: cancelled` and the tool `failed`; `finishTurn`
 *   reports that as a normal end of turn unless the user interrupted. The rest of the agent's plan is lost, by design.
 * - `$/cancel_request` (agent notification on cancel during a pending permission) is ignored by `AcpClient`.
 * - Retry: `session_info_update` with `_meta['opencode/retry']` shows as a notification (once per attempt).
 *   `_meta['opencode/compaction']` is not surfaced.
 * - Host tools still ride the loopback MCP bridge from `OpenCodeHostTools.ts`, registered through ACP `mcpServers`
 *   (OpenCode advertises `mcpCapabilities.http`; it does not advertise `sse`). Whether OpenCode can reach host tools
 *   without that bridge is the spike's open question; the bridge is deliberately kept.
 * - Tool names: recorded tool calls carry `name` (`write`, `shell`), `title` and `kind`. Bridged host tools are assumed to
 *   be named `<server>_<tool>` (OpenCode's MCP naming); unconfirmed until a bridged call is recorded.
 * - Usage: `usage_update` / the prompt `usage` object are mapped if OpenCode sends them; none was recorded, so context
 *   gauges and token totals may be empty on this transport.
 * - Child-session updates (`_meta['opencode/child-session-updates']`) are not surfaced as subagent cards.
 *
 * Pure of Node built-ins besides what `AcpSession` already uses; desktop only at runtime like every ACP session.
 */
import { AcpSession } from './AcpSession';
import type { AcpAgentProfile, AcpModelInfo, AcpElicitationSupport } from './AcpAgentProfile';
import type { AcpLauncher } from './AcpClient';
import { ACP_EDIT_KINDS, acpDiffDetail, acpEditedPaths, defaultAcpToolSummary, type AcpToolCall } from './acpTools';
import { resolveAcpPermission } from './acpPermissions';
import { acpContextUsage, acpTurnTokens } from './acpUsage';
import { OPENCODE_HOST_TOOLS_SERVER } from './OpenCodeHostTools';
import type { HarnessPermissionMode } from './HarnessSession';
import type { SessionCallbacks } from './ClaudeSession';
import type { AskQuestion } from './types';

export const OPENCODE_ACP_INSTALL_HINT = 'Install OpenCode (https://opencode.ai) or set its path under Settings, OpenCode binary path.';

/** The OpenCode agent for a plugin permission mode: plan is the read-only agent, everything else is `build`. */
export function openCodeAcpModeFor(mode: HarnessPermissionMode): 'plan' | 'build' {
  return mode === 'plan' ? 'plan' : 'build';
}

/** One `configOptions` entry (ACP session config option of type select). */
interface AcpConfigOption { id?: string; category?: string; currentValue?: unknown; options?: Array<{ value?: unknown; name?: unknown; description?: unknown }> }

function configOptionOf(setup: any, category: string): AcpConfigOption | undefined {
  const list: AcpConfigOption[] = Array.isArray(setup?.configOptions) ? setup.configOptions : [];
  return list.find((option) => option?.category === category || option?.id === category);
}

/** Model catalog from `configOptions` (`session/new` / `session/load`); empty when the agent offers none. */
export function openCodeAcpModels(setup: any): AcpModelInfo[] {
  const option = configOptionOf(setup, 'model');
  return (option?.options ?? [])
    .filter((entry) => typeof entry?.value === 'string' && entry.value)
    .map((entry) => ({
      value: String(entry.value),
      displayName: String(entry.name ?? entry.value),
      description: typeof entry.description === 'string' ? entry.description : '',
    }));
}

/** Recorded `tool_call` frames carry `name` (OpenCode's tool id: `write`, `shell`), a `title` and an ACP `kind`. */
const KIND_TOOL_NAMES: Record<string, string> = {
  execute: 'Bash', read: 'Read', search: 'Grep', fetch: 'WebFetch', think: 'Think', edit: 'Edit', delete: 'Edit', move: 'Edit',
};
const NAME_TOOL_NAMES: Record<string, string> = {
  shell: 'Bash', bash: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', patch: 'Edit', grep: 'Grep', glob: 'Glob', list: 'Glob',
  webfetch: 'WebFetch', websearch: 'WebSearch', task: 'Agent', todowrite: 'TodoWrite', todoread: 'TodoWrite',
};
const HOST_PREFIX = `${OPENCODE_HOST_TOOLS_SERVER}_`;

function identity(tool: AcpToolCall): string {
  return (tool.name ?? tool.title ?? '').trim();
}

export function openCodeAcpToolName(tool: AcpToolCall): string {
  const id = identity(tool);
  if (id.startsWith(HOST_PREFIX)) return id.slice(HOST_PREFIX.length);
  const byTitle = NAME_TOOL_NAMES[id.toLowerCase()];
  if (byTitle) return byTitle;
  if (tool.kind && KIND_TOOL_NAMES[tool.kind]) return KIND_TOOL_NAMES[tool.kind];
  return id || 'tool';
}

export function openCodeAcpPermissionDetail(tool: AcpToolCall): string {
  const summary = defaultAcpToolSummary(tool);
  const diff = acpDiffDetail(tool.content);
  return diff ? `${summary}\n\n${diff}` : summary;
}

// ── Questions (`elicitation/create` forms) ────────────────────────────────

interface OpenCodeQuestionField {
  key: string;
  question: string;
  customKey?: string;
  options: Array<{ constValue: string; label: string; description: string }>;
  askQuestion: AskQuestion;
}

/**
 * Parse OpenCode's `question` tool form: each `qN` is a `oneOf` of `{const, title, description}` with an optional
 * free-text `qN_custom` sibling. Returns null (the session then declines) for anything else.
 */
export function parseOpenCodeElicitation(params: any): OpenCodeQuestionField[] | null {
  if (!params || typeof params !== 'object' || (params.mode !== undefined && params.mode !== 'form')) return null;
  const props = params.requestedSchema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const toolCallId = typeof params.toolCallId === 'string' && params.toolCallId ? params.toolCallId : undefined;
  const fields: OpenCodeQuestionField[] = [];
  for (const [key, prop] of Object.entries<any>(props)) {
    if (key.endsWith('_custom') && props[key.slice(0, -'_custom'.length)]) continue;
    if (!prop || typeof prop !== 'object') return null;
    const choices: any[] = prop.oneOf ?? prop.anyOf ?? [];
    const options = choices
      .filter((entry) => entry && entry.const !== undefined && entry.const !== null)
      .map((entry) => ({ constValue: String(entry.const), label: typeof entry.title === 'string' && entry.title.trim() ? entry.title : String(entry.const), description: typeof entry.description === 'string' ? entry.description : '' }));
    if (options.length === 0 && prop.type !== 'string') return null;
    const customKey = props[`${key}_custom`] ? `${key}_custom` : undefined;
    const question = [prop.title, prop.description].find((v) => typeof v === 'string' && v.trim())?.trim() ?? key;
    fields.push({
      key, question, customKey, options,
      askQuestion: {
        id: key, question, header: '',
        options: options.map(({ label, description }) => ({ label, description })),
        multiSelect: false,
        allowOther: options.length === 0 || Boolean(customKey),
        source: 'opencode',
        ...(toolCallId ? { requestItemId: toolCallId } : {}),
      } as AskQuestion,
    });
  }
  return fields.length > 0 ? fields : null;
}

/** Answers (keyed by question id or text) to the form reply; an empty answer set cancels. */
export function buildOpenCodeElicitationReply(fields: readonly OpenCodeQuestionField[], answers: Record<string, string>): Record<string, unknown> {
  if (!answers || Object.keys(answers).length === 0) return { action: 'cancel' };
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = (answers[field.key] ?? answers[field.question] ?? '').trim();
    if (!raw) continue;
    const match = field.options.find((option) => option.label === raw || option.constValue === raw);
    if (match) content[field.key] = match.constValue;
    else content[field.customKey ?? field.key] = raw;
  }
  return { action: 'accept', content };
}

const OPENCODE_ELICITATION: AcpElicitationSupport = { parse: (params) => parseOpenCodeElicitation(params)?.map((field) => field) as any, buildReply: (fields, answers) => buildOpenCodeElicitationReply(fields, answers) };

export const OPENCODE_ACP_PROFILE: AcpAgentProfile = {
  harness: 'opencode',
  label: 'OpenCode',
  rawEventPrefix: 'opencode-acp',
  installHint: OPENCODE_ACP_INSTALL_HINT,
  protocolVersion: 1,
  // OpenCode owns its tools and file access; no client fs, terminal or elicitation.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  compatibilityHint: ' The OpenCode ACP transport was verified against opencode 2.0.32; check `opencode --version`.',
  buildLaunchArgs: () => ['acp'],
  sessionModeFor: (mode) => openCodeAcpModeFor(mode),
  mapPermission: resolveAcpPermission,
  toolName: openCodeAcpToolName,
  toolSummary: defaultAcpToolSummary,
  editedPaths: (tool) => acpEditedPaths(tool),
  permissionDetail: openCodeAcpPermissionDetail,
  isEditTool: (tool) => ACP_EDIT_KINDS.has(tool.kind ?? '') || ['edit', 'write', 'patch'].includes(identity(tool).toLowerCase()),
  parseModels: openCodeAcpModels,
  hostBridgeServerName: OPENCODE_HOST_TOOLS_SERVER,
  hostBridgeToolPrefix: HOST_PREFIX,
  readHarnessOptions: (options) => ({ mcpServers: options.opencode?.mcpServers, dynamicTools: options.opencode?.dynamicTools }),
  elicitation: OPENCODE_ELICITATION,
  usage: { contextUsage: acpContextUsage, turnTokens: acpTurnTokens },
};

export class OpenCodeAcpSession extends AcpSession {
  private userInterrupted = false;
  private rejectedPermission = false;
  private lastRetryAttempt = 0;

  constructor(binaryPath: string, launcher?: AcpLauncher, startTimeoutMs?: number) {
    super(OPENCODE_ACP_PROFILE, binaryPath, launcher, startTimeoutMs);
  }

  protected override onTurnStarting(_callbacks: SessionCallbacks, _sessionId: string): void {
    this.userInterrupted = false;
    this.rejectedPermission = false;
    this.lastRetryAttempt = 0;
  }

  override async interrupt(): Promise<void> {
    this.userInterrupted = true;
    await super.interrupt();
  }

  /** Remember a refused permission: OpenCode answers it by cancelling the whole turn. */
  override async handlePermissionRequest(params: Parameters<AcpSession['handlePermissionRequest']>[0]): Promise<Record<string, unknown>> {
    const reply = await super.handlePermissionRequest(params);
    const outcome = reply.outcome as { outcome?: string; optionId?: string } | undefined;
    const rejectIds = (params?.options ?? []).filter((option) => option.kind?.startsWith('reject')).map((option) => option.optionId);
    if (outcome?.outcome === 'selected' && rejectIds.includes(outcome.optionId)) this.rejectedPermission = true;
    return reply;
  }

  /** A `cancelled` stop the user did not ask for, right after a refusal, is the refusal, not an interrupt. */
  protected override finishTurn(result: any): void {
    if (result?.stopReason === 'cancelled' && !this.userInterrupted && this.rejectedPermission) {
      super.finishTurn({ ...result, stopReason: 'end_turn' });
      return;
    }
    super.finishTurn(result);
  }

  /** Surface `opencode/retry` (provider errors being retried) once per attempt, then the base handling. */
  override handleSessionUpdate(params: Parameters<AcpSession['handleSessionUpdate']>[0]): void {
    const update = params?.update;
    const retry = update?.sessionUpdate === 'session_info_update' ? update?._meta?.['opencode/retry'] : undefined;
    const callbacks = this.options?.callbacks;
    if (retry && typeof retry === 'object' && callbacks && !this.closed && params?.sessionId === this.sessionId && !this.loading) {
      const attempt = Number(retry.attempt) || 0;
      if (attempt !== this.lastRetryAttempt) {
        this.lastRetryAttempt = attempt;
        const reason = typeof retry.error?.message === 'string' ? `: ${retry.error.message}` : '';
        callbacks.onNotification?.(`OpenCode is retrying the request (attempt ${attempt})${reason}`, 'medium');
      }
    }
    super.handleSessionUpdate(params);
  }

  /** OpenCode reports the current mode and model in `configOptions`, not `modes` / `models`; then the base logic applies. */
  protected override async applyInitialSettings(setup: any): Promise<void> {
    const options = this.options;
    if (!options || !this.sessionId) return;
    const currentMode = configOptionOf(setup, 'mode')?.currentValue;
    if (typeof currentMode === 'string') this.currentMode = currentMode;
    const modelOption = configOptionOf(setup, 'model');
    const currentModel = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
    if (!this.activeModel && currentModel) this.activeModel = currentModel;
    const wantedMode = this.profile.sessionModeFor(options.permissionMode ?? 'default', options.disallowedTools);
    if (wantedMode !== this.currentMode) await this.setAgentMode(wantedMode);
    if (options.model && options.model !== currentModel) {
      const offered = openCodeAcpModels(setup).map((model) => model.value);
      if (offered.length === 0 || offered.includes(options.model)) await this.setAgentModel(options.model);
      else console.warn(`[ClaudeThreads] OpenCode does not offer model "${options.model}"; using ${currentModel}.`);
    }
  }

  /** OpenCode answers `session/set_model` with method-not-found; the model is a session config option. */
  protected override async setAgentModel(modelId: string): Promise<void> {
    if (!this.client || !this.sessionId) return;
    try {
      await this.client.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: modelId }, 15_000);
      this.activeModel = modelId;
    } catch (error) {
      console.warn('[ClaudeThreads] Could not set OpenCode model:', error);
    }
  }

  /** Match the bridge prefix against `name`, falling back to `title` in case a version omits `name`. */
  protected override isBridgedHostTool(tool: AcpToolCall): boolean {
    return super.isBridgedHostTool({ ...tool, name: tool.name ?? tool.title });
  }
}
