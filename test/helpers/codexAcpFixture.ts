import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** One recorded line of test/fixtures/codex-acp/<scenario>.jsonl (`out` = client to agent, `in` = agent to client). */
export interface FixtureEntry { dir: 'out' | 'in' | 'note'; ms: number; frame: any }

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'codex-acp');

export function loadCodexAcpFixture(name: string): FixtureEntry[] {
  return fs.readFileSync(path.join(dir, `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** The recorded response (`result` or `error` frame) to the nth client request of `method`. */
export function recordedResponse(entries: FixtureEntry[], method: string, nth = 0): any {
  const request = entries.filter((e) => e.dir === 'out' && e.frame.method === method && e.frame.id !== undefined)[nth];
  if (!request) throw new Error(`fixture has no ${method} request #${nth}`);
  const response = entries.find((e) => e.dir === 'in' && e.frame.id === request.frame.id && e.frame.method === undefined);
  if (!response) throw new Error(`fixture has no response to ${method}`);
  return response.frame;
}

/**
 * Everything the agent sent after the nth client request of `method` up to (not including) the next client
 * `session/prompt`. For `session/prompt` this is the turn: updates, agent requests and finally the prompt's response.
 */
export function agentFramesAfter(entries: FixtureEntry[], method: string, nth = 0): { requestId: number; frames: any[] } {
  const starts = entries.map((e, i) => (e.dir === 'out' && e.frame.method === method && e.frame.id !== undefined ? i : -1)).filter((i) => i >= 0);
  const start = starts[nth];
  if (start === undefined) throw new Error(`fixture has no ${method} request #${nth}`);
  const nextPrompt = entries.findIndex((e, i) => i > start && e.dir === 'out' && e.frame.method === 'session/prompt');
  const slice = entries.slice(start + 1, nextPrompt < 0 ? undefined : nextPrompt);
  return { requestId: entries[start].frame.id, frames: slice.filter((e) => e.dir === 'in').map((e) => e.frame) };
}
