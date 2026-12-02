import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AntigravitySession } from '../../src/AntigravitySession';
import { spawnAcpChannel, type AcpLauncher } from '../../src/AcpClient';
import type { HarnessSessionOptions } from '../../src/HarnessSession';
import type { SessionCallbacks } from '../../src/ClaudeSession';

/**
 * Characterization of the ORDER in which AntigravitySession fires session callbacks. The AcpSession extraction moved
 * code between classes; these pin the observable sequence (not only the final sets) for a plain turn, an edit with a
 * permission prompt, a 1.5.8 post-ACP wakeup, and a 1.5.11 out-of-turn wakeup.
 */
const AGENT = path.resolve(__dirname, '../helpers/fake-acp-agent.mjs');
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function make(env: Record<string, string> = {}, brain: Record<string, number> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-order-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const brainDir = path.join(root, 'brain');
  const logFile = path.join(root, 'log.jsonl');
  const log: string[] = [];
  const preview = (text: string) => JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text);
  const callbacks = {
    onToken: (t: string) => log.push(`token ${preview(t)}`),
    onThinking: (t: string) => log.push(`thinking ${preview(t)}`),
    onToolUse: (r: any) => log.push(`toolUse ${r.toolUseId} ${r.name}`),
    onMessage: (c: string, tools: Array<{ toolUseId: string }>) => log.push(`message ${preview(c)} [${tools.map((t) => t.toolUseId).join(',')}]`),
    onRecap: () => undefined,
    onDone: (_sid: string, _c: number, _n: number, meta?: unknown) => log.push(`done ${JSON.stringify(meta ?? null)}`),
    onInterrupted: () => log.push('interrupted'),
    onError: (e: Error) => log.push(`error ${e.message}`),
    onPermissionRequest: async (tool: string) => { log.push(`permission ${tool}`); return true; },
    onAskUserQuestion: async () => ({}),
    onOpenNewTab: async () => ({ threadId: 'x', title: 'x' }),
    onToolResult: (id: string, status: string) => log.push(`toolResult ${id} ${status}`),
    onFilesEdited: (paths: string[]) => log.push(`filesEdited ${paths.join(',')}`),
    onTaskStarted: (id: string) => log.push(`taskStarted ${id}`),
    onTaskProgress: (id: string) => log.push(`taskProgress ${id}`),
    onTaskUpdated: (id: string, patch: any) => log.push(`taskUpdated ${id} ${patch.status}`),
    onTaskNotification: (id: string, status: string) => log.push(`taskNotification ${id} ${status}`),
    onUsage: () => log.push('usage'),
    onRawEvent: () => undefined,
    onCapabilitiesDiscovered: () => undefined,
    onCommandsChanged: () => undefined,
    onEnterPlanMode: () => undefined,
    onNotification: () => undefined,
  } as unknown as SessionCallbacks;
  const allEnv = { FAKE_ACP_LOG: logFile, FAKE_ACP_BRAIN_DIR: brainDir, ...env };
  const options: HarnessSessionOptions = {
    cwd: process.cwd(),
    permissionMode: 'default',
    extraEnvRaw: Object.entries(allEnv).map(([k, v]) => `${k}=${v}`).join('\n'),
    callbacks,
  };
  const launcher: AcpLauncher = (o) => spawnAcpChannel({ ...o, binaryPath: process.execPath, args: [AGENT] });
  const session = new AntigravitySession('agy', launcher, 15_000, { brainDir, pollIntervalMs: 15, wakeupGraceMs: 150, ...brain });
  cleanup.push(() => session.close());
  const doneCount = () => log.filter((line) => line.startsWith('done')).length;
  const appendBrain = (id: string, steps: Record<string, unknown>[]) => {
    const dir = path.join(brainDir, id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'transcript_full.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  };
  const sessionId = () => {
    const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return lines.find((m: any) => m.method === 'session/prompt')?.params.sessionId as string;
  };
  return { session, options, log, doneCount, appendBrain, sessionId };
}

describe('AntigravitySession callback order (characterization)', () => {
  it('plain text turn', async () => {
    const h = make();
    await h.session.start(h.options);
    h.session.send('TEXT hello');
    await vi.waitFor(() => expect(h.doneCount()).toBe(1), { timeout: 10_000 });
    expect(h.log).toMatchSnapshot();
  });

  it('edit turn with a permission prompt', async () => {
    const h = make();
    await h.session.start(h.options);
    h.session.send('EDIT please');
    await vi.waitFor(() => expect(h.doneCount()).toBe(1), { timeout: 10_000 });
    expect(h.log).toMatchSnapshot();
  });

  it('1.5.8 post-ACP wakeup', async () => {
    const h = make({}, { wakeupGraceMs: 2_000 });
    await h.session.start(h.options);
    h.session.send('SUBAGENT_BRAIN investigate auth');
    await vi.waitFor(() => expect(h.log.some((l) => l.startsWith('taskStarted'))).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(h.log.some((l) => l.startsWith('message "Waiting'))).toBe(true), { timeout: 10_000 });
    const sid = h.sessionId();
    h.appendBrain('child-sub-1', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ id: 'c2', name: 'send_message', args: { Recipient: sid, Message: 'done' } }] },
      { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Message sent.' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Completed auth audit.' },
    ]);
    await vi.waitFor(() => expect(h.log).toContain('taskNotification child-sub-1 completed'), { timeout: 10_000 });
    h.appendBrain(sid, [
      { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T07:00:00Z sender=child-sub-1\nx\n</SYSTEM_MESSAGE>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Applying fix now.', tool_calls: [{ id: 'wake-edit-1', name: 'edit_file', args: { Path: '/repo/src/auth.ts' } }] },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement.' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Auth fix complete.' },
    ]);
    await vi.waitFor(() => expect(h.doneCount()).toBe(1), { timeout: 10_000 });
    // The brain poll that registers the first child races stdout delivery of the first turn, so only its presence
    // (not its position relative to the ACP turn's own events) is pinned.
    expect(h.log).toContain('taskStarted child-sub-1');
    expect(h.log.filter((line) => line !== 'taskStarted child-sub-1')).toMatchSnapshot();
  });

  it('1.5.11 out-of-turn wakeup', async () => {
    const h = make({ FAKE_ACP_SERVER_VERSION: '1.5.11', FAKE_ACP_SPONTANEOUS_DELAY_MS: '60' }, { wakeupGraceMs: 60 });
    await h.session.start(h.options);
    h.session.send('SPONTANEOUS_DAEMON_1511');
    await vi.waitFor(() => expect(h.doneCount()).toBe(2), { timeout: 10_000 });
    expect(h.log).toMatchSnapshot();
  });
});
