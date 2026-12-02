/**
 * Antigravity harness adapter (Google's Antigravity CLI, `agy acp`).
 *
 * Each session launches its own `agy acp` child and drives it over the Agent Client Protocol (see AcpClient):
 * NDJSON JSON-RPC on stdio, protocol version 1. Verified against the real CLI 1.1.13–1.5.11 (ACP server 1.5.8–1.5.11);
 * frames recorded from it live in test/fixtures/antigravity and drive the fake agent the unit tests use.
 *
 * What the recording and binary inspection showed, and what this adapter does about it:
 * - Model catalog is dynamic (it differs between `agy models` and `session/new`): the menu comes from `session/new`,
 *   never a hard-coded list.
 * - Edits arrive as `tool_call` with `kind: edit` and `content: [{type: 'diff', path, oldText?, newText}]`. A
 *   permission request carries the same diff, so the approval card can show it before anything is written.
 * - Permissions are `session/request_permission` with `allow_once` / `reject_once` only. On `agy acp` 1.5.8/1.5.9
 *   permission prompts are forwarded ONLY for the parent session's active `session/prompt` turn; `1.5.11+` also forwards
 *   parent out-of-turn wakeup prompts (`outOfTurnCallbacks`), while child subagents still never forward over ACP.
 *   In `bypassPermissions` mode (when no edit/shell denylist applies), the adapter launches `agy acp
 *   --dangerously-skip-permissions` (respawning and resuming via `session/load` when toggled mid-session) so both parent
 *   and child subagents run unattended without 60s approval timeouts.
 * - Subagent progress and reactive wakeups: `agy acp` omits child `conversationId`s and resolves `session/prompt` before
 *   background subagents finish and wake the parent up. On `1.5.11+` (`sendOutOfTurnStepUpdates`), parent wakeup steps
 *   stream live over ACP while `transcript_full.jsonl` supplies subagent/background-task metadata and turn-completion
 *   boundaries; on `1.5.8`/`1.5.9`, `transcript_full.jsonl` drives both metadata and post-ACP wakeup text/tool cards.
 * - Structured agent questions (`ask_question`): `initialize` advertises `clientCapabilities.elicitation.form` so `agy acp`
 *   takes `askQuestionWithForm` (`elicitation/create` with `<key>` + `<key>_other` JSON-schema properties) instead of
 *   dumping numbered `[1]`/`[2]` bullets into chat (`askQuestionInChat`). The adapter pairs those fields into native
 *   `AskQuestion[]` cards (`callbacks.onAskUserQuestion`) and translates answers/cancellations back into ACP elicitation
 *   results.
 * - `session/cancel` is a notification; the in-flight `session/prompt` then resolves `stopReason: cancelled`.
 * - `session/load` REPLAYS history as ordinary updates BEFORE its response, and a bad session id does not error (it
 *   quietly creates a fresh session under that id). So replay is swallowed, and "zero replayed history" is the only
 *   signal a resume failed; the thread's transcript is then prepended to the first prompt (`resumeFallbackHistory`).
 * - Mode/model switching: `session/set_mode {modeId}` and `session/set_model {modelId}` (recorded).
 *
 * Desktop only: the child process and filesystem brain reader are loaded lazily, so importing this module is inert on
 * mobile.
 */
import type { AcpAgentProfile } from './AcpAgentProfile';
import { ACP_EDIT_KINDS, acpDiffDetail, acpEditedPaths, firstSummaryLine, type AcpToolCall } from './acpTools';
import { acpMcpServers } from './acpMcp';
import { resolveAcpPermission } from './acpPermissions';
import { acpContextUsage, acpTurnTokens } from './acpUsage';
import type { AgentHarness, AskQuestion, ImageAttachment, ToolCallRecord } from './types';
import { isEditDenied, isShellDenied } from './toolRestrictions';
import { AcpSession, type AcpInboundKind, type AcpTurnResetReason } from './AcpSession';
import type { SessionCallbacks } from './ClaudeSession';
import type {
  HarnessContextUsage,
  HarnessPermissionMode,
  HarnessSessionOptions,
} from './HarnessSession';
import type { AcpClient, AcpClientOptions, AcpLauncher } from './AcpClient';
import { OPENCODE_HOST_TOOLS_SERVER, OpenCodeHostToolsBridge } from './OpenCodeHostTools';
import { ANTIGRAVITY_EXECUTION_NOTE, ANTIGRAVITY_MCP_FALLBACK_NOTE, CALL_MCP_TOOL_NAME } from './antigravityMcpFallback';
import {
  BrainTranscriptReader,
  cleanBrainArgString,
  cleanBrainArgStringArray,
  describeSubagentSpawn,
  extractAntigravityThoughtSummary,
  extractBrainToolCallBgMeta,
  extractSubagentSpawnMeta,
  parseAntigravityBackgroundTask,
  parseAntigravityCreatedSubagent,
  parseAntigravityWakeupMessage,
  resolveDefaultAntigravityBrainDir,
  type AntigravityBrainOptions,
  type BrainTranscriptStep,
  type PendingBrainToolCallMeta,
  type PendingSubagentSpawnMeta,
  type TrackedSubagent,
} from './antigravityBrain';

export type { AntigravityBrainOptions } from './antigravityBrain';

/** The ACP server release this adapter was verified against (`agentInfo.version` of `agy acp`). */
export const ANTIGRAVITY_VERIFIED_VERSION = '1.5.11';
const HARNESS: AgentHarness = 'antigravity';
const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_BRAIN_POLL_MS = 250;
const DEFAULT_WAKEUP_GRACE_MS = 2500;
const DEFAULT_WAKEUP_TOOL_STALL_MS = 2500;
const DEFAULT_WAKEUP_CANCEL_SETTLE_MS = 150;
const DEFAULT_OUT_OF_TURN_TEXT_DRAIN_MS = 150;
const DEFAULT_OUT_OF_TURN_NO_BRAIN_IDLE_MS = 300;
const INTERNAL_ORCHESTRATION_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'manage_task',
  'schedule',
  'run_workflow',
  'swarm',
]);
export const ANTIGRAVITY_INSTALL_HINT = 'Install the Antigravity CLI (agy) and sign in once with it, or set its path under Settings, Antigravity binary path.';

// ── Pure mapping helpers (unit tested) ─────────────────────────────────────

/** Map the plugin permission mode onto one Antigravity permission request (by ACP tool kind). */
export const resolveAntigravityPermission = resolveAcpPermission;

/**
 * The Antigravity mode to put the session in. Only `plan` and the user's explicit `acceptEdits`/`auto` choices change
 * what agy asks; the adapter still decides every request that reaches it. When a denylist forbids edits or the shell,
 * the session stays in `default` (or `plan`) so agy can never auto-approve past the adapter's refusal.
 */
export function antigravityModeForPermission(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): 'default' | 'accept-edits' | 'auto' | 'plan' {
  if (mode === 'plan') return 'plan';
  if (isEditDenied(disallowedTools) || isShellDenied(disallowedTools)) return 'default';
  switch (mode) {
    case 'acceptEdits': return 'accept-edits';
    case 'auto':
    case 'bypassPermissions': return 'auto';
    default: return 'default';
  }
}

/**
 * Whether `agy acp` should launch with `--dangerously-skip-permissions`.
 *
 * `agy acp` 1.5.8/1.5.9 does not forward subagent permission prompts over ACP, and ACP `auto` mode still prompts on
 * external paths and unsandboxed commands (causing 60s subagent timeouts). Passing `--dangerously-skip-permissions`
 * enables `always-proceed` + non-workspace access across parent and child subagents. When a per-thread denylist blocks
 * edits or shell execution, this stays `false` so `agy` still asks `ACPServer` and `handlePermissionRequest` refuses.
 */
export function antigravityShouldSkipPermissions(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): boolean {
  return (mode === 'bypassPermissions' || mode === 'auto') && !isEditDenied(disallowedTools) && !isShellDenied(disallowedTools);
}

/** CLI argv passed to `agy` for a given permission mode and tool denylist. */
export function antigravityCliArgs(mode: HarnessPermissionMode, disallowedTools?: readonly string[]): string[] {
  return antigravityShouldSkipPermissions(mode, disallowedTools)
    ? ['acp', '--dangerously-skip-permissions']
    : ['acp'];
}

/**
 * Whether `agentInfo.version` natively streams out-of-turn reactive wakeups over ACP (`sendOutOfTurnStepUpdates` /
 * `outOfTurnCallbacks`, introduced in `agy acp` 1.5.11). Older servers (1.5.8 / 1.5.9) run post-ACP wakeups silently on
 * disk and require `syncParentPostAcp` to synthesize text/tool updates and recover stalled permission prompts.
 */
export function antigravitySupportsOutOfTurnAcp(version: string | undefined): boolean {
  if (typeof version !== 'string') return false;
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major !== 1) return major > 1;
  if (minor !== 5) return minor > 5;
  return patch >= 11;
}

/** Antigravity tool names/kinds mapped to the plugin's display names (drives tool icons in `toolNameUtils.ts`). */
const KIND_TOOL_NAMES: Record<string, string> = {
  execute: 'Bash', read: 'Read', search: 'Grep', fetch: 'WebFetch', think: 'Think', delete: 'Edit', move: 'Edit',
};
const NAME_TOOL_NAMES: Record<string, string> = {
  write_file: 'Write',
  edit_file: 'Edit',
  read_file: 'Read',
  view_file_outline: 'Read',
  view_code_item: 'Read',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  run_command: 'Bash',
  invoke_subagent: 'Agent',
  run_workflow: 'Workflow',
  search_web: 'WebSearch',
  ask_question: 'AskUserQuestion',
  schedule: 'ScheduleWakeup',
  list_resources: 'ListMcpResources',
  read_resource: 'ReadMcpResource',
};

const CALL_MCP_TOOL_ACP_NAME = `mcp_${OPENCODE_HOST_TOOLS_SERVER}_${CALL_MCP_TOOL_NAME}`;

export function antigravityToolName(
  name: string | undefined,
  kind: string | undefined,
  rawInput?: Record<string, unknown>,
): string {
  if (name === CALL_MCP_TOOL_ACP_NAME && typeof rawInput?.tool === 'string' && rawInput.tool.trim()) {
    const targetTool = rawInput.tool.trim();
    const server = typeof rawInput.server === 'string' && rawInput.server.trim()
      ? rawInput.server.trim()
      : OPENCODE_HOST_TOOLS_SERVER;
    return server === OPENCODE_HOST_TOOLS_SERVER ? targetTool : `mcp_${server}_${targetTool}`;
  }
  if (name && NAME_TOOL_NAMES[name]) return NAME_TOOL_NAMES[name];
  if (kind && KIND_TOOL_NAMES[kind]) return KIND_TOOL_NAMES[kind];
  if (kind === 'edit') return 'Edit';
  // MCP tools surface as `mcp_<server>_<tool>` (recorded from agy 1.1.13); show the bare host-tool name.
  const hostPrefix = `mcp_${OPENCODE_HOST_TOOLS_SERVER}_`;
  if (name?.startsWith(hostPrefix)) return name.slice(hostPrefix.length);
  return name || 'tool';
}

export type { AcpToolCall };

/** One-line card summary: the command for a shell call, the file for an edit, else the agent's own title. */
export function antigravityToolSummary(tool: AcpToolCall): string {
  const input = tool.rawInput ?? tool.args ?? {};
  const command = input.CommandLine ?? input.command;
  // An MCP tool's title is "Run mcp_<server>_<tool>"; agy's own one-line description of the call reads better.
  if (tool.name?.startsWith('mcp_') && typeof input.toolSummary === 'string' && input.toolSummary.trim()) return input.toolSummary.trim();
  if (tool.name === CALL_MCP_TOOL_ACP_NAME) {
    const server = typeof input.server === 'string' && input.server.trim() ? input.server.trim() : OPENCODE_HOST_TOOLS_SERVER;
    return typeof input.tool === 'string' && input.tool.trim()
      ? `${server}/${input.tool.trim()}`
      : `list tools (${server})`;
  }
  if ((tool.kind === 'execute' || tool.name === 'run_command') && typeof command === 'string' && command.trim()) {
    return command.trim().split('\n')[0].slice(0, 200);
  }
  switch (tool.name) {
    case 'invoke_subagent':
      return firstSummaryLine(input.Role) ?? firstSummaryLine(input.TypeName) ?? firstSummaryLine(input.Prompt) ?? 'Subagent';
    case 'define_subagent': {
      const name = firstSummaryLine(input.Name, 80);
      return name ? `Define subagent: ${name}` : 'Define subagent';
    }
    case 'manage_subagents': {
      const action = firstSummaryLine(input.Action, 40);
      return action ? `Subagents: ${action}` : 'Manage subagents';
    }
    case 'send_message': {
      const recipient = firstSummaryLine(input.Recipient, 48);
      return recipient ? `Message to ${recipient}` : 'Send message';
    }
    case 'swarm': {
      const action = firstSummaryLine(input.action, 40);
      const name = firstSummaryLine(input.name, 60);
      return action ? `Swarm: ${action}${name ? ` (${name})` : ''}` : 'Swarm';
    }
    case 'run_workflow':
      return firstSummaryLine(input.Description) ?? firstSummaryLine(input.ScriptPath) ?? 'Run workflow';
    case 'schedule':
      return firstSummaryLine(input.Prompt) ?? firstSummaryLine(input.CronExpression) ?? 'Schedule';
    case 'manage_task': {
      const action = firstSummaryLine(input.Action, 40);
      const taskId = firstSummaryLine(input.TaskId, 60);
      return action ? `Task: ${action}${taskId ? ` (${taskId})` : ''}` : 'Manage task';
    }
    case 'search_web':
      return firstSummaryLine(input.query) ?? 'Web search';
    case 'ask_question': {
      const firstQuestion = Array.isArray(input.questions) ? (input.questions[0] as Record<string, unknown> | undefined)?.question : undefined;
      return firstSummaryLine(firstQuestion) ?? 'Ask user';
    }
    default:
      break;
  }
  const file = tool.locations?.find((location) => typeof location.path === 'string' && location.path)?.path
    ?? firstSummaryLine(input.Path ?? input.TargetFile ?? input.DirectoryPath);
  if ((ACP_EDIT_KINDS.has(tool.kind ?? '') || tool.name === 'write_file' || tool.name === 'edit_file' || tool.name === 'read_file') && file) return file;
  if (tool.name === 'grep_search') return firstSummaryLine(input.Query) ?? file ?? 'grep_search';
  if (tool.name === 'find_by_name') return firstSummaryLine(input.Pattern ?? input.SearchDirectory) ?? file ?? 'find_by_name';
  if (tool.name === 'list_dir' && file) return file;
  if (tool.title?.trim()) return tool.title.trim();
  return file ?? tool.name ?? 'tool';
}

/** Every file path a tool call touches, from its diffs first, locations second, and `Path` argument third. */
export function antigravityEditedPaths(tool: AcpToolCall): string[] {
  return acpEditedPaths(tool, (call) => {
    if (call.name !== 'write_file' && call.name !== 'edit_file') return undefined;
    const rawPath = (call.rawInput ?? call.args)?.Path;
    return typeof rawPath === 'string' ? rawPath : undefined;
  });
}

/** Plain-text rendering of ACP diff content for the approval card. A missing `oldText` means a new file. */
export const antigravityDiffDetail = acpDiffDetail;

/** What the approval card shows: the command, or the file, plus the diff when there is one. */
export function antigravityPermissionDetail(tool: AcpToolCall): string {
  const summary = antigravityToolSummary(tool);
  const diff = antigravityDiffDetail(tool.content);
  return diff ? `${summary}\n\n${diff}` : summary;
}

/** Convert neutral MCP servers to the ACP `mcpServers` shape (name/value lists, not maps). */
export const antigravityMcpServers = acpMcpServers;

export interface AntigravityModelInfo { value: string; displayName: string; description: string }

/** `session/new` and `session/load` carry the live catalog in `models.availableModels`. */
export function antigravityModels(result: any): AntigravityModelInfo[] {
  const tier = result?._meta?.antigravity?.tier?.name;
  const models: any[] = Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [];
  return models
    .filter((model) => typeof model?.modelId === 'string' && model.modelId)
    .map((model) => ({ value: String(model.modelId), displayName: String(model.name ?? model.modelId), description: typeof tier === 'string' ? tier : '' }));
}

/** `usage_update {used, size}` to the shared /context snapshot. */
export const antigravityContextUsage = acpContextUsage;

/** The `usage` object that ends a `session/prompt`. */
export const antigravityTurnTokens = acpTurnTokens;

/** Streaming chunks are covered by the finished message; logging each would bloat the raw log. */
const UNLOGGED_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'usage_update', 'user_message_chunk', 'available_commands_update']);
/** Updates that are part of the conversation history replayed by `session/load`. */
const HISTORY_UPDATES = new Set(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);

export interface AntigravityElicitationOption {
  constValue: string;
  label: string;
  description: string;
}

export interface AntigravityParsedQuestionField {
  id: string;
  question: string;
  multiSelect: boolean;
  options: AntigravityElicitationOption[];
  otherKey?: string;
  allowOther: boolean;
  askQuestion: AskQuestion;
}

export interface AntigravityElicitationParams {
  sessionId?: string;
  toolCallId?: string;
  elicitationId?: string;
  mode?: string;
  message?: string;
  requestedSchema?: Record<string, any>;
}

function extractSchemaChoices(entries: unknown): AntigravityElicitationOption[] {
  if (!Array.isArray(entries)) return [];
  const options: AntigravityElicitationOption[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string' && entry) {
      options.push({ constValue: entry, label: entry, description: '' });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if (obj.const === undefined || obj.const === null) continue;
    const constValue = String(obj.const);
    const label = typeof obj.title === 'string' && obj.title.trim() ? obj.title : constValue;
    const description = typeof obj.description === 'string' ? obj.description : '';
    options.push({ constValue, label, description });
  }
  return options;
}

function propHasSelectableChoices(prop: Record<string, any> | undefined): boolean {
  if (!prop || typeof prop !== 'object') return false;
  if (prop.type === 'array') {
    const items = prop.items;
    return Array.isArray(items?.anyOf) || Array.isArray(items?.oneOf) || Array.isArray(items?.enum);
  }
  return Array.isArray(prop.oneOf) || Array.isArray(prop.anyOf) || Array.isArray(prop.enum);
}

/**
 * Parse an ACP `elicitation/create` form request (`agy acp`'s `ask_question` schema) into `AskQuestion` descriptors.
 * Returns `null` when the request is not a supported form elicitation (e.g. `mode: "url"` or non-question JSON types).
 */
export function parseAntigravityElicitation(
  params: AntigravityElicitationParams | undefined,
): AntigravityParsedQuestionField[] | null {
  if (!params || typeof params !== 'object') return null;
  if (params.mode !== undefined && params.mode !== 'form') return null;
  const props = params.requestedSchema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;

  const propEntries = Object.entries(props as Record<string, any>);
  if (propEntries.length === 0) return null;

  // `agy acp` emits `<key>` (choices) paired with `<key>_other` (`type: "string"`, title `"Other"`).
  const consumedOtherKeys = new Set<string>();
  const pairedOtherForKey = new Map<string, string>();
  for (const [key, prop] of propEntries) {
    if (!propHasSelectableChoices(prop)) continue;
    const candidateOther = `${key}_other`;
    const otherProp = (props as Record<string, any>)[candidateOther];
    if (otherProp && typeof otherProp === 'object' && otherProp.type === 'string') {
      consumedOtherKeys.add(candidateOther);
      pairedOtherForKey.set(key, candidateOther);
    }
  }

  const toolCallId = typeof params.toolCallId === 'string' && params.toolCallId ? params.toolCallId : undefined;
  const fields: AntigravityParsedQuestionField[] = [];
  for (const [key, prop] of propEntries) {
    if (consumedOtherKeys.has(key)) continue;
    if (!prop || typeof prop !== 'object') return null;
    const multiSelect = prop.type === 'array';
    const options = multiSelect
      ? extractSchemaChoices(prop.items?.anyOf ?? prop.items?.oneOf ?? prop.items?.enum)
      : extractSchemaChoices(prop.oneOf ?? prop.anyOf ?? prop.enum);

    if (options.length === 0 && prop.type !== 'string') {
      // Unsupported primitive (e.g. boolean/number/object from a generic MCP form) — decline rather than mis-typing.
      return null;
    }

    const otherKey = pairedOtherForKey.get(key);
    const allowOther = options.length === 0 ? true : Boolean(otherKey);
    const question = typeof prop.title === 'string' && prop.title.trim()
      ? prop.title.trim()
      : typeof prop.description === 'string' && prop.description.trim()
        ? prop.description.trim()
        : key;

    fields.push({
      id: key,
      question,
      multiSelect,
      options,
      otherKey,
      allowOther,
      askQuestion: {
        id: key,
        question,
        header: '',
        options: options.map(({ label, description }) => ({ label, description })),
        multiSelect,
        allowOther,
        source: HARNESS,
        ...(toolCallId ? { requestItemId: toolCallId } : {}),
      },
    });
  }

  return fields.length > 0 ? fields : null;
}

/**
 * Decompose `QuestionForm`'s comma-joined multi-select string back into ordered option `const` values plus an optional
 * trailing write-in string, without corrupting option labels that themselves contain commas.
 */
function matchMultiSelectAnswer(
  idx: number,
  remaining: string | null,
  options: readonly AntigravityElicitationOption[],
  chosenConsts: string[],
  allowTrailingOther: boolean,
): { consts: string[]; writeIn?: string } | null {
  if (remaining === null) return { consts: chosenConsts };
  if (idx === options.length) {
    if (allowTrailingOther && remaining.trim().length > 0) {
      return { consts: chosenConsts, writeIn: remaining.trim() };
    }
    return null;
  }
  const opt = options[idx];
  if (remaining === opt.label) {
    return matchMultiSelectAnswer(options.length, null, options, [...chosenConsts, opt.constValue], allowTrailingOther);
  }
  if (remaining.startsWith(`${opt.label},`)) {
    const rest = remaining.slice(opt.label.length + 1);
    const withOpt = matchMultiSelectAnswer(idx + 1, rest, options, [...chosenConsts, opt.constValue], allowTrailingOther);
    if (withOpt) return withOpt;
  }
  return matchMultiSelectAnswer(idx + 1, remaining, options, chosenConsts, allowTrailingOther);
}

/**
 * Build the ACP `CreateElicitationResult` (`{ action: 'accept', content }` or `{ action: 'cancel' }`) from the answers
 * map returned by `callbacks.onAskUserQuestion`.
 *
 * `ThreadManager` resolves `{}` (zero keys) when a prompt is aborted by generation fence or interrupt, whereas
 * `QuestionForm.collect()` always populates a key per question (even when left blank).
 */
export function buildAntigravityElicitationReply(
  fields: readonly AntigravityParsedQuestionField[],
  answers: Record<string, string>,
): Record<string, unknown> {
  if (!answers || Object.keys(answers).length === 0) return { action: 'cancel' };
  const content: Record<string, unknown> = {};

  for (const field of fields) {
    const raw = answers[field.id] ?? answers[field.question] ?? '';
    if (!raw || !raw.trim()) continue;

    if (field.options.length === 0) {
      content[field.id] = raw.trim();
      continue;
    }

    if (!field.multiSelect) {
      const exact = field.options.find((opt) => opt.label === raw || opt.label === raw.trim());
      if (exact) {
        content[field.id] = exact.constValue;
      } else if (field.otherKey) {
        content[field.otherKey] = raw.trim();
      }
      continue;
    }

    // Pass 1 prefers a 100% option-only match so an option containing a comma is never split into prefix + Other.
    const parsed = matchMultiSelectAnswer(0, raw, field.options, [], false)
      ?? (field.allowOther ? matchMultiSelectAnswer(0, raw, field.options, [], true) : null);
    if (!parsed) continue;
    if (parsed.consts.length > 0) content[field.id] = parsed.consts;
    if (parsed.writeIn && field.otherKey) content[field.otherKey] = parsed.writeIn;
  }

  return { action: 'accept', content };
}

// ── Profile ────────────────────────────────────────────────────────────────

/** Everything Antigravity-specific that the generic `AcpSession` plumbing needs. */
export const ANTIGRAVITY_PROFILE: AcpAgentProfile = {
  harness: HARNESS,
  label: 'Antigravity',
  rawEventPrefix: 'antigravity',
  installHint: ANTIGRAVITY_INSTALL_HINT,
  protocolVersion: ACP_PROTOCOL_VERSION,
  // agy owns its tools and file access; advertise form elicitation so `ask_question` uses `elicitation/create`
  // instead of falling back to plain-text `[1]`/`[2]` bullets in chat.
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
  },
  compatibilityHint: ` The plugin is verified against the Antigravity ACP server ${ANTIGRAVITY_VERIFIED_VERSION}; check \`agy --version\` and update the plugin or agy if they differ.`,
  buildLaunchArgs: antigravityCliArgs,
  sessionModeFor: antigravityModeForPermission,
  mapPermission: resolveAntigravityPermission,
  toolName: (tool) => antigravityToolName(tool.name, tool.kind, tool.rawInput ?? tool.args),
  toolSummary: antigravityToolSummary,
  editedPaths: antigravityEditedPaths,
  permissionDetail: antigravityPermissionDetail,
  isEditTool: (tool) => ACP_EDIT_KINDS.has(tool.kind ?? '') || tool.name === 'write_file' || tool.name === 'edit_file',
  parseModels: antigravityModels,
  systemPromptNotes: ({ hasHostBridge }) => (hasHostBridge ? `${ANTIGRAVITY_MCP_FALLBACK_NOTE}\n\n${ANTIGRAVITY_EXECUTION_NOTE}` : undefined),
  hostBridgeServerName: OPENCODE_HOST_TOOLS_SERVER,
  hostBridgeToolPrefix: `mcp_${OPENCODE_HOST_TOOLS_SERVER}_`,
  hostBridgeDispatcherTool: CALL_MCP_TOOL_NAME,
  readHarnessOptions: (options) => ({ mcpServers: options.antigravity?.mcpServers, dynamicTools: options.antigravity?.dynamicTools }),
  elicitation: { parse: parseAntigravityElicitation, buildReply: buildAntigravityElicitationReply },
};

// ── Session ────────────────────────────────────────────────────────────────

export type AntigravityClientFactory = (options: AcpClientOptions) => AcpClient;

/**
 * `agy acp` on top of the generic `AcpSession`: everything here is Antigravity's brain-transcript machinery (subagent
 * progress, background tasks, post-ACP wakeups on 1.5.8/1.5.9 and native out-of-turn streaming on 1.5.11+), expressed as
 * overrides of the base's hooks.
 */
export class AntigravitySession extends AcpSession {
  private acpTurnBrainEnded = false;

  // Brain transcript tracking for subagent progress and post-ACP parent reactive wakeups
  private brainReader: BrainTranscriptReader | null = null;
  private parentPendingSpawns: PendingSubagentSpawnMeta[] = [];
  private parentPendingToolCalls: PendingBrainToolCallMeta[] = [];
  private subagents = new Map<string, TrackedSubagent>();
  private activeBgTaskIds = new Set<string>();
  private pendingWakeups = 0;
  private wakeupGraceDeadlineMs = 0;
  private wakeupErrorDeadlineMs = 0;
  private parentWakeupInFlight = false;
  private wakeupPendingTools: Array<{ callId: string; tool: AcpToolCall; startedAt: number }> = [];
  private bridgeCallsInFlight = 0;
  private wakeupToolStallDeadlineMs = 0;
  private promotingWakeup = false;
  private outOfTurnAcpSupported = false;
  private sawOutOfTurnPostToolText = false;
  private pendingOutOfTurnFinalTexts: string[] = [];
  private outOfTurnFinalTextDeadlineMs = 0;
  private outOfTurnToolDrainDeadlineMs = 0;
  private outOfTurnNoBrainIdleDeadlineMs = 0;
  private unconfirmedOutOfTurnWakeup = false;
  private unconfirmedOutOfTurnWakeupDeadlineMs = 0;
  private outOfTurnDrainTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * `launcher` replaces process spawning (tests); `startTimeoutMs` bounds the handshake and session setup, which on a
   * cold start of the real agent exceeds 20s; `brainOptions` overrides the local brain log directory/cadence in tests.
   */
  constructor(
    binaryPath: string,
    launcher?: AcpLauncher,
    startTimeoutMs?: number,
    private brainOptions?: AntigravityBrainOptions,
  ) {
    super(ANTIGRAVITY_PROFILE, binaryPath, launcher, startTimeoutMs);
  }

  /** Whether the running child was launched with `--dangerously-skip-permissions` (changes how wakeups can prompt). */
  private spawnedWithSkipPermissionsFlag(): boolean {
    return this.spawnedLaunchKey.split('\0').includes('--dangerously-skip-permissions');
  }

  // ── AcpSession hooks ─────────────────────────────────────────────────────

  protected override createStartState(): void {
    this.bridgeCallsInFlight = 0;
    this.outOfTurnAcpSupported = false;
    this.subagents.clear();
    this.activeBgTaskIds.clear();
    const brainDir = this.brainOptions?.brainDir ?? resolveDefaultAntigravityBrainDir(this.resolvedEnv);
    this.brainReader = new BrainTranscriptReader(brainDir, this.brainOptions?.pollIntervalMs ?? DEFAULT_BRAIN_POLL_MS);
  }

  protected override async wrapHostToolInvoke<T>(run: () => Promise<T>): Promise<T> {
    this.bridgeCallsInFlight++;
    try {
      return await run();
    } finally {
      this.bridgeCallsInFlight = Math.max(0, this.bridgeCallsInFlight - 1);
      this.refreshWakeupToolStallDeadline();
    }
  }

  protected override onInitialized(init: any): void {
    this.outOfTurnAcpSupported = antigravitySupportsOutOfTurnAcp(init?.agentInfo?.version);
  }

  protected override onSessionEstablished(sessionId: string): void {
    if (this.brainReader && this.brainReader.getLastStepIndex(sessionId) < 0) {
      const existingMax = this.brainReader.peekMaxStepIndex(sessionId);
      if (existingMax >= 0) this.brainReader.setBaselineStepIndex(sessionId, existingMax);
    }
  }

  protected override onTurnStarting(callbacks: SessionCallbacks, sessionId: string): void {
    this.acpTurnBrainEnded = false;
    // Snapshot the brain transcript's pre-turn step index on the session's first turn so prior history is never replayed;
    // on subsequent turns, flush any late post-ACP wakeups or subagent steps that landed while idle between turns.
    if (this.brainReader) {
      if (this.brainReader.getLastStepIndex(sessionId) < 0) {
        const existingMax = this.brainReader.peekMaxStepIndex(sessionId);
        if (existingMax >= 0) this.brainReader.setBaselineStepIndex(sessionId, existingMax);
      } else {
        this.syncSubagentTranscripts(callbacks);
        this.syncParentPostAcp(callbacks, true);
        this.syncSubagentTranscripts(callbacks);
        if (this.wakeupPendingTools.length > 0) this.settleWakeupTools(callbacks, 'success');
        this.flushText(callbacks);
      }
    }
  }

  protected override onTurnReset(reason: AcpTurnResetReason): void {
    if (reason === 'start') {
      this.parentPendingSpawns = [];
      this.parentPendingToolCalls = [];
      this.parentWakeupInFlight = false;
      this.wakeupErrorDeadlineMs = 0;
      this.wakeupPendingTools = [];
      this.wakeupToolStallDeadlineMs = 0;
      this.promotingWakeup = false;
      this.sawOutOfTurnPostToolText = false;
      this.pendingOutOfTurnFinalTexts = [];
      this.outOfTurnFinalTextDeadlineMs = 0;
      this.outOfTurnToolDrainDeadlineMs = 0;
      this.outOfTurnNoBrainIdleDeadlineMs = 0;
      this.unconfirmedOutOfTurnWakeup = false;
      this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
      this.clearOutOfTurnDrainTimer();
      const sessionId = this.sessionId;
      if (this.brainReader && sessionId) {
        this.brainReader.startPolling(() => this.onBrainTick());
        this.brainReader.watchConversation(sessionId, () => this.onBrainTick());
      }
      return;
    }
    if (reason === 'end') {
      this.acpTurnBrainEnded = false;
      this.parentPendingSpawns = [];
      this.parentPendingToolCalls = [];
    }
    this.pendingWakeups = 0;
    this.wakeupGraceDeadlineMs = 0;
    this.wakeupErrorDeadlineMs = 0;
    this.parentWakeupInFlight = false;
    this.wakeupPendingTools = [];
    this.wakeupToolStallDeadlineMs = 0;
    this.promotingWakeup = false;
    this.sawOutOfTurnPostToolText = false;
    this.pendingOutOfTurnFinalTexts = [];
    this.outOfTurnFinalTextDeadlineMs = 0;
    this.outOfTurnToolDrainDeadlineMs = 0;
    this.outOfTurnNoBrainIdleDeadlineMs = 0;
    this.unconfirmedOutOfTurnWakeup = false;
    this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
    this.clearOutOfTurnDrainTimer();
    this.brainReader?.stopWatching();
  }

  protected override beforeInbound(kind: AcpInboundKind, context: { callbacks: SessionCallbacks; text?: string; tool?: AcpToolCall }): 'skip' | 'continue' {
    const { callbacks } = context;
    switch (kind) {
      case 'message_chunk': {
        const text = context.text ?? '';
        if (!this.acpPromptInFlight && !this.turnText.trim() && text.trim().length === 0) return 'skip';
        if (!this.acpPromptInFlight && this.pendingOutOfTurnFinalTexts.length > 0 && text.trim().length > 0) {
          const expected = this.pendingOutOfTurnFinalTexts[0];
          const preview = this.pendingTools.length > 0 ? text : this.turnText + text;
          const previewTrimStart = preview.trimStart();
          const expectedTrimStart = expected.trimStart();
          const isPrefixCompatible =
            expectedTrimStart.startsWith(previewTrimStart) ||
            preview.trim() === expected.trim();
          if (!isPrefixCompatible) {
            this.flushPendingOutOfTurnFinalTexts(callbacks);
          }
        }
        if (text.trim().length > 0) this.beginOutOfTurnWakeupIfIdle();
        return 'continue';
      }
      case 'thought_chunk':
      case 'tool_call':
        if (!this.acpPromptInFlight && this.pendingOutOfTurnFinalTexts.length > 0) {
          this.flushPendingOutOfTurnFinalTexts(callbacks);
        }
        this.beginOutOfTurnWakeupIfIdle();
        return 'continue';
      case 'tool_call_update': {
        const updateCallId = String(context.tool?.toolCallId ?? '');
        if (!this.acpPromptInFlight && !this.loading && (!updateCallId || !this.announcedTools.has(updateCallId))) {
          this.outOfTurnAcpSupported = true;
        }
        return 'continue';
      }
      case 'permission_request':
      case 'elicitation':
        if (!this.acpPromptInFlight && this.pendingOutOfTurnFinalTexts.length > 0) {
          this.flushPendingOutOfTurnFinalTexts(callbacks);
        }
        this.beginOutOfTurnWakeupIfIdle();
        this.wakeupErrorDeadlineMs = 0;
        return 'continue';
    }
  }

  protected override afterMessageChunk(_text: string, callbacks: SessionCallbacks): void {
    this.wakeupErrorDeadlineMs = 0;
    if (this.acpPromptInFlight) return;
    if (this.turnText.trim().length > 0) this.sawOutOfTurnPostToolText = true;
    if (this.pendingOutOfTurnFinalTexts.length > 0) {
      const expected = this.pendingOutOfTurnFinalTexts[0];
      const drainMs = this.brainOptions?.outOfTurnTextDrainMs ?? DEFAULT_OUT_OF_TURN_TEXT_DRAIN_MS;
      if (this.turnText.trim().length >= expected.trim().length) {
        this.pendingOutOfTurnFinalTexts.shift();
        this.sawOutOfTurnPostToolText = false;
        this.flushText(callbacks);
        this.outOfTurnFinalTextDeadlineMs = this.pendingOutOfTurnFinalTexts.length > 0 ? Date.now() + drainMs : 0;
      } else {
        this.outOfTurnFinalTextDeadlineMs = Date.now() + drainMs;
      }
    }
    this.refreshOutOfTurnIdleDeadlines();
    this.syncOutOfTurnTimer();
    if (!this.parentWakeupInFlight && this.pendingOutOfTurnFinalTexts.length === 0) {
      // Defer until `AcpClient.receive()` finishes synchronously dispatching all lines in the current stdout chunk.
      queueMicrotask(() => this.onBrainTick());
    }
  }

  protected override afterThoughtChunk(): void {
    this.wakeupErrorDeadlineMs = 0;
    if (!this.acpPromptInFlight) this.refreshOutOfTurnIdleDeadlines();
  }

  protected override thoughtSummary(thought: string): string | undefined {
    return extractAntigravityThoughtSummary(thought);
  }

  protected override onToolAnnounced(_callId: string, isNew: boolean): void {
    this.wakeupErrorDeadlineMs = 0;
    if (isNew && !this.acpPromptInFlight) {
      const callbacks = this.options?.callbacks;
      if (callbacks && this.pendingOutOfTurnFinalTexts.length > 0) {
        this.flushPendingOutOfTurnFinalTexts(callbacks);
      }
      this.sawOutOfTurnPostToolText = false;
    }
  }

  protected override onToolSettled(tool: AcpToolCall, settledNow: boolean): void {
    if (settledNow) {
      if (this.outOfTurnToolDrainDeadlineMs > 0 && this.allAnnouncedToolsSettled()) {
        this.outOfTurnToolDrainDeadlineMs = 0;
        this.syncOutOfTurnTimer();
        queueMicrotask(() => this.onBrainTick());
      } else if (tool.status === 'completed' && (tool.name === 'invoke_subagent' || tool.name === 'schedule' || tool.name === 'run_command' || tool.name === 'manage_subagents' || tool.name === 'send_message')) {
        // Defer until `AcpClient.receive()` finishes synchronously dispatching all lines in the current stdout chunk.
        queueMicrotask(() => this.onBrainTick());
      }
    }
    if (!this.acpPromptInFlight) this.refreshOutOfTurnIdleDeadlines();
  }

  protected override onPendingInteractionChanged(): void {
    this.refreshWakeupToolStallDeadline();
    this.refreshOutOfTurnIdleDeadlines();
  }

  protected override beforePromptFlush(callbacks: SessionCallbacks): void {
    // Catch up synchronously to the end of the ACP turn in `<brainDir>/<sessionId>` BEFORE transitioning out of
    // `acpPromptInFlight`, so any subagent or background task created during the turn is registered without duplicating
    // the ACP turn's own streamed text/tools.
    this.syncParentDuringAcp(callbacks);
    this.syncSubagentTranscripts(callbacks);
  }

  protected override onPromptResolved(_result: any, callbacks: SessionCallbacks): { holdOpen: boolean } {
    const sessionId = this.sessionId ?? '';
    if (this.pendingWakeups > 0) this.refreshWakeupGraceDeadline();

    // Stream any post-ACP wakeup steps that already landed, and hold the turn open while subagents or wakeups remain.
    this.syncParentPostAcp(callbacks);
    this.syncSubagentTranscripts(callbacks);
    if (this.brainReader?.hasTranscript(sessionId) && this.hasPendingBackgroundActivity(Date.now())) {
      this.brainReader.startPolling(() => this.onBrainTick());
      this.brainReader.watchConversation(sessionId, () => this.onBrainTick());
      return { holdOpen: true };
    }
    return { holdOpen: false };
  }

  protected override beforeTurnComplete(callbacks: SessionCallbacks): void {
    if (this.wakeupPendingTools.length > 0) this.settleWakeupTools(callbacks, 'error');
    if (this.pendingOutOfTurnFinalTexts.length > 0) this.flushPendingOutOfTurnFinalTexts(callbacks);
  }

  protected override hasBackgroundWork(): boolean {
    return this.hasRunningSubagents();
  }

  protected override onClosing(): void {
    this.brainReader?.reset();
    this.brainReader = null;
    this.subagents.clear();
    this.activeBgTaskIds.clear();
  }

  // ── Out-of-turn wakeups ──────────────────────────────────────────────────

  private clearOutOfTurnDrainTimer(): void {
    if (this.outOfTurnDrainTimer) {
      clearTimeout(this.outOfTurnDrainTimer);
      this.outOfTurnDrainTimer = null;
    }
  }

  private syncOutOfTurnTimer(): void {
    this.clearOutOfTurnDrainTimer();
    if (!this._turnInFlight || this.acpPromptInFlight) return;
    let earliest = 0;
    const consider = (deadline: number) => {
      if (deadline > 0 && (earliest === 0 || deadline < earliest)) earliest = deadline;
    };
    if (this.pendingOutOfTurnFinalTexts.length > 0) consider(this.outOfTurnFinalTextDeadlineMs);
    if (!this.allAnnouncedToolsSettled()) consider(this.outOfTurnToolDrainDeadlineMs);
    consider(this.outOfTurnNoBrainIdleDeadlineMs);
    consider(this.unconfirmedOutOfTurnWakeupDeadlineMs);
    consider(this.wakeupErrorDeadlineMs);
    if (earliest === 0) return;
    const delayMs = Math.max(5, earliest - Date.now());
    const timer = setTimeout(() => {
      this.outOfTurnDrainTimer = null;
      this.onBrainTick();
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.outOfTurnDrainTimer = timer;
  }

  private flushPendingOutOfTurnFinalTexts(callbacks: SessionCallbacks): void {
    while (this.pendingOutOfTurnFinalTexts.length > 0) {
      const fallbackText = this.pendingOutOfTurnFinalTexts.shift()!;
      if (this.pendingTools.length > 0 && !this.sawOutOfTurnPostToolText) {
        this.flushText(callbacks);
      }
      const haveTrimmedStart = this.turnText.trimStart();
      const wantTrimmedStart = fallbackText.trimStart();
      if (!this.turnText.trim()) {
        this.turnText += fallbackText;
        callbacks.onToken(fallbackText);
      } else if (
        this.turnText.trim().length < fallbackText.trim().length &&
        wantTrimmedStart.startsWith(haveTrimmedStart)
      ) {
        const suffix = wantTrimmedStart.slice(haveTrimmedStart.length);
        if (suffix) {
          this.turnText += suffix;
          callbacks.onToken(suffix);
        }
      }
      this.sawOutOfTurnPostToolText = false;
      this.flushText(callbacks);
    }
    this.outOfTurnFinalTextDeadlineMs = 0;
    this.syncOutOfTurnTimer();
  }

  private refreshOutOfTurnIdleDeadlines(): void {
    if (!this._turnInFlight || this.acpPromptInFlight) {
      this.outOfTurnNoBrainIdleDeadlineMs = 0;
      this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
      return;
    }
    const busy = !this.allAnnouncedToolsSettled() || this.pendingPermissions.size > 0 || this.pendingElicitations.size > 0;
    const hasTranscript = Boolean(this.brainReader && this.sessionId && this.brainReader.hasTranscript(this.sessionId));
    if (hasTranscript) {
      this.outOfTurnNoBrainIdleDeadlineMs = 0;
      if (!this.unconfirmedOutOfTurnWakeup || !this.parentWakeupInFlight || busy) {
        this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
      } else {
        const graceMs = this.brainOptions?.wakeupGraceMs ?? DEFAULT_WAKEUP_GRACE_MS;
        this.unconfirmedOutOfTurnWakeupDeadlineMs = Date.now() + graceMs;
      }
    } else {
      this.unconfirmedOutOfTurnWakeup = false;
      this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
      if (busy) {
        this.outOfTurnNoBrainIdleDeadlineMs = 0;
      } else {
        const idleMs = this.brainOptions?.outOfTurnNoBrainIdleMs ?? DEFAULT_OUT_OF_TURN_NO_BRAIN_IDLE_MS;
        this.outOfTurnNoBrainIdleDeadlineMs = Date.now() + idleMs;
      }
    }
    this.syncOutOfTurnTimer();
  }

  /**
   * Activate an out-of-turn wakeup turn when `agy acp` 1.5.11+ emits a spontaneous `session/update`, permission prompt,
   * or elicitation while idle between user turns (or while holding `_turnInFlight` open during `wakeupGraceMs` before
   * `fs.watch` sees `<SYSTEM_MESSAGE>`).
   */
  private beginOutOfTurnWakeupIfIdle(): void {
    if (this.closed || this.loading || this.starting || this.restartingClient || !this.sessionId) return;
    if (!this.acpPromptInFlight) this.outOfTurnAcpSupported = true;
    if (this._turnInFlight) {
      if (!this.acpPromptInFlight && !this.parentWakeupInFlight && this.pendingOutOfTurnFinalTexts.length === 0) {
        this.parentWakeupInFlight = true;
        this.wakeupErrorDeadlineMs = 0;
        this.unconfirmedOutOfTurnWakeup = Boolean(this.brainReader?.hasTranscript(this.sessionId));
        this.refreshOutOfTurnIdleDeadlines();
        this.syncOutOfTurnTimer();
      }
      return;
    }
    this._turnInFlight = true;
    this.acpPromptInFlight = false;
    this.activeUserMessageUuid = undefined;
    this.parentWakeupInFlight = true;
    this.wakeupErrorDeadlineMs = 0;
    this.sawOutOfTurnPostToolText = false;
    this.pendingOutOfTurnFinalTexts = [];
    this.outOfTurnFinalTextDeadlineMs = 0;
    this.outOfTurnToolDrainDeadlineMs = 0;
    if (this.brainReader) {
      this.brainReader.startPolling(() => this.onBrainTick());
      this.brainReader.watchConversation(this.sessionId, () => this.onBrainTick());
      this.unconfirmedOutOfTurnWakeup = this.brainReader.hasTranscript(this.sessionId);
    } else {
      this.unconfirmedOutOfTurnWakeup = false;
    }
    this.refreshOutOfTurnIdleDeadlines();
    this.syncOutOfTurnTimer();
  }

  // ── Brain transcript subagent & wakeup tracking ──────────────────────────

  private hasRunningSubagents(): boolean {
    for (const subagent of this.subagents.values()) {
      if (subagent.running) return true;
    }
    return false;
  }

  private hasPendingBackgroundActivity(now: number): boolean {
    if (this.promotingWakeup) return true;
    if (this.pendingPermissions.size > 0) return true;
    if (this.pendingElicitations.size > 0) return true;
    if (this.hasRunningSubagents()) return true;
    if (this.activeBgTaskIds.size > 0) return true;
    if (this.parentWakeupInFlight) return true;
    if (this.pendingOutOfTurnFinalTexts.length > 0) return true;
    if (!this.allAnnouncedToolsSettled() && this.outOfTurnToolDrainDeadlineMs > 0 && now < this.outOfTurnToolDrainDeadlineMs) return true;
    if (!this.parentWakeupInFlight && this.pendingWakeups > 0 && now < this.wakeupGraceDeadlineMs) return true;
    return false;
  }

  private hasPermissionSensitiveWakeupTool(): boolean {
    return this.wakeupPendingTools.some((entry) => !INTERNAL_ORCHESTRATION_TOOLS.has(entry.tool.name ?? ''));
  }

  private refreshWakeupToolStallDeadline(): void {
    if (
      this.spawnedWithSkipPermissionsFlag() ||
      this.outOfTurnAcpSupported ||
      this.acpPromptInFlight ||
      this.pendingPermissions.size > 0 ||
      this.pendingElicitations.size > 0 ||
      this.bridgeCallsInFlight > 0 ||
      !this.hasPermissionSensitiveWakeupTool()
    ) {
      this.wakeupToolStallDeadlineMs = 0;
      return;
    }
    const stallMs = this.brainOptions?.wakeupToolStallMs ?? DEFAULT_WAKEUP_TOOL_STALL_MS;
    this.wakeupToolStallDeadlineMs = Date.now() + stallMs;
  }

  private refreshWakeupGraceDeadline(): void {
    const graceMs = this.brainOptions?.wakeupGraceMs ?? DEFAULT_WAKEUP_GRACE_MS;
    this.wakeupGraceDeadlineMs = Date.now() + graceMs;
  }

  private noteExpectedParentWakeup(): void {
    this.pendingWakeups++;
    this.refreshWakeupGraceDeadline();
  }

  private onBrainTick(): void {
    const callbacks = this.options?.callbacks;
    if (this.closed || !this._turnInFlight || !callbacks || !this.sessionId) return;
    this.brainReader?.watchConversation(this.sessionId, () => this.onBrainTick());
    if (this.promotingWakeup) return;
    if (this.acpPromptInFlight) {
      this.syncParentDuringAcp(callbacks);
      this.syncSubagentTranscripts(callbacks);
      return;
    }
    this.syncSubagentTranscripts(callbacks);
    this.syncParentPostAcp(callbacks);
    this.syncSubagentTranscripts(callbacks);
    if (this.pendingOutOfTurnFinalTexts.length > 0 && Date.now() >= this.outOfTurnFinalTextDeadlineMs) {
      this.flushPendingOutOfTurnFinalTexts(callbacks);
    }
    if (this.outOfTurnToolDrainDeadlineMs > 0 && Date.now() >= this.outOfTurnToolDrainDeadlineMs) {
      this.outOfTurnToolDrainDeadlineMs = 0;
    }
    if (
      this.parentWakeupInFlight &&
      this.unconfirmedOutOfTurnWakeup &&
      this.unconfirmedOutOfTurnWakeupDeadlineMs > 0 &&
      this.allAnnouncedToolsSettled() &&
      this.pendingPermissions.size === 0 &&
      this.pendingElicitations.size === 0 &&
      Date.now() >= this.unconfirmedOutOfTurnWakeupDeadlineMs
    ) {
      this.unconfirmedOutOfTurnWakeup = false;
      this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
      this.parentWakeupInFlight = false;
    }
    if (
      this.parentWakeupInFlight &&
      (!this.brainReader || !this.brainReader.hasTranscript(this.sessionId)) &&
      this.outOfTurnNoBrainIdleDeadlineMs > 0 &&
      this.allAnnouncedToolsSettled() &&
      this.pendingPermissions.size === 0 &&
      this.pendingElicitations.size === 0 &&
      Date.now() >= this.outOfTurnNoBrainIdleDeadlineMs
    ) {
      this.outOfTurnNoBrainIdleDeadlineMs = 0;
      this.parentWakeupInFlight = false;
    }
    this.syncOutOfTurnTimer();
    if (
      !this.outOfTurnAcpSupported &&
      !this.spawnedWithSkipPermissionsFlag() &&
      this.wakeupToolStallDeadlineMs > 0 &&
      this.bridgeCallsInFlight === 0 &&
      this.pendingPermissions.size === 0 &&
      this.pendingElicitations.size === 0 &&
      this.hasPermissionSensitiveWakeupTool() &&
      Date.now() >= this.wakeupToolStallDeadlineMs
    ) {
      void this.promoteStalledWakeupToPrompt(callbacks);
      return;
    }
    if (!this.hasPendingBackgroundActivity(Date.now())) {
      this.completeTurn(callbacks);
    }
  }

  /**
   * Harvest omitted metadata (`invoke_subagent` child IDs, background task IDs, revivals, kills) from parent steps
   * written during the ACP turn without re-emitting ACP's own text/tool stream.
   */
  private syncParentDuringAcp(callbacks: SessionCallbacks): void {
    const sessionId = this.sessionId;
    if (!sessionId || !this.brainReader || this.acpTurnBrainEnded) return;
    const steps = this.brainReader.readNewSteps(sessionId);
    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      if (step.type === 'PLANNER_RESPONSE') {
        this.parentPendingSpawns = [];
        this.parentPendingToolCalls = [];
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        for (const tc of calls) this.trackParentToolCallMeta(tc.name, tc.args, callbacks);
        // An LLM tool loop ends a `session/prompt` turn on the first `PLANNER_RESPONSE` with zero tool calls; anything
        // written after that belongs to a post-ACP wakeup and must be left for `syncParentPostAcp` even if `onBrainTick`
        // ran before `session/prompt` resolved over stdio.
        if (calls.length === 0 && step.status === 'DONE') {
          this.acpTurnBrainEnded = true;
          if (idx < steps.length - 1) this.brainReader.rewindCursorToStep(sessionId, step.step_index);
          break;
        }
      } else if (step.type === 'GENERIC') {
        this.harvestParentGenericStep(step, callbacks);
      } else if (step.type === 'SYSTEM_MESSAGE') {
        this.consumeParentWakeupStep(step, callbacks, false);
      }
    }
  }

  /**
   * Stream or coordinate reactive wakeup steps written to `<brainDir>/<sessionId>` after `session/prompt` returned.
   * On `agy acp` 1.5.11+ (`outOfTurnAcpSupported`), live text/thought/tool updates arrive natively over ACP, so this
   * pass harvests only subagent/background-task metadata and turn-completion boundaries unless `offlineCatchUp` is set.
   */
  private syncParentPostAcp(callbacks: SessionCallbacks, offlineCatchUp = false): void {
    const sessionId = this.sessionId;
    if (!sessionId || !this.brainReader) return;
    const streamFromBrain = offlineCatchUp || !this.outOfTurnAcpSupported;
    const steps = this.brainReader.readNewSteps(sessionId);
    for (const step of steps) {
      if (step.type === 'SYSTEM_MESSAGE') {
        this.unconfirmedOutOfTurnWakeup = false;
        this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
        this.consumeParentWakeupStep(step, callbacks, true);
      } else if (step.type === 'PLANNER_RESPONSE') {
        this.unconfirmedOutOfTurnWakeup = false;
        this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
        this.parentWakeupInFlight = true;
        this.wakeupErrorDeadlineMs = 0;
        this.parentPendingSpawns = [];
        this.parentPendingToolCalls = [];
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        if (streamFromBrain) {
          if (typeof step.content === 'string' && step.content) {
            this.turnThought = '';
            this.lastEmittedThoughtSummary = '';
            if (this.pendingTools.length > 0) this.flushText(callbacks);
            this.turnText += step.content;
            callbacks.onToken(step.content);
          } else if (typeof step.thinking === 'string' && step.thinking) {
            const summary = extractAntigravityThoughtSummary(step.thinking);
            if (summary && summary !== this.lastEmittedThoughtSummary) {
              this.lastEmittedThoughtSummary = summary;
              callbacks.onThinking?.(summary);
            }
          }
          if (calls.length > 0) {
            for (let i = 0; i < calls.length; i++) {
              const tc = calls[i];
              this.trackParentToolCallMeta(tc.name, tc.args, callbacks);
              const callId = typeof tc.id === 'string' && tc.id ? tc.id : `wakeup-${step.step_index}-${i}`;
              const tool: AcpToolCall = { toolCallId: callId, name: tc.name, args: tc.args };
              const record: ToolCallRecord = {
                toolUseId: callId,
                name: this.profile.toolName(tool),
                summary: this.profile.toolSummary(tool),
                status: 'pending',
                timestamp: Date.now(),
              };
              this.pendingTools.push(record);
              this.wakeupPendingTools.push({ callId, tool, startedAt: Date.now() });
              callbacks.onToolUse(record);
            }
            if (this.wakeupToolStallDeadlineMs === 0) this.refreshWakeupToolStallDeadline();
          } else if (step.status === 'DONE') {
            this.settleWakeupTools(callbacks, 'success');
            this.flushText(callbacks);
            this.parentWakeupInFlight = false;
            if (this.pendingWakeups > 0) this.refreshWakeupGraceDeadline();
          }
        } else {
          if (calls.length > 0) {
            for (const tc of calls) this.trackParentToolCallMeta(tc.name, tc.args, callbacks);
          } else if (step.status === 'DONE') {
            if (this.wakeupPendingTools.length > 0) this.settleWakeupTools(callbacks, 'success');
            this.parentWakeupInFlight = false;
            if (this.pendingWakeups > 0) this.refreshWakeupGraceDeadline();
            if (this.pendingTools.length > 0 && !this.sawOutOfTurnPostToolText) {
              this.flushText(callbacks);
            }
            const drainMs = this.brainOptions?.outOfTurnTextDrainMs ?? DEFAULT_OUT_OF_TURN_TEXT_DRAIN_MS;
            if (!this.allAnnouncedToolsSettled()) {
              this.outOfTurnToolDrainDeadlineMs = Date.now() + drainMs;
            }
            const expectedTrimmed = typeof step.content === 'string' ? step.content.trim() : '';
            const matchesCurrentTurnText =
              this.pendingOutOfTurnFinalTexts.length === 0 &&
              expectedTrimmed.length > 0 &&
              this.turnText.trim() === expectedTrimmed;
            const needsDrain = expectedTrimmed.length > 0 && !matchesCurrentTurnText;
            if (needsDrain) {
              this.pendingOutOfTurnFinalTexts.push(step.content!);
              this.outOfTurnFinalTextDeadlineMs = Date.now() + drainMs;
            } else if (this.pendingOutOfTurnFinalTexts.length === 0) {
              this.sawOutOfTurnPostToolText = false;
              this.flushText(callbacks);
            }
            this.syncOutOfTurnTimer();
          }
        }
      } else if (step.type === 'GENERIC') {
        this.unconfirmedOutOfTurnWakeup = false;
        this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
        this.wakeupErrorDeadlineMs = 0;
        this.harvestParentGenericStep(step, callbacks);
        if (streamFromBrain) {
          const pending = this.wakeupPendingTools.shift();
          if (pending) {
            const ok = step.status !== 'ERROR';
            if (ok && (pending.tool.name === 'write_file' || pending.tool.name === 'edit_file')) {
              const paths = antigravityEditedPaths(pending.tool);
              if (paths.length > 0) callbacks.onFilesEdited?.(paths);
            }
            callbacks.onToolResult?.(pending.callId, ok ? 'success' : 'error', Math.max(0, Date.now() - pending.startedAt));
          }
          this.refreshWakeupToolStallDeadline();
        }
      } else if (step.type === 'ERROR_MESSAGE' && this.parentWakeupInFlight) {
        this.unconfirmedOutOfTurnWakeup = false;
        this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;
        // `agy` often retries stream hiccups on the next step; bound the wait if no retry arrives without clobbering
        // `wakeupGraceDeadlineMs` used by child wakeup tracking.
        const graceMs = this.brainOptions?.wakeupGraceMs ?? DEFAULT_WAKEUP_GRACE_MS;
        this.wakeupErrorDeadlineMs = Date.now() + graceMs;
        this.syncOutOfTurnTimer();
      }
    }
    if (
      this.parentWakeupInFlight &&
      this.wakeupErrorDeadlineMs > 0 &&
      this.allAnnouncedToolsSettled() &&
      this.wakeupPendingTools.length === 0 &&
      this.pendingPermissions.size === 0 &&
      this.pendingElicitations.size === 0 &&
      Date.now() >= this.wakeupErrorDeadlineMs
    ) {
      this.wakeupErrorDeadlineMs = 0;
      this.parentWakeupInFlight = false;
      if (this.pendingWakeups > 0) this.refreshWakeupGraceDeadline();
      this.syncOutOfTurnTimer();
    }
  }

  private trackParentToolCallMeta(name: string | undefined, args: Record<string, unknown> | undefined, callbacks: SessionCallbacks): void {
    this.parentPendingToolCalls.push(extractBrainToolCallBgMeta(name, args));
    if (name === 'invoke_subagent') {
      this.parentPendingSpawns.push(extractSubagentSpawnMeta(args));
    } else if (name === 'send_message') {
      const recipient = cleanBrainArgString(args?.Recipient) ?? '';
      const child = recipient ? this.subagents.get(recipient) : undefined;
      if (child && !child.running) {
        child.running = true;
        child.sentMessageThisRun = false;
        child.lastStepError = undefined;
        callbacks.onTaskStarted?.(child.id, child.description, false, 'subagent', undefined, child.subagentType, child.parentAgentId, child.model);
        callbacks.onTaskUpdated?.(child.id, { status: 'in_progress', description: child.description });
      }
    } else if (name === 'manage_subagents') {
      this.handleManageSubagentsCall(args, callbacks);
    } else if (name === 'manage_task') {
      const action = cleanBrainArgString(args?.Action);
      const taskId = cleanBrainArgString(args?.TaskId);
      if (action === 'kill' && taskId && this.activeBgTaskIds.delete(taskId)) {
        callbacks.onTaskUpdated?.(taskId, { status: 'killed' });
        callbacks.onTaskNotification?.(taskId, 'stopped', 'Killed');
      }
    }
  }

  private handleManageSubagentsCall(args: Record<string, unknown> | undefined, callbacks: SessionCallbacks): void {
    const action = cleanBrainArgString(args?.Action) ?? '';
    if (action === 'kill_all') {
      for (const child of this.subagents.values()) this.markSubagentKilled(child, callbacks, 'Killed');
    } else if (action === 'kill') {
      for (const id of cleanBrainArgStringArray(args?.ConversationIds)) {
        const child = this.subagents.get(id);
        if (child) this.markSubagentKilled(child, callbacks, 'Killed');
      }
    }
  }

  private markSubagentKilled(child: TrackedSubagent, callbacks: SessionCallbacks, reason: string): void {
    child.activeBgTaskIds.clear();
    child.pendingToolCalls = [];
    child.pendingSpawns = [];
    if (!child.running) return;
    child.running = false;
    this.brainReader?.unwatchConversation(child.id);
    callbacks.onTaskUpdated?.(child.id, { status: 'killed' });
    callbacks.onTaskNotification?.(child.id, 'stopped', reason);
  }

  private harvestParentGenericStep(step: BrainTranscriptStep, callbacks: SessionCallbacks): void {
    const toolMeta = this.parentPendingToolCalls.shift();
    if (this.parentPendingSpawns.length > 0) {
      const created = parseAntigravityCreatedSubagent(step.content);
      if (created) {
        const meta = this.parentPendingSpawns.shift();
        this.registerSubagent(created.conversationId, meta, callbacks);
      }
    }
    if (toolMeta?.bgCapable && !toolMeta.isDaemon) {
      const bg = parseAntigravityBackgroundTask(step.content);
      if (bg && !this.activeBgTaskIds.has(bg.taskId)) {
        this.activeBgTaskIds.add(bg.taskId);
        callbacks.onTaskStarted?.(bg.taskId, 'Background task', false, 'bash');
      }
    }
  }

  private registerSubagent(id: string, meta: PendingSubagentSpawnMeta | undefined, callbacks: SessionCallbacks): void {
    const description = describeSubagentSpawn(meta);
    const existing = this.subagents.get(id);
    if (existing) {
      existing.running = true;
      existing.sentMessageThisRun = false;
      existing.lastStepError = undefined;
      callbacks.onTaskStarted?.(id, existing.description, false, 'subagent', undefined, existing.subagentType, existing.parentAgentId, existing.model);
      callbacks.onTaskUpdated?.(id, { status: 'in_progress', description: existing.description });
      return;
    }
    const tracked: TrackedSubagent = {
      id,
      description,
      subagentType: meta?.subagentType,
      parentAgentId: meta?.parentAgentId,
      model: meta?.model,
      running: true,
      sentMessageThisRun: false,
      pendingSpawns: [],
      pendingToolCalls: [],
      activeBgTaskIds: new Set<string>(),
    };
    this.subagents.set(id, tracked);
    this.brainReader?.watchConversation(id, () => this.onBrainTick());
    callbacks.onTaskStarted?.(id, description, false, 'subagent', undefined, tracked.subagentType, tracked.parentAgentId, tracked.model);
  }

  private consumeParentWakeupStep(step: BrainTranscriptStep, callbacks: SessionCallbacks, startWakeupTurn: boolean): void {
    const parsed = parseAntigravityWakeupMessage(step.content);
    if (parsed.senders.some((sender) => this.subagents.get(sender)?.running)) {
      this.syncSubagentTranscripts(callbacks);
    }
    const consumedCount = Math.max(1, parsed.senders.length);
    this.pendingWakeups = Math.max(0, this.pendingWakeups - consumedCount);
    for (const sender of parsed.senders) {
      if (this.activeBgTaskIds.delete(sender)) {
        callbacks.onTaskNotification?.(sender, 'completed', parsed.summary || 'Background task completed');
      }
      const subagent = this.subagents.get(sender);
      // If a child terminated fatally without a final PLANNER_RESPONSE, settle its pill when its wakeup reaches parent.
      if (subagent && subagent.running && subagent.lastStepError) {
        subagent.running = false;
        callbacks.onTaskUpdated?.(subagent.id, { status: 'failed', error: subagent.lastStepError });
        callbacks.onTaskNotification?.(subagent.id, 'failed', subagent.lastStepError);
      }
    }
    if (startWakeupTurn) {
      this.parentWakeupInFlight = true;
      if (this.pendingWakeups === 0) this.wakeupGraceDeadlineMs = 0;
      this.wakeupErrorDeadlineMs = 0;
      if (!this.turnText.trim()) this.sawOutOfTurnPostToolText = false;
      callbacks.onRawEvent?.({ type: 'antigravity/wakeup_system_message', stepIndex: step.step_index, senders: parsed.senders });
    }
  }

  private syncSubagentTranscripts(callbacks: SessionCallbacks): void {
    if (!this.brainReader || this.subagents.size === 0) return;
    const visited = new Set<string>();
    let progress = true;
    while (progress) {
      progress = false;
      for (const subagent of [...this.subagents.values()]) {
        if (visited.has(subagent.id)) continue;
        visited.add(subagent.id);
        this.brainReader.watchConversation(subagent.id, () => this.onBrainTick());
        const steps = this.brainReader.readNewSteps(subagent.id);
        for (const step of steps) {
          if (step.type === 'SYSTEM_MESSAGE') {
            const parsedWakeup = parseAntigravityWakeupMessage(step.content);
            for (const sender of parsedWakeup.senders) {
              subagent.activeBgTaskIds.delete(sender);
            }
            subagent.lastStepError = undefined;
            if (!subagent.running) {
              subagent.running = true;
              subagent.sentMessageThisRun = false;
              callbacks.onTaskStarted?.(subagent.id, subagent.description, false, 'subagent', undefined, subagent.subagentType, subagent.parentAgentId, subagent.model);
              callbacks.onTaskUpdated?.(subagent.id, { status: 'in_progress', description: subagent.description });
            }
          } else if (step.type === 'ERROR_MESSAGE') {
            subagent.lastStepError = firstSummaryLine(step.content, 200) ?? 'Subagent error';
          } else if (step.type === 'PLANNER_RESPONSE') {
            subagent.lastStepError = undefined;
            subagent.pendingSpawns = [];
            subagent.pendingToolCalls = [];
            if (typeof step.model === 'string' && step.model && !subagent.model) subagent.model = step.model;
            const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
            if (calls.length > 0) {
              subagent.running = true;
              for (const tc of calls) {
                subagent.pendingToolCalls.push(extractBrainToolCallBgMeta(tc.name, tc.args));
                if (tc.name === 'invoke_subagent') {
                  subagent.pendingSpawns.push(extractSubagentSpawnMeta(tc.args, subagent.id));
                } else if (tc.name === 'send_message' && cleanBrainArgString(tc.args?.Recipient) === this.sessionId) {
                  subagent.sentMessageThisRun = true;
                  subagent.lastSentMessage = cleanBrainArgString(tc.args?.Message);
                  this.noteExpectedParentWakeup();
                } else if (tc.name === 'manage_subagents') {
                  this.handleManageSubagentsCall(tc.args, callbacks);
                } else if (tc.name === 'manage_task') {
                  const action = cleanBrainArgString(tc.args?.Action);
                  const taskId = cleanBrainArgString(tc.args?.TaskId);
                  if (action === 'kill' && taskId) subagent.activeBgTaskIds.delete(taskId);
                }
              }
              const lastTool = calls[calls.length - 1];
              callbacks.onTaskProgress?.(subagent.id, subagent.description, antigravityToolName(lastTool?.name, undefined, lastTool?.args));
            } else if (step.status === 'DONE' && subagent.running) {
              if (subagent.activeBgTaskIds.size > 0) {
                // Child yielded its LLM turn while waiting on its own background command/timer; keep it running until woken.
                const waitingSummary = firstSummaryLine(step.content, 240);
                if (waitingSummary) callbacks.onTaskProgress?.(subagent.id, waitingSummary);
              } else {
                subagent.running = false;
                const summary = firstSummaryLine(step.content, 240)
                  ?? firstSummaryLine(subagent.lastSentMessage, 240)
                  ?? subagent.description;
                callbacks.onTaskNotification?.(subagent.id, 'completed', summary);
                if (!subagent.sentMessageThisRun && !subagent.parentAgentId) {
                  this.noteExpectedParentWakeup();
                } else if (this.pendingWakeups > 0) {
                  this.refreshWakeupGraceDeadline();
                }
              }
            }
          } else if (step.type === 'GENERIC') {
            const toolMeta = subagent.pendingToolCalls.shift();
            if (subagent.pendingSpawns.length > 0) {
              const created = parseAntigravityCreatedSubagent(step.content);
              if (created) {
                const meta = subagent.pendingSpawns.shift() ?? { parentAgentId: subagent.id };
                this.registerSubagent(created.conversationId, meta, callbacks);
                progress = true;
              }
            }
            if (toolMeta?.bgCapable && !toolMeta.isDaemon) {
              const bg = parseAntigravityBackgroundTask(step.content);
              if (bg) {
                subagent.activeBgTaskIds.add(bg.taskId);
              }
            }
          }
        }
      }
    }
  }

  private settleWakeupTools(callbacks: SessionCallbacks, outcome: 'success' | 'error'): void {
    while (this.wakeupPendingTools.length > 0) {
      const pending = this.wakeupPendingTools.shift()!;
      callbacks.onToolResult?.(pending.callId, outcome, Math.max(0, Date.now() - pending.startedAt));
    }
    this.wakeupToolStallDeadlineMs = 0;
  }

  private settleWakeupToolsAsError(callbacks: SessionCallbacks): void {
    this.settleWakeupTools(callbacks, 'error');
  }

  /**
   * When `agy acp` runs without `--dangerously-skip-permissions`, post-ACP `<SYSTEM_MESSAGE>` wakeups have no open
   * `session/prompt` RPC stream on which to emit `session/request_permission`, so permission-gated tools (`run_command`,
   * external MCP calls, or out-of-workspace file edits) wedge internally. Cancel the wedged internal wakeup and promote
   * continuation onto an active `session/prompt` RPC so `agy` can request permission normally.
   */
  private async promoteStalledWakeupToPrompt(callbacks: SessionCallbacks): Promise<void> {
    if (this.promotingWakeup || this.closed || !this._turnInFlight || this.acpPromptInFlight) return;
    const client = this.client;
    const sessionId = this.sessionId;
    if (!client || !sessionId) return;

    this.promotingWakeup = true;
    this.wakeupToolStallDeadlineMs = 0;
    callbacks.onRawEvent?.({
      type: 'antigravity/wakeup_promoted_to_prompt',
      sessionId,
      stalledTools: this.wakeupPendingTools.map((t) => t.tool.name ?? 'unknown'),
    });
    this.settleUnfinishedAnnouncedTools(callbacks);
    this.settleWakeupToolsAsError(callbacks);
    this.flushText(callbacks);
    this.parentWakeupInFlight = false;
    this.unconfirmedOutOfTurnWakeup = false;
    this.unconfirmedOutOfTurnWakeupDeadlineMs = 0;

    client.notify('session/cancel', { sessionId });
    const settleMs = this.brainOptions?.wakeupCancelSettleMs ?? DEFAULT_WAKEUP_CANCEL_SETTLE_MS;
    await new Promise((resolve) => setTimeout(resolve, settleMs));

    this.promotingWakeup = false;
    if (this.closed || !this._turnInFlight || this.client !== client || this.sessionId !== sessionId) return;

    if (this.brainReader) {
      const maxIdx = this.brainReader.peekMaxStepIndex(sessionId);
      if (maxIdx > this.brainReader.getLastStepIndex(sessionId)) {
        this.brainReader.setBaselineStepIndex(sessionId, maxIdx);
      }
    }

    this.acpPromptInFlight = true;
    this.acpTurnBrainEnded = false;
    const prompt = [
      {
        type: 'text',
        text: '[System: Resuming background wakeup over active ACP session so pending tool calls can request permission and execute. Continue from your last step without repeating completed work.]',
      },
    ];
    this.sendPrompt(client, sessionId, prompt, callbacks);
  }

  protected override abortBackgroundWork(callbacks: SessionCallbacks, reason: string, settleTools = false): void {
    if (settleTools) this.settleWakeupToolsAsError(callbacks);
    for (const subagent of this.subagents.values()) {
      subagent.activeBgTaskIds.clear();
      subagent.pendingToolCalls = [];
      subagent.pendingSpawns = [];
      if (subagent.running) {
        subagent.running = false;
        callbacks.onTaskUpdated?.(subagent.id, { status: 'killed' });
        callbacks.onTaskNotification?.(subagent.id, 'stopped', reason);
      }
    }
    for (const taskId of [...this.activeBgTaskIds]) {
      this.activeBgTaskIds.delete(taskId);
      callbacks.onTaskUpdated?.(taskId, { status: 'killed' });
      callbacks.onTaskNotification?.(taskId, 'stopped', reason);
    }
  }
}
