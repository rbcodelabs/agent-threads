/**
 * toolNameUtils.ts
 *
 * Pure string-manipulation helpers for displaying tool names and picking icons.
 * Intentionally has ZERO imports so this module is safe to include in the
 * mobile bundle (which cannot load Node.js built-ins or the Claude SDK).
 *
 * Previously these functions lived in ClaudeSession.ts, which imports the SDK
 * at the top level. That caused a crash on mobile: the SDK's module-level
 * `import { execFile } from "child_process"` became `require('child_process')`
 * in the CJS bundle, which returns null on mobile, immediately throwing
 * TypeError when the bundle tried to destructure it.
 */

interface NormalizedToolName {
  key: string;
  display: string;
}

const CODEX_TOOL_ALIASES: Record<string, NormalizedToolName> = {
  commandExecution: { key: 'Bash', display: 'Bash' },
  fileChange: { key: 'Edit', display: 'Edit' },
  webSearch: { key: 'WebSearch', display: 'WebSearch' },
  // Viewing an image is an input/read operation; generation creates an artifact.
  imageView: { key: 'ImageView', display: 'View Image' },
  imageGeneration: { key: 'ImageGeneration', display: 'Generate Image' },
};

/** Normalize Claude, Codex, and Antigravity tool-record names through one display path. */
function normalizeToolName(raw: string): NormalizedToolName {
  const claudeMcpMatch = raw.match(/^mcp__(.+?)__(.+)$/);
  const codexMcpMatch = claudeMcpMatch ? null : raw.match(/^([^:]+):(.+)$/);
  const server = claudeMcpMatch?.[1] ?? codexMcpMatch?.[1]?.trim() ?? null;
  const rawBare = (claudeMcpMatch?.[2] ?? codexMcpMatch?.[2] ?? raw).trim();
  const hostBridgePrefixMatch = rawBare.match(/^mcp_(?:agent-threads|claude_threads)_(.+)$/);
  const bare = hostBridgePrefixMatch ? hostBridgePrefixMatch[1] : rawBare;
  const key = (server && bare.startsWith(server + '_'))
    ? bare.slice(server.length + 1)
    : bare;
  const alias = server === null ? CODEX_TOOL_ALIASES[key] : undefined;
  if (alias) return alias;
  return { key, display: key.replace(/_/g, ' ') };
}

/**
 * Bare key of a tool name after MCP/Codex prefix stripping ("Bash", "browser_navigate").
 * Exposed so sibling pure modules (browserSession.ts) reuse this ONE normalization
 * instead of re-implementing prefix parsing.
 */
export function toolKey(raw: string): string {
  return normalizeToolName(raw).key;
}

const BROWSER_TOOL_KEYS: ReadonlySet<string> = new Set([
  'browser_navigate', 'browser_snapshot', 'browser_read_text', 'browser_click',
  'browser_type', 'browser_screenshot', 'browser_status', 'browser_close',
  'browser_resize', 'browser_console', 'browser_network', 'browser_scroll', 'browser_eval',
  'browser_save_page', 'browser_request_handoff',
]);

/**
 * True for the in-app agent browser tools (agentBrowserTools.ts), under any
 * host prefix (`mcp__claude_threads__browser_click`, Codex `claude_threads:browser_click`,
 * bare `browser_click`). These render as one "browser session card" per session
 * instead of generic tool pills (see groupToolCalls / browserSession.ts).
 */
export function isBrowserTool(raw: string): boolean {
  return BROWSER_TOOL_KEYS.has(normalizeToolName(raw).key);
}

/** Strip `mcp__<server>__` or `<server>:` prefix and any leading server-name repetition.
 *  e.g. mcp__obsidian__obsidian_search_vault → "search vault"
 *       obsidian:obsidian_search_vault       → "search vault"
 *       mcp__github__create_issue           → "create issue"
 *       Read                                → "Read"
 */
/** Pseudo tool name used for the cross-project spawn approval (mirrors CROSS_PROJECT_SPAWN_TOOL;
 *  duplicated because this module must stay import-free). */
const CROSS_PROJECT_SPAWN_RAW = 'threads_create:cross-project';
const CROSS_PROJECT_SPAWN_LABEL = 'Spawn thread in another project';

export function formatToolName(raw: string): string {
  if (raw === CROSS_PROJECT_SPAWN_RAW) return CROSS_PROJECT_SPAWN_LABEL;
  return normalizeToolName(raw).display;
}

/** Return a Lucide icon name for a tool. Falls back to 'wrench'. */
export function getToolIcon(raw: string): string {
  const { key } = normalizeToolName(raw);

  switch (key) {
    // Filesystem / code tools
    case 'Read':           return 'file-text';
    case 'Edit':           return 'file-pen';
    case 'Write':          return 'file-plus';
    case 'Glob':           return 'folder-search';
    case 'Grep':           return 'search-code';
    case 'Bash':           return 'terminal';
    case 'REPL':           return 'code-2';
    // Web tools
    case 'WebFetch':       return 'globe';
    case 'WebSearch':      return 'search';
    case 'ImageView':      return 'image';
    case 'ImageGeneration': return 'image-plus';
    // Claude-native
    case 'Agent':          return 'bot';
    case 'OpenNewTab':     return 'plus-square';
    case 'TodoWrite':      return 'list-checks';
    // MCP resource tools
    case 'ListMcpResources':    return 'database';
    case 'ReadMcpResource':     return 'database';
    case 'ReadMcpResourceDir':  return 'folder-open';
    case 'AskUserQuestion': return 'message-circle-question';
    case 'Skill':          return 'puzzle';
    case 'Workflow':       return 'workflow';
    case 'ToolSearch':     return 'search-code';
    // Task tools
    case 'TaskCreate':     return 'clipboard-plus';
    case 'TaskUpdate':     return 'clipboard-pen';
    case 'TaskGet':        return 'clipboard-list';
    case 'TaskList':       return 'list-todo';
    case 'TaskStop':       return 'circle-stop';
    case 'TaskOutput':     return 'scroll-text';
    case 'Monitor':        return 'activity';
    case 'RemoteTrigger':  return 'radio-tower';
    // Built-in vault/workspace tools
    case 'search_vault':
    case 'vault_search':         return 'vault';
    case 'navigate_to_file':     return 'navigation';
    case 'get_active_file':      return 'file-search';
    case 'insert_at_cursor':     return 'text-cursor-input';
    case 'get_note_metadata':    return 'info';
    case 'get_backlinks':        return 'link-2';
    case 'get_outgoing_links':   return 'external-link';
    case 'set_working_directory': return 'folder-symlink';
    case 'host_exec':            return 'square-terminal';
    case 'enter_worktree':       return 'git-branch-plus';
    case 'exit_worktree':        return 'git-branch';
    case 'get_open_tabs':        return 'layout-panel-top';
    case 'ScheduleWakeup':       return 'alarm-clock';
    case 'browser_navigate':     return 'globe';
    case 'browser_snapshot':     return 'scan-eye';
    case 'browser_read_text':    return 'file-text';
    case 'browser_click':        return 'mouse-pointer-click';
    case 'browser_type':         return 'keyboard';
    case 'browser_screenshot':   return 'camera';
    case 'browser_status':       return 'activity';
    case 'browser_close':        return 'circle-x';
    case 'browser_resize':       return 'maximize';
    case 'browser_save_page':    return 'save';
    case 'browser_console':      return 'terminal';
    case 'browser_network':      return 'network';
    case 'browser_scroll':       return 'arrow-down-up';
    case 'browser_eval':         return 'braces';
    case 'browser_request_handoff': return 'hand';
    default:               return 'wrench';
  }
}

const LEGACY_BUILT_IN_TOOLS = new Set([
  'obsidian_search_vault', 'obsidian_get_note_metadata', 'obsidian_get_backlinks',
  'obsidian_get_outgoing_links', 'obsidian_get_file_history', 'obsidian_restore_file_version', 'obsidian_move_path',
  'obsidian_list_vault_bridges', 'obsidian_add_vault_bridge', 'obsidian_get_active_file',
  'obsidian_get_open_tabs', 'obsidian_navigate_to_file', 'obsidian_insert_at_cursor',
  'obsidian_list_commands', 'obsidian_execute_command', 'obsidian_open_url',
  'obsidian_get_current_thread', 'obsidian_list_threads', 'obsidian_list_projects',
  'obsidian_create_project', 'obsidian_update_project', 'obsidian_set_thread_project', 'obsidian_get_thread_messages',
  'obsidian_open_thread',
  'obsidian_get_thread_log', 'obsidian_wait_for_thread', 'obsidian_send_message_to_thread',
  'obsidian_archive_thread', 'obsidian_set_thread_notes', 'obsidian_set_thread_proposed_reply',
  'obsidian_clear_thread_proposed_reply', 'obsidian_post_thread_decision', 'obsidian_clear_thread_decision',
]);
const CANONICAL_BUILT_IN_TOOLS = new Set([
  'vault_search', 'vault_list', 'vault_get_note_metadata', 'vault_get_backlinks', 'vault_get_outgoing_links',
  'vault_get_file_history', 'vault_restore_file_version', 'vault_move', 'vault_list_bridges', 'vault_add_bridge',
  'sync_list_conflicts', 'sync_inspect_conflict', 'agent_threads_help',
  'workspace_get_active_file', 'workspace_get_open_tabs', 'workspace_navigate_to_file',
  'workspace_insert_at_cursor', 'host_list_commands', 'host_execute_command', 'host_open_url',
  'threads_get_current', 'threads_get', 'threads_list', 'threads_create', 'threads_list_projects', 'threads_create_project', 'threads_update_project',
  'threads_set_project', 'threads_get_messages', 'threads_get_log', 'threads_wait',
  'threads_open',
  'threads_send_message', 'threads_archive', 'threads_set_notes', 'threads_set_proposed_reply',
  'threads_clear_proposed_reply', 'threads_post_decision', 'threads_clear_decision',
  'threads_list_orchestrators', 'threads_set_orchestrator_enabled', 'threads_get_ledger', 'threads_set_ledger',
  // Agent browser. Canonical-only: these are new tools, so they were never
  // exposed under the legacy obsidian_ names and need no compatibility alias.
  'browser_navigate', 'browser_snapshot', 'browser_read_text', 'browser_click',
  'browser_type', 'browser_screenshot', 'browser_status', 'browser_close',
  'browser_resize', 'browser_save_page', 'browser_console', 'browser_network', 'browser_scroll', 'browser_eval', 'browser_request_handoff',
]);

/** True only for a known first-party tool on the canonical or compatibility server. */
export function isTrustedBuiltInTool(raw: string): boolean {
  const match = raw.match(/^mcp__(.+?)__(.+)$/);
  if (match) {
    if (match[1] === 'claude_threads') return CANONICAL_BUILT_IN_TOOLS.has(match[2]);
    if (match[1] === 'obsidian') return LEGACY_BUILT_IN_TOOLS.has(match[2]);
    return false;
  }
  const hostBridgeMatch = raw.match(/^Agent Threads:\s*(.+)$/);
  if (hostBridgeMatch) {
    const bare = hostBridgeMatch[1].trim();
    return CANONICAL_BUILT_IN_TOOLS.has(bare) || LEGACY_BUILT_IN_TOOLS.has(bare);
  }
  return CANONICAL_BUILT_IN_TOOLS.has(raw) || LEGACY_BUILT_IN_TOOLS.has(raw);
}

/**
 * Tools whose permission card shows their complete input (the SDK description
 * would hide the expression). `browser_eval` runs agent-authored JavaScript, so
 * the user should be able to read it. It is otherwise permissioned like any
 * other tool, including Always Allow.
 */
/**
 * The host_exec permission request of the managed local daemon's tool group: decided per call, never remembered by
 * the generic Always Allow. The only standing approval is the scoped command-prefix allowlist (`hostExecPrefix.ts`).
 */
export const HOST_EXEC_PERMISSION_TOOL = 'host_exec';

/** True for a host_exec permission card under either name (`host_exec` or the daemon's `mcp__claude_threads__host_exec`). */
export function isHostExecPermission(toolName: string): boolean {
  return toolKey(toolName) === HOST_EXEC_PERMISSION_TOOL;
}

const FULL_INPUT_DETAIL_TOOL_KEYS: ReadonlySet<string> = new Set(['browser_eval']);

/** True when the card should show the tool's full input. */
function showsFullInput(toolName: string): boolean {
  return FULL_INPUT_DETAIL_TOOL_KEYS.has(toolKey(toolName));
}

/** False for requests that must be decided afresh every time (never "Always Allow"). */
export function canAlwaysAllow(toolName: string): boolean {
  // By bare key: the managed local daemon's card is named `mcp__claude_threads__host_exec`, not `host_exec`.
  const key = toolKey(toolName);
  return key !== HOST_EXEC_PERMISSION_TOOL && key !== 'sync_resolve_conflict';
}

/**
 * Detail text for a harness permission request. Full-input tools show
 * their complete input (the SDK description would hide the expression) up to a
 * generous cap; everything else keeps the SDK-provided description first.
 */
export function buildPermissionDetail(
  toolName: string,
  input: unknown,
  opts: { description?: string; decisionReason?: string; blockedPath?: string },
): string {
  if (showsFullInput(toolName)) return JSON.stringify(input).slice(0, 20000);
  return opts.description ?? opts.decisionReason ?? opts.blockedPath ?? JSON.stringify(input).slice(0, 4000);
}

function matchesAntigravityAndClaudeMcp(antigravityRest: string, claudeMcpName: string): boolean {
  const m = claudeMcpName.match(/^mcp__(.+?)__(.+)$/);
  if (!m) return false;
  const [, claudeServer, claudeTool] = m;
  if (!antigravityRest.endsWith(`_${claudeTool}`)) return false;
  const agyServer = antigravityRest.slice(0, antigravityRest.length - claudeTool.length - 1);
  if (!agyServer) return false;
  const norm = (s: string) => s.replace(/-/g, '_');
  if (norm(agyServer) === norm(claudeServer)) return true;
  if (claudeServer === 'claude_threads' && norm(agyServer) === 'agent_threads') return true;
  if (claudeServer.startsWith('claude_ai_')) {
    const connectorSlug = claudeServer.slice('claude_ai_'.length);
    if (connectorSlug && norm(agyServer).toLowerCase() === norm(connectorSlug).toLowerCase()) return true;
  }
  return false;
}

function isCrossHarnessEquivalentAllowed(requested: string, allowed: string): boolean {
  if (requested === allowed) return true;
  const agyReq = requested.match(/^Antigravity:\s*mcp_(.+)$/);
  if (agyReq) return matchesAntigravityAndClaudeMcp(agyReq[1].trim(), allowed);
  const agyAllowed = allowed.match(/^Antigravity:\s*mcp_(.+)$/);
  if (agyAllowed) return matchesAntigravityAndClaudeMcp(agyAllowed[1].trim(), requested);

  const hostReq = requested.match(/^Agent Threads:\s*(.+)$/);
  if (hostReq) return allowed === `mcp__claude_threads__${hostReq[1].trim()}`;
  const hostAllowed = allowed.match(/^Agent Threads:\s*(.+)$/);
  if (hostAllowed) return requested === `mcp__claude_threads__${hostAllowed[1].trim()}`;

  return false;
}

/**
 * True when a permission request may be resolved without showing a card:
 * first-party tools or a persisted "Always Allow".
 */
export function isPermissionPreApproved(toolName: string, alwaysAllowedTools: readonly string[]): boolean {
  if (!canAlwaysAllow(toolName)) return false;
  if (isTrustedBuiltInTool(toolName)) return true;
  return isToolInAllowedList(toolName, alwaysAllowedTools);
}

/** True when `toolName` equals, or is the other harness's name for, an entry of `allowed`. No canAlwaysAllow check. */
export function isToolInAllowedList(toolName: string, allowed: Iterable<string>): boolean {
  for (const a of allowed) if (isCrossHarnessEquivalentAllowed(toolName, a)) return true;
  return false;
}

/**
 * Buckets a tool name into a coarse "activity" category so consecutive
 * same-kind tool calls can be visually grouped in the finalized message view
 * (see groupToolCalls below). Reuses the same MCP-prefix-stripping logic as
 * getToolIcon so `mcp__server__Bash`-shaped names classify the same as bare
 * `Bash`.
 */
export type ActivityKind = 'exploring' | 'editing' | 'planning' | 'researching' | 'searching' | 'working';

export const ACTIVITY_LABELS: Record<ActivityKind, string> = {
  exploring: 'Exploring',
  editing: 'Editing',
  planning: 'Planning',
  researching: 'Researching',
  searching: 'Searching',
  working: 'Working',
};

export function getActivityKind(raw: string): ActivityKind {
  const { key } = normalizeToolName(raw);

  switch (key) {
    case 'Bash':
    case 'Read':
    case 'Grep':
    case 'Glob':
    case 'ImageView':
      return 'exploring';
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
    case 'ImageGeneration':
      return 'editing';
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'ExitPlanMode':
    case 'EnterPlanMode':
      return 'planning';
    case 'WebFetch':
    case 'WebSearch':
    case 'browser_navigate':
    case 'browser_snapshot':
    case 'browser_read_text':
    case 'browser_click':
    case 'browser_type':
    case 'browser_screenshot':
    case 'browser_status':
    case 'browser_close':
    case 'browser_resize':
    case 'browser_save_page':
    case 'browser_console':
    case 'browser_network':
    case 'browser_scroll':
    case 'browser_eval':
    case 'browser_request_handoff':
      return 'researching';
    case 'ToolSearch':
    case 'Agent':
      return 'searching';
    default:
      return 'working';
  }
}

/** One entry in the finalized-message tool-call rendering list. */
export type ToolCallGroup =
  | { kind: 'single'; tool: import('./types').ToolCallRecord }
  | { kind: 'group'; activityKind: ActivityKind; tools: import('./types').ToolCallRecord[] }
  /**
   * One in-app browser session: a run of consecutive `browser_*` calls that
   * ends at `browser_close`. Always an entry of its own, even for a single
   * call, and never folded into an activity group (see groupToolCalls and
   * trySingleMerge) so a session is rendered exactly once, as a card.
   */
  | { kind: 'browser'; tools: import('./types').ToolCallRecord[] };

/**
 * Chunks a flat list of tool calls into runs of consecutive same-activity-kind
 * calls. Runs of length >= 2 become a single collapsible 'group' entry;
 * isolated calls (no same-kind neighbor immediately before/after) stay as
 * 'single' entries so they render exactly as they always have — no pointless
 * one-item collapsibles. Pure function, no DOM access.
 */
export function groupToolCalls(tools: import('./types').ToolCallRecord[]): ToolCallGroup[] {
  const result: ToolCallGroup[] = [];
  let i = 0;
  while (i < tools.length) {
    // Browser sessions are carved out BEFORE activity-kind grouping so they are
    // never folded into a "Researching" group. A session runs from the first
    // browser_* call to browser_close (or the last browser call in the list).
    //
    // Non-browser tools (Bash sleeps, Reads, ...) interleaved between browser
    // calls do NOT end the session: they are deferred and emitted right after
    // the session card, so one session stays one card instead of a card per
    // browser burst.
    if (isBrowserTool(tools[i].name)) {
      const session: import('./types').ToolCallRecord[] = [];
      const deferred: import('./types').ToolCallRecord[] = [];
      let j = i;
      let closed = false;
      while (j < tools.length && !closed) {
        if (isBrowserTool(tools[j].name)) {
          session.push(tools[j]);
          closed = toolKey(tools[j].name) === 'browser_close';
          j++;
          continue;
        }
        let k = j;
        while (k < tools.length && !isBrowserTool(tools[k].name)) k++;
        if (k >= tools.length) break; // trailing non-browser tools: normal grouping
        deferred.push(...tools.slice(j, k));
        j = k;
      }
      result.push({ kind: 'browser', tools: session });
      if (deferred.length > 0) result.push(...groupToolCalls(deferred));
      i = j;
      continue;
    }
    const kind = getActivityKind(tools[i].name);
    let j = i + 1;
    while (j < tools.length && !isBrowserTool(tools[j].name) && getActivityKind(tools[j].name) === kind) {
      j++;
    }
    const run = tools.slice(i, j);
    if (run.length >= 2) {
      result.push({ kind: 'group', activityKind: kind, tools: run });
    } else {
      result.push({ kind: 'single', tool: run[0] });
    }
    i = j;
  }
  return result;
}

/**
 * Sequential grouping: every unbroken run of non-browser tool calls becomes ONE
 * group, whatever the commands are (a lone call is a group of one, so every
 * run reads the same). Browser sessions keep their own card. The group's
 * activity kind is the shared kind when uniform, otherwise 'working'.
 * Replaces the same-kind chunking + smoothing for rendering.
 */
export function groupToolRuns(tools: import('./types').ToolCallRecord[]): ToolCallGroup[] {
  const out: ToolCallGroup[] = [];
  let run: import('./types').ToolCallRecord[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const kinds = new Set(run.map(t => getActivityKind(t.name)));
    out.push({ kind: 'group', activityKind: kinds.size === 1 ? [...kinds][0] : 'working', tools: run });
    run = [];
  };
  for (const entry of groupToolCalls(tools)) {
    if (entry.kind === 'browser') { flush(); out.push(entry); }
    else run.push(...(entry.kind === 'single' ? [entry.tool] : entry.tools));
  }
  flush();
  return out;
}

/**
 * Deterministic key for a LIVE (in-progress) tool-call group's expand/collapse
 * state — used by ThreadsView's renderLiveToolCalls/renderToolGroup so a group
 * a user expands mid-turn stays expanded as more same-kind calls arrive and
 * the group is rebuilt on every debounced re-render.
 *
 * Unlike a finalized group's key (which hashes every member's toolUseId — see
 * ThreadsView.toolGroupKey), a live group's tool list keeps growing as the
 * turn progresses, so the full member list isn't a stable identity. The FIRST
 * call's id is stable though: groupToolCalls scans left-to-right and only
 * ever extends a run at the tail or starts a new one — it never reinterprets
 * an earlier boundary — so pairing the first call's id with the activity kind
 * uniquely and durably identifies "this run" across rebuilds. A kind change
 * always starts a new run (and therefore a new key), matching groupToolCalls'
 * own chunking rule.
 */
export function liveToolGroupKey(tools: import('./types').ToolCallRecord[]): string {
  const first = tools[0];
  return `${first.toolUseId ?? first.timestamp ?? ''}:${getActivityKind(first.name)}`;
}

/**
 * Identity of a browser session across live re-renders AND finalization.
 * Anchored on the FIRST call of the session, which never changes as the
 * session grows (groupToolCalls only extends a run at its tail), so a single
 * expand/collapse set serves both the live and the persisted render.
 */
export function browserSessionKey(tools: import('./types').ToolCallRecord[]): string {
  const first = tools[0];
  return `browser:${first.toolUseId ?? first.timestamp ?? ''}`;
}

/**
 * Smooths groupToolCalls()'s output by folding short off-kind interruptions
 * back into their surrounding same-kind groups. A normal coding loop
 * (Read→Edit→Read→TaskUpdate→Bash→...) flips activity kind constantly, so
 * groupToolCalls() alone produces many short runs rendered as flat sibling
 * entries — collapsed-but-numerous is still visual clutter. This folds a
 * short (<=2 tool) interstitial entry into one merged group when it's
 * sandwiched between two 'group' entries of the SAME activity kind, then
 * repeats until no more merges apply (a fixed-point loop), since one merge
 * can expose a new mergeable triple next door.
 *
 * Notes on the merge rule (see trySingleMerge):
 *
 * 1. Checking only `left.activityKind === right.activityKind` (not `mid`'s
 *    kind) is sufficient: groupToolCalls()'s own output never has two
 *    adjacent same-kind entries — by construction, it chunks the flattest
 *    consecutive run of one activity kind into a single entry before moving
 *    on — so `mid` can never already equal both its neighbors' kind. There's
 *    nothing to additionally exclude by inspecting `mid`.
 *
 * 2. v1 limitation: only a SINGLE short interstitial entry merges per step.
 *    Two consecutive short entries between two same-kind groups
 *    (`group, single, single, group`) do NOT merge — neither individually
 *    satisfies "sandwiched between two `kind:'group'` entries" until the
 *    other one is gone first, and trySingleMerge only removes one interstitial
 *    per call. This is a deliberate, documented scope boundary, not a bug.
 *
 * 3. Termination: each successful merge shrinks the array by exactly 2 (the
 *    interstitial entry and one of its neighboring group entries collapse
 *    into the single merged group). So the fixed-point loop terminates in at
 *    most ⌊(n-1)/2⌋ iterations for an input of length n.
 *
 * When no merge applies, returns the ORIGINAL `entries` reference unchanged
 * (a true no-op) so callers can rely on `===` identity.
 */
export function smoothToolGroups(entries: ToolCallGroup[]): ToolCallGroup[] {
  let current = entries;
  while (true) {
    const merged = trySingleMerge(current);
    if (merged === null) return current; // fixed point — return ORIGINAL reference, true no-op
    current = merged;
  }
}

function trySingleMerge(entries: ToolCallGroup[]): ToolCallGroup[] | null {
  for (let i = 1; i < entries.length - 1; i++) {
    const left = entries[i - 1];
    const mid = entries[i];
    const right = entries[i + 1];
    if (left.kind !== 'group' || right.kind !== 'group') continue;
    if (left.activityKind !== right.activityKind) continue;
    // A browser session card is never folded into an activity group.
    if (mid.kind === 'browser') continue;
    const midTools = mid.kind === 'single' ? [mid.tool] : mid.tools;
    if (midTools.length > 2) continue;
    const mergedGroup: ToolCallGroup = {
      kind: 'group',
      activityKind: left.activityKind,
      tools: [...left.tools, ...midTools, ...right.tools],
    };
    return [...entries.slice(0, i - 1), mergedGroup, ...entries.slice(i + 2)];
  }
  return null;
}

/**
 * Picks the tool call to show as "currently executing" in a live-updating
 * header (see ThreadsView.renderOuterToolWrap). The last still-`pending` call
 * is the actual in-flight one; if nothing is pending (e.g. the burst has
 * fully resolved but the turn hasn't finalized yet), falls back to the last
 * call overall so the header still shows something relevant.
 */
export function pickCurrentTool(tools: import('./types').ToolCallRecord[]): import('./types').ToolCallRecord | null {
  if (tools.length === 0) return null;
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i].status === 'pending') return tools[i];
  }
  return tools[tools.length - 1];
}

/**
 * Entry-count threshold above which the finalized/live tool-call list gets a
 * second collapsible "outer wrap" tier (see ThreadsView.renderOuterToolWrap),
 * wrapping the whole post-smoothing entry list instead of leaving it as many
 * flat sibling groups/pills. `> 7` is deliberately calibrated to leave every
 * existing screenshot scene in test/screenshots/tool-call-grouping.spec.ts
 * unchanged: the `thread-tool-grouping` fixture produces exactly 7 entries
 * after groupToolCalls/smoothToolGroups and must stay in the flat
 * (non-wrapped) render path, while the 50-call live-burst fixture collapses
 * to exactly 1 entry via groupToolCalls alone and was never a candidate for
 * wrapping in the first place.
 *
 * Deliberately NOT combined with a raw-tool-count OR-clause — that was
 * considered and rejected because it would force the 50-call single-group
 * fixture behind a redundant second collapse with nothing new to show; entry
 * count (not raw tool count) is the only signal that matters for "is this
 * list itself too long to scan."
 */
export const OUTER_WRAP_ENTRY_THRESHOLD = 7;

export function shouldWrapOuter(entries: ToolCallGroup[]): boolean {
  return entries.length > OUTER_WRAP_ENTRY_THRESHOLD;
}

/**
 * Merges adjacent tool-only assistant messages into single synthetic rows for
 * RENDERING purposes only — it never touches `thread.messages` itself.
 *
 * Context: a fix to ThreadSession.pumpMessages (see commit 7b7d4fb) now
 * persists every tool-only SDK assistant message (no narration text) as its
 * own `ChatMessage` in `thread.messages`, one per real SDK turn — correct for
 * data integrity, but it means a typical Read → Edit → Bash agentic chain
 * produces a separate persisted message per step. groupToolCalls() only ever
 * collapses calls *within* one message's `toolCalls` array, so with one call
 * per message there's nothing for it to group, and the view fragments into a
 * full-height `.ct-message` row per tool call.
 *
 * This function re-merges those adjacent single-tool-call rows back into one
 * row for display, so groupToolCalls() has a multi-call array to work with
 * again — a run of tool-only assistant messages renders as it did before the
 * persistence fix: a handful of collapsible activity groups, not one row per
 * step.
 *
 * A run boundary is any message where `role !== 'assistant' || content !== ''`
 * — real narration, user messages, and `role: 'compact'` dividers all break a
 * run, so merging never spans a real turn boundary or a message that
 * legitimately carries both text and tool calls.
 *
 * Pure and side-effect free: call fresh on every render, never cache the
 * output. Runs of length 1 pass through as the *original object reference*
 * (a true no-op) so callers can rely on `===` identity for those rows; runs of
 * length >= 2 collapse into one freshly-allocated synthetic `ChatMessage`
 * whose `id`/`timestamp` come from the first message in the run, so a merged
 * row's identity stays stable across re-renders as long as the run's first
 * message stays the same — which is exactly how a live run grows (new tool
 * calls append at the tail, the first message in the run never changes).
 */
export function mergeAdjacentToolOnlyMessages(
  messages: import('./types').ChatMessage[],
): import('./types').ChatMessage[] {
  const result: import('./types').ChatMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role !== 'assistant' || msg.content !== '') {
      result.push(msg);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < messages.length && messages[j].role === 'assistant' && messages[j].content === '') {
      j++;
    }
    const run = messages.slice(i, j);
    if (run.length === 1) {
      result.push(run[0]);
    } else {
      const toolCalls: import('./types').ToolCallRecord[] = [];
      const toolResultImages: NonNullable<import('./types').ChatMessage['toolResultImages']> = [];
      let cost: number | undefined;
      for (const m of run) {
        if (m.toolCalls && m.toolCalls.length > 0) toolCalls.push(...m.toolCalls);
        if (m.toolResultImages && m.toolResultImages.length > 0) toolResultImages.push(...m.toolResultImages);
        if (m.cost !== undefined) cost = m.cost;
      }
      const merged: import('./types').ChatMessage = {
        id: run[0].id,
        timestamp: run[0].timestamp,
        role: 'assistant',
        content: '',
        toolCalls,
      };
      if (toolResultImages.length > 0) merged.toolResultImages = toolResultImages;
      if (cost !== undefined) merged.cost = cost;
      result.push(merged);
    }
    i = j;
  }
  return result;
}

// ─── Tool-call display style + row/group formatting ──────────────────────────
// Pure helpers behind the "Tool call style" setting (chips | tree | cards).
// The DOM is shared by all three styles; these functions only decide TEXT.

export type ToolCallStyle = 'chips' | 'tree' | 'cards';
export const TOOL_CALL_STYLES: readonly ToolCallStyle[] = ['chips', 'tree', 'cards'];
export const DEFAULT_TOOL_CALL_STYLE: ToolCallStyle = 'tree';

/** Coerce an arbitrary persisted value to a valid style (default: tree). */
export function normalizeToolCallStyle(value: unknown): ToolCallStyle {
  return (TOOL_CALL_STYLES as readonly unknown[]).includes(value) ? (value as ToolCallStyle) : DEFAULT_TOOL_CALL_STYLE;
}

/** Root-element class for a style: `ct-tools-chips|tree|cards`. */
export function toolCallStyleClass(style: ToolCallStyle): string {
  return `ct-tools-${style}`;
}

export interface ToolPathContext {
  /** Absolute vault root (no trailing slash needed). Paths under it become vault-relative. */
  vaultRoot?: string;
  /** Home directory. Absolute paths under it (but outside the vault) become `~/...`. */
  home?: string;
}

export interface FormattedToolPath {
  /** Directory part including trailing slash ('' for a bare filename). Rendered dim. */
  dir: string;
  /** Filename (or last segment). Rendered bright. */
  file: string;
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** Vault-relative when inside the vault, `~/...` when elsewhere under home, else unchanged. */
export function formatToolPath(raw: string, ctx: ToolPathContext = {}): FormattedToolPath {
  let p = raw.trim();
  const vault = ctx.vaultRoot ? stripTrailingSlash(ctx.vaultRoot) : '';
  const home = ctx.home ? stripTrailingSlash(ctx.home) : '';
  if (vault && (p === vault || p.startsWith(vault + '/'))) {
    p = p === vault ? '/' : p.slice(vault.length + 1);
  } else if (home && (p === home || p.startsWith(home + '/'))) {
    p = '~' + p.slice(home.length);
  }
  const idx = p.lastIndexOf('/');
  if (idx < 0) return { dir: '', file: p };
  return { dir: p.slice(0, idx + 1), file: p.slice(idx + 1) };
}

const PATH_TOOL_KEYS: ReadonlySet<string> = new Set([
  'Read', 'Edit', 'Write', 'NotebookEdit', 'navigate_to_file', 'workspace_navigate_to_file',
  'get_backlinks', 'get_outgoing_links', 'get_note_metadata', 'vault_get_backlinks',
  'vault_get_outgoing_links', 'vault_get_note_metadata', 'set_working_directory',
]);

export interface ToolRowSummary {
  /** True when `dir`/`file` should render as a path (dim dir + bright file). */
  isPath: boolean;
  dir: string;
  /** Filename for paths, otherwise the full plain text. */
  main: string;
}

/** Splits a tool call's summary into dim/bright parts. Non-path summaries pass through untouched. */
export function formatToolRowSummary(toolName: string, summary: string, ctx: ToolPathContext = {}): ToolRowSummary {
  const text = summary ?? '';
  const looksAbsolute = /^(\/|~\/)\S*$/.test(text.trim());
  if (text && (PATH_TOOL_KEYS.has(toolKey(toolName)) || looksAbsolute) && !/\n/.test(text)) {
    const { dir, file } = formatToolPath(text, ctx);
    return { isPath: true, dir, main: file };
  }
  return { isPath: false, dir: '', main: text };
}

export interface ToolGroupSummary {
  /** One-line label, e.g. "Read 3 files". */
  label: string;
  /** True when `label` already states the count (so chips must not append "3×"). */
  countInLabel: boolean;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `${n} ${one}` : `${n} ${many}`;
}

/** One-line summary of a finished group, derived from its member tools. */
export function summarizeToolGroup(
  activityKind: ActivityKind,
  tools: import('./types').ToolCallRecord[],
): ToolGroupSummary {
  const keys = tools.map(t => toolKey(t.name));
  const count = (pred: (k: string) => boolean) => keys.filter(pred).length;
  const n = tools.length;
  const inLabel = (label: string): ToolGroupSummary => ({ label, countInLabel: true });
  // Mixed run (e.g. reads then edits then MCP calls): summarize each kind in
  // order of first appearance, "Read 2 files, edited 1 file".
  const byKind = new Map<ActivityKind, import('./types').ToolCallRecord[]>();
  for (const t of tools) {
    const k = getActivityKind(t.name);
    byKind.set(k, [...(byKind.get(k) ?? []), t]);
  }
  if (byKind.size > 1) {
    if (byKind.size > 3) return inLabel(`Ran ${plural(n, 'tool', 'tools')}`);
    const parts = [...byKind.entries()].map(([k, ts]) => summarizeToolGroup(k, ts).label);
    return inLabel(parts.map((p, i) => (i === 0 ? p : p.charAt(0).toLowerCase() + p.slice(1))).join(', '));
  }
  const bare = (label: string): ToolGroupSummary => ({ label, countInLabel: false });

  switch (activityKind) {
    case 'exploring': {
      const reads = count(k => k === 'Read' || k === 'ImageView');
      const searches = count(k => k === 'Grep' || k === 'Glob');
      const cmds = count(k => k === 'Bash');
      const parts: string[] = [];
      if (reads) parts.push(`read ${plural(reads, 'file', 'files')}`);
      if (searches) parts.push(`searched ${plural(searches, 'pattern', 'patterns')}`);
      if (cmds) parts.push(`ran ${plural(cmds, 'command', 'commands')}`);
      const joined = parts.join(', ');
      return inLabel(joined.charAt(0).toUpperCase() + joined.slice(1));
    }
    case 'editing': {
      const gen = count(k => k === 'ImageGeneration');
      if (gen === n) return inLabel(`Generated ${plural(n, 'image', 'images')}`);
      const wrote = count(k => k === 'Write');
      if (wrote === n) return inLabel(`Wrote ${plural(n, 'file', 'files')}`);
      return inLabel(`Edited ${plural(n, 'file', 'files')}`);
    }
    case 'planning':
      return inLabel(`Updated the plan (${plural(n, 'step', 'steps')})`);
    case 'researching': {
      const browser = count(k => k.startsWith('browser_'));
      if (browser === n) return inLabel(`Browsed ${plural(n, 'page', 'pages')}`);
      const web = count(k => k === 'WebSearch');
      if (web === n) return inLabel(`Searched the web ${n}×`);
      return inLabel(`Researched online (${plural(n, 'call', 'calls')})`);
    }
    case 'searching':
      return inLabel(`Looked up ${plural(n, 'tool', 'tools')}`);
    default: {
      const searchKeys = new Set(['search_vault', 'vault_search']);
      if (keys.every(k => searchKeys.has(k))) return bare('Searched the vault');
      const first = keys[0];
      if (keys.every(k => k === first)) return bare(formatToolName(tools[0].name).replace(/^./, c => c.toUpperCase()));
      return inLabel(`Ran ${plural(n, 'tool', 'tools')}`);
    }
  }
}
