/**
 * Harness-neutral ACP tool-call helpers: the wire shape, edited-path extraction, diff rendering for approval cards, and
 * a default one-line summary. Pure (no Node built-ins, no Obsidian), so it stays in the daemon-safe core closure.
 * Adapters layer their own naming/summary on top (see `AcpAgentProfile`).
 */

export interface AcpToolCall {
  toolCallId?: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
  locations?: Array<{ path?: string }>;
  content?: Array<Record<string, any>>;
}

/** ACP tool kinds that change files. */
export const ACP_EDIT_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

export function firstSummaryLine(value: unknown, maxChars = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  return line ? line.slice(0, maxChars) : undefined;
}

/**
 * Every file path a tool call touches, from its diffs first, locations second, and an adapter-supplied raw-argument
 * path (`fallbackPath`) third.
 */
export function acpEditedPaths(tool: AcpToolCall, fallbackPath?: (tool: AcpToolCall) => string | undefined): string[] {
  const paths = new Set<string>();
  for (const item of tool.content ?? []) if (item?.type === 'diff' && typeof item.path === 'string' && item.path) paths.add(item.path);
  if (paths.size === 0) for (const location of tool.locations ?? []) if (typeof location.path === 'string' && location.path) paths.add(location.path);
  if (paths.size === 0 && fallbackPath) {
    const rawPath = fallbackPath(tool);
    if (typeof rawPath === 'string' && rawPath.trim()) paths.add(rawPath.trim());
  }
  return [...paths];
}

const MAX_DIFF_DETAIL_CHARS = 4000;

/** Plain-text rendering of ACP diff content for the approval card. A missing `oldText` means a new file. */
export function acpDiffDetail(content: AcpToolCall['content']): string {
  const blocks: string[] = [];
  for (const item of content ?? []) {
    if (item?.type !== 'diff' || typeof item.newText !== 'string') continue;
    const header = `${item.path ?? 'file'}${typeof item.oldText === 'string' ? '' : ' (new file)'}`;
    const removed = typeof item.oldText === 'string' && item.oldText ? item.oldText.replace(/\n$/, '').split('\n').map((line: string) => `- ${line}`) : [];
    const added = item.newText ? item.newText.replace(/\n$/, '').split('\n').map((line: string) => `+ ${line}`) : [];
    blocks.push([header, ...removed, ...added].join('\n'));
  }
  const text = blocks.join('\n\n');
  return text.length > MAX_DIFF_DETAIL_CHARS ? `${text.slice(0, MAX_DIFF_DETAIL_CHARS)}\n…` : text;
}

/** Generic one-line card summary: the command for a shell call, the file for an edit/read, else the agent's title. */
export function defaultAcpToolSummary(tool: AcpToolCall): string {
  const input = tool.rawInput ?? tool.args ?? {};
  const command = input.CommandLine ?? input.command;
  if (tool.kind === 'execute' && typeof command === 'string' && command.trim()) {
    return command.trim().split('\n')[0].slice(0, 200);
  }
  const file = tool.locations?.find((location) => typeof location.path === 'string' && location.path)?.path
    ?? firstSummaryLine(input.Path ?? input.path ?? input.TargetFile ?? input.DirectoryPath);
  if (ACP_EDIT_KINDS.has(tool.kind ?? '') && file) return file;
  if (tool.title?.trim()) return tool.title.trim();
  return file ?? tool.name ?? 'tool';
}
