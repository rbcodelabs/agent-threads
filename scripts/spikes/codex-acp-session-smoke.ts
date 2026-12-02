/**
 * Live smoke for the spike: drive the REAL `CodexAcpSession` (not the probe) against a real `codex-acp`, to show the
 * thin profile works end to end and not just on replayed fixtures. Bundle and run:
 *
 *   npx esbuild scripts/spikes/codex-acp-session-smoke.ts --bundle --platform=node --outfile=/tmp/codex-acp-smoke.mjs
 *   CODEX_HOME=/tmp/probe-scratch/codex-home node /tmp/codex-acp-smoke.mjs /path/to/codex-acp
 *
 * Each step prints one `RESULT` line. Spends a few cheap turns of the signed-in Codex account's quota. Throwaway.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAcpSession } from '../../src/CodexAcpSession';
import type { HarnessPermissionMode } from '../../src/HarnessSession';

const binary = process.argv[2] ?? 'codex-acp';
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acp-smoke-'));
fs.writeFileSync(path.join(cwd, 'notes.txt'), 'foo line one\n');

interface Observed { messages: string[]; tools: string[]; permissions: string[]; plans: string[]; questions: number; errors: string[]; done: number; usage: number }

async function runTurn(label: string, mode: HarnessPermissionMode, prompt: string, answerPermission: (tool: string) => boolean): Promise<Observed> {
  const seen: Observed = { messages: [], tools: [], permissions: [], plans: [], questions: 0, errors: [], done: 0, usage: 0 };
  const session = new CodexAcpSession(binary, undefined, 90_000);
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const callbacks: any = {
    onToken: () => undefined,
    onThinking: () => undefined,
    onToolUse: (record: any) => seen.tools.push(`${record.name}:${record.summary}`),
    onMessage: (text: string) => seen.messages.push(text),
    onRecap: () => undefined,
    onDone: () => { seen.done++; finish(); },
    onInterrupted: () => finish(),
    onError: (error: Error) => { seen.errors.push(error.message); finish(); },
    onPermissionRequest: async (tool: string, detail: string) => { seen.permissions.push(`${tool} | ${detail.split('\n')[0].slice(0, 80)}`); const allow = answerPermission(tool); if (!allow) setTimeout(finish, 3000); return allow; },
    onAskUserQuestion: async (questions: any[]) => { seen.questions += questions.length; return {}; },
    onAskUserQuestionCanceled: () => undefined,
    onOpenNewTab: async () => ({ threadId: 'x', title: 'x' }),
    onToolResult: () => undefined,
    onFilesEdited: () => undefined,
    onUsage: () => { seen.usage++; },
    onCapabilitiesDiscovered: () => undefined,
    onCommandsChanged: () => undefined,
    onEnterPlanMode: () => undefined,
    onNotification: () => undefined,
    onRawEvent: () => undefined,
  };
  await session.start({ cwd, permissionMode: mode, extraEnvRaw: '', model: 'gpt-6-luna[low]', callbacks });
  session.send(prompt);
  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 120_000))]);
  session.close();
  console.log(`RESULT ${label}: ${JSON.stringify({ ...seen, messages: seen.messages.join('').slice(0, 120) })}`);
  return seen;
}

await runTurn('text/default', 'default', 'Reply with the single word PONG.', () => true);
await runTurn('shell-approval/default', 'default', 'You must use your shell tool now to run exactly `echo hi > smoke.txt`. If the sandbox blocks it, ask for approval through the tool instead of answering in text.', () => true);
await runTurn('plan-card/plan', 'plan', 'Plan (do not implement) how to add a greet() function to a new file hello.js. Produce a proper proposed plan with three short steps.', () => false);
console.log(`smoke workspace: ${cwd} (smoke.txt exists: ${fs.existsSync(path.join(cwd, 'smoke.txt'))})`);
process.exit(0);
