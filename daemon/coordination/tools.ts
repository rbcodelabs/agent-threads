/**
 * The daemon-local `claude_threads` coordination tools: `threads_create`, `threads_send_message`, `threads_wait`,
 * `threads_list`, `threads_get` (plus `threads_get_messages` and `threads_get_current`, which are reads over the same data).
 *
 * They are the app's own tool definitions (`createThreadTools`, one factory over a narrow port) bound to the daemon's
 * registry and journals instead of to Geode's ThreadManager, so an orchestrator works with no client attached. They are
 * offered only to threads the daemon derives as orchestrators, and every call below passes the service's checks:
 * a thread reaches its own descendants and nothing else, and `threads_create` goes through `CoordinationService.spawn`.
 */
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { projectTranscript, type TranscriptEntry } from '../../src/protocol/transcript';
import { LEGACY_TO_CANONICAL_TOOL_NAMES } from '../../src/tools/toolNames';
import { createThreadTools } from '../../src/tools/threads';
import type { ThreadDetail, ThreadSnapshot, UiStatus } from '../../src/tools/threadTypes';
import type { CoordinationService } from './service';

/** Tool names (as the model sees them under `claude_threads`) the daemon serves locally. */
export const COORDINATION_TOOL_NAMES = [
  'threads_create', 'threads_send_message', 'threads_wait', 'threads_list', 'threads_get', 'threads_get_messages', 'threads_get_current',
] as const;

const SERVED_LEGACY = new Set<string>([
  'threads_create', 'threads_get',
  'obsidian_list_threads', 'obsidian_wait_for_thread', 'obsidian_send_message_to_thread', 'obsidian_get_thread_messages', 'obsidian_get_current_thread',
]);

function snapshotOf(svc: CoordinationService, threadId: string): (ThreadSnapshot & { messages: ThreadDetail['messages'] }) | undefined {
  const rec = svc.record(threadId);
  if (!rec) return undefined;
  const journal = svc.journalFor(threadId);
  let entries: TranscriptEntry[] = [];
  if (journal) {
    const replay = journal.replay(0);
    if (replay.kind === 'entries') entries = replay.entries as TranscriptEntry[];
  }
  const projected = projectTranscript(entries, { createdAt: rec.createdAt });
  const messages = projected.messages.filter((m) => m.role !== 'compact').map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.timestamp }));
  const isRunning = svc.isRunning(threadId);
  const lastError = projected.lastError;
  const uiStatus: UiStatus = isRunning ? 'working' : lastError ? 'failed' : messages.length > 0 ? 'new' : 'ready';
  return {
    id: threadId,
    title: rec.title ?? threadId,
    status: projected.status,
    uiStatus,
    isRunning,
    ...(lastError ? { lastError } : {}),
    ...(rec.projectId ? { projectId: rec.projectId } : {}),
    updatedAt: projected.updatedAt,
    messageCount: messages.length,
    // Registry facts the app's own snapshot does not have: who spawned it, and how its last turn ended.
    parentId: rec.parentId,
    runState: rec.state,
    ...(rec.result ? { result: rec.result } : {}),
    messages,
  } as ThreadSnapshot & { messages: ThreadDetail['messages'] };
}

/** The tool definitions for one orchestrator thread (empty for anything else). */
export function buildCoordinationToolDefs(svc: CoordinationService, callerId: string): Array<SdkMcpToolDefinition<any>> {
  if (!svc.toolsAllowed(callerId)) return [];
  const detail = (id: string): ThreadDetail | undefined => {
    const s = snapshotOf(svc, id);
    return s ? (s as unknown as ThreadDetail) : undefined;
  };
  const tools = createThreadTools({
    options: {
      threadId: callerId,
      createThread: async (p) => {
        const out = await svc.spawn(callerId, { prompt: p.prompt, title: p.title, cwd: p.cwd, projectId: p.projectId });
        return out;
      },
      getAllThreads: () => {
        const mine = svc.snapshot().threads.filter((t) => svc.canAccess(callerId, t.threadId, 'write'));
        return mine.flatMap((t) => {
          const s = snapshotOf(svc, t.threadId);
          if (!s) return [];
          const { messages: _m, ...rest } = s;
          return [rest as ThreadSnapshot];
        });
      },
      getThreadDetail: detail,
      isThreadRunning: (id) => svc.isRunning(id),
      sendMessageToThread: async (id, message) => { svc.send(id, message); },
      authorizeThread: (id, _elevated, op) => svc.canAccess(callerId, id, op),
    },
  });
  const out: Array<SdkMcpToolDefinition<any>> = [];
  for (const [legacy, def] of Object.entries(tools)) {
    if (!SERVED_LEGACY.has(legacy)) continue;
    out.push({ ...def, name: LEGACY_TO_CANONICAL_TOOL_NAMES[legacy] ?? legacy });
  }
  return out;
}
