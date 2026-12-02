#!/usr/bin/env node
/**
 * End-to-end proof of the daemon-native coordination plane (Phase 1) against the BUNDLE (dist/agent-threads.cjs) run with
 * plain `node`, the scripted fake harness, and a throwaway data directory. Build first: `npm run build:daemon`.
 *
 *   npm run e2e:coordination
 *
 * Scenario A (coordination.enabled, with a grant):
 *   1. An orchestrator thread is told, once, to create workers, and the ONLY client disconnects before the tool calls happen
 *      (`/mcp delay=...`). The orchestrator spawns workers through `/mcp claude_threads threads_create` against the daemon.
 *      No client is attached to any thread channel while they run; progress is read through `coordination.state`.
 *   2. The workers run to completion; one worker is left running (`/hang`) and the orchestrator is left blocked in
 *      `threads_wait` on it, so the orchestrator turn is in flight too.
 *   3. kill -9 the daemon. Restart it on the same data directory.
 *   4. The registry, the parent/child links, the finished workers' results and every journal are intact; the in-flight turns are
 *      closed out; the orchestrator can be re-attached (history replays), read, and driven again (it lists its workers and reads
 *      a worker's result); a replayed send does not run twice.
 *
 * Scenario B (coordination disabled, the default): `threads_create` is not offered, journals carry none of the new events, and no
 * coordination state is written.
 *
 * Exit code 0 only if every check passed. Stops every daemon it starts and removes its data directories.
 */
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundle = join(root, 'dist/agent-threads.cjs');
if (!existsSync(bundle)) { console.error('dist/agent-threads.cjs missing; run npm run build:daemon'); process.exit(1); }

let failures = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Frame = Record<string, any>;

class Conn {
  readonly frames: Frame[] = [];
  closed = false;
  private n = 0;
  readonly ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (d) => this.frames.push(JSON.parse(d.toString())));
    ws.on('close', () => { this.closed = true; });
    ws.on('error', () => {});
  }
  static async open(port: number, token: string): Promise<Conn> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    const c = new Conn(ws);
    const w = await c.cmd('hello', { protocol: 1, client: 'cli', clientVersion: 'e2e', token });
    if (w.type !== 'welcome') throw new Error(`hello failed: ${JSON.stringify(w)}`);
    return c;
  }
  cmd(type: string, payload: object = {}): Promise<Frame> {
    const cmdId = `c${++this.n}-${randomUUID().slice(0, 8)}`; // unique across connections: the daemon caches replies per (token, cmdId)
    this.ws.send(JSON.stringify({ v: 1, cmdId, type, ...payload }));
    return this.until((f) => f.cmdId === cmdId && ['ack', 'err', 'welcome'].includes(f.type), `reply to ${type}`);
  }
  async until(pred: (f: Frame) => boolean, what: string, ms = 20_000): Promise<Frame> {
    const end = Date.now() + ms;
    let from = 0;
    for (;;) {
      for (; from < this.frames.length; from++) if (pred(this.frames[from])) return this.frames[from];
      if (this.closed) throw new Error(`socket closed waiting for ${what}`);
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(15);
    }
  }
  events(ch: string): Frame[] { return this.frames.filter((f) => f.type === 'event' && f.ch === ch); }
  close(): void { this.ws.close(); }
}

interface Daemon { child: ChildProcess; port: number; token: string; dataDir: string }
const daemons: ChildProcess[] = [];

async function startDaemon(dataDir: string): Promise<Daemon> {
  const env = { ...process.env, DATA_DIR: dataDir };
  const created = execFileSync(process.execPath, [bundle, 'token', 'create', '--name', `e2e-${Date.now()}`, '--scope', 'admin'], { env, encoding: 'utf8' });
  const token = /token:\s+(\S+)/.exec(created)?.[1];
  if (!token) throw new Error(`no token in output:\n${created}`);
  const child = spawn(process.execPath, [bundle, 'serve', '--port', '0', '--fake-harness'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  daemons.push(child);
  const port = await new Promise<number>((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error(`daemon did not report a port:\n${buf}`)), 15_000);
    child.once('exit', (c) => rej(new Error(`daemon exited early (${c}):\n${buf}`)));
    child.stdout!.on('data', (d) => {
      buf += d;
      const m = /listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    });
  });
  return { child, port, token, dataDir };
}

async function killHard(d: Daemon): Promise<void> {
  const exited = new Promise<void>((res) => d.child.once('exit', () => res()));
  d.child.kill('SIGKILL');
  await exited;
}

async function stop(d: Daemon): Promise<void> {
  if (d.child.exitCode !== null || d.child.signalCode) return;
  const exited = new Promise<void>((res) => d.child.once('exit', () => res()));
  d.child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000).then(() => d.child.kill('SIGKILL'))]);
}

const SPEC = { harness: 'claude', cwd: tmpdir(), permissionMode: 'default', extraEnvRaw: '' };

async function runTurn(c: Conn, threadId: string, text: string, uuid: string, journaled = true): Promise<string> {
  const ch = `t:${threadId}`;
  await sleep(120); // let any replay of earlier history land, so "newer than" below means this turn
  const baseline = c.events(ch).reduce((m, e) => Math.max(m, e.seq), 0);
  const ack = await c.cmd('session.send', { threadId, text, userMessageUuid: uuid });
  if (ack.type !== 'ack') throw new Error(`send refused: ${JSON.stringify(ack)}`);
  // With the plane on, the turn is delimited by its own user_message (the send key); with it off there is no such event.
  const from = journaled
    ? (await c.until((f) => f.type === 'event' && f.ch === ch && f.name === 'user_message' && f.args.messageId === uuid, `user_message ${uuid}`)).seq
    : baseline;
  const done = await c.until((f) => f.type === 'event' && f.ch === ch && f.name === 'onDone' && f.seq > from, `done of ${uuid}`);
  const msgs = c.events(ch).filter((e) => e.name === 'onMessage' && e.seq > from && e.seq < done.seq);
  return String(msgs[msgs.length - 1].args[0]);
}

async function stateOf(port: number, token: string): Promise<any> {
  const c = await Conn.open(port, token);
  const r = await c.cmd('coordination.state');
  c.close();
  if (r.type !== 'ack') throw new Error(`coordination.state failed: ${JSON.stringify(r)}`);
  return r.result;
}

async function pollState(port: number, token: string, pred: (s: any) => boolean, what: string, ms = 20_000): Promise<any> {
  const end = Date.now() + ms;
  for (;;) {
    const s = await stateOf(port, token);
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(s.threads.map((t: any) => [t.threadId, t.state]))}`);
    await sleep(100);
  }
}

async function scenarioEnabled(): Promise<void> {
  console.log('\n== Scenario A: coordination.enabled, no client attached, kill -9, restart ==');
  const dataDir = mkdtempSync(join(tmpdir(), 'at-e2e-coord-'));
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ coordination: { enabled: true, grant: { orchestrators: ['orch'], maxDepth: 1, maxLiveChildren: 4, maxSpawnsPerMinute: 30 } } }));
  let d = await startDaemon(dataDir);
  try {
    // 1. Set up the orchestrator, then disconnect before it does anything.
    let c = await Conn.open(d.port, d.token);
    check('welcome advertises coordination.v1', (c.frames.find((f) => f.type === 'welcome')?.capabilities ?? []).includes('coordination.v1'));
    await c.cmd('session.open', { threadId: 'orch', spec: SPEC });
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    const tools = await runTurn(c, 'orch', '/mcp-list claude_threads', 'list-1');
    check('orchestrator is offered the coordination tools', /threads_create/.test(tools) && /threads_wait/.test(tools), tools);
    for (const [i, prompt] of ['/tokens 5', 'hello from w2', '/hang'].entries()) {
      const expected = i + 1;
      // The turn starts now but its tool call happens 700 ms later, after this connection is gone.
      const ack = await c.cmd('session.send', { threadId: 'orch', text: `/mcp delay=700 claude_threads threads_create ${JSON.stringify({ prompt, title: `worker ${expected}` })}`, userMessageUuid: `spawn-${expected}` });
      if (ack.type !== 'ack') throw new Error(JSON.stringify(ack));
      c.close();
      // Unattached connections only read the registry; they never attach a thread channel.
      const s = await pollState(d.port, d.token, (st) => st.threads.filter((t: any) => t.parentId === 'orch').length >= expected, `worker ${expected} registered`);
      check(`worker ${expected} spawned by the orchestrator with no client attached`, s.threads.filter((t: any) => t.parentId === 'orch').length === expected);
      if (i < 2) await pollState(d.port, d.token, (st) => st.threads.filter((t: any) => t.parentId === 'orch' && t.state === 'done').length >= expected, `worker ${expected} finished`);
      await pollState(d.port, d.token, (st) => st.threads.find((t: any) => t.threadId === 'orch')?.state === 'done', `orchestrator turn ${expected} finished`);
      c = await Conn.open(d.port, d.token);
    }
    let st = await stateOf(d.port, d.token);
    const kids = st.threads.filter((t: any) => t.parentId === 'orch');
    const [w1, w2, w3] = kids;
    check('three workers registered under orch, depth 1, homed', kids.length === 3 && kids.every((t: any) => t.depth === 1 && t.homed && t.role === 'worker'));
    check('w1 and w2 ran to completion', w1.state === 'done' && w2.state === 'done', `${w1.state}/${w2.state}`);
    check('w2 result is its echo', w2.result?.text === 'echo: hello from w2', w2.result?.text);
    check('w3 is still running (/hang)', w3.state === 'running');

    // 2. Leave the orchestrator blocked in threads_wait on the hung worker, with a client present only to start the turn.
    c = await Conn.open(d.port, d.token);
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    await sleep(150);
    const waitAck = await c.cmd('session.send', { threadId: 'orch', text: `/mcp claude_threads threads_wait ${JSON.stringify({ threadId: w3.threadId, timeoutSeconds: 300 })}`, userMessageUuid: 'wait-1' });
    check('orchestrator accepted a blocking threads_wait turn', waitAck.type === 'ack');
    await c.until((f) => f.type === 'event' && f.ch === 't:orch' && f.name === 'session.state' && f.args.turnInFlight === true && c.events('t:orch').some((e) => e.name === 'user_message' && e.args.messageId === 'wait-1'), 'wait turn in flight');
    const lastSeqBefore = c.events('t:orch').reduce((m, e) => Math.max(m, e.seq), 0);
    c.close();
    await sleep(300);

    // 3. kill -9.
    await killHard(d);
    check('daemon killed with SIGKILL', true);

    // 4. Restart on the same data directory.
    d = await startDaemon(dataDir);
    st = await stateOf(d.port, d.token);
    const orch = st.threads.find((t: any) => t.threadId === 'orch');
    const after = (id: string) => st.threads.find((t: any) => t.threadId === id);
    check('registry survived: orch lists its three children in order', JSON.stringify(orch.children) === JSON.stringify([w1.threadId, w2.threadId, w3.threadId]), JSON.stringify(orch.children));
    check('links survived: each worker still names orch as parent', [w1, w2, w3].every((w: any) => after(w.threadId).parentId === 'orch'));
    check('finished workers kept their state and results', after(w1.threadId).state === 'done' && after(w2.threadId).state === 'done' && after(w2.threadId).result?.text === 'echo: hello from w2');
    check('the in-flight worker was closed out as interrupted, not left "running"', after(w3.threadId).state === 'interrupted' && after(w3.threadId).result?.status === 'interrupted');
    check('the in-flight orchestrator turn was closed out too', orch.state === 'interrupted');

    c = await Conn.open(d.port, d.token);
    const att = await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    check('orchestrator journal re-attaches and replays from the start', att.type === 'ack' && att.result.lastSeq >= lastSeqBefore, `lastSeq ${att.result?.lastSeq} >= ${lastSeqBefore}`);
    await sleep(200);
    const replay = c.events('t:orch');
    const users = replay.filter((e) => e.name === 'user_message').map((e) => e.args.messageId);
    check('every accepted send is in the journal as user_message (ids preserved)', ['list-1', 'spawn-1', 'spawn-2', 'spawn-3', 'wait-1'].every((id) => users.includes(id)), users.join(','));
    check('daemon_restarted closed the blocked turn', replay.some((e) => e.name === 'onError' && e.args[0]?.name === 'daemon_restarted'));
    const w1events = await (async () => { const k = await Conn.open(d.port, d.token); await k.cmd('attach', { ch: `t:${w1.threadId}`, afterSeq: 0, observe: true }); await sleep(200); const ev = k.events(`t:${w1.threadId}`); k.close(); return ev; })();
    check('worker w1 journal intact (its prompt, then its result)', w1events.some((e) => e.name === 'user_message' && e.args.text === '/tokens 5') && w1events.some((e) => e.name === 'onMessage' && e.args[0] === 't0:t1:t2:t3:t4:'));

    // Drive the re-attached orchestrator again: it lists its workers and reads one worker's result.
    const listed = await runTurn(c, 'orch', '/mcp claude_threads threads_list {}', 'list-2');
    check('re-attached orchestrator lists all three workers', [w1, w2, w3].every((w: any) => listed.includes(w.threadId)), listed.slice(0, 120));
    const got = await runTurn(c, 'orch', `/mcp claude_threads threads_get ${JSON.stringify({ threadId: w2.threadId, recentMessages: 5 })}`, 'get-1');
    check('and reads a worker result written before the crash', got.includes('echo: hello from w2'), got.slice(0, 160));

    // A send accepted BEFORE the crash, replayed after the restart (same id), is acknowledged but does not run again.
    const dup = await c.cmd('session.send', { threadId: 'orch', text: `/mcp claude_threads threads_create ${JSON.stringify({ prompt: 'again', title: 'dup' })}`, userMessageUuid: 'spawn-2' });
    await sleep(500);
    const st2 = await stateOf(d.port, d.token);
    check('a send replayed after the restart is acknowledged but not re-run (still exactly 3 workers)', dup.type === 'ack' && st2.threads.filter((t: any) => t.parentId === 'orch').length === 3);
    c.close();

    // The WAL is the durable record on disk.
    const wal = readFileSync(join(dataDir, 'coordination', 'wal.ndjson'), 'utf8') + (existsSync(join(dataDir, 'coordination', 'snapshot.json')) ? readFileSync(join(dataDir, 'coordination', 'snapshot.json'), 'utf8') : '');
    check('registry persisted as WAL/snapshot under <dataDir>/coordination', wal.includes(w1.threadId) && wal.includes(w3.threadId));
  } finally {
    await stop(d);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function scenarioDisabled(): Promise<void> {
  console.log('\n== Scenario B: coordination disabled (default) ==');
  const dataDir = mkdtempSync(join(tmpdir(), 'at-e2e-nocoord-'));
  const d = await startDaemon(dataDir);
  try {
    const c = await Conn.open(d.port, d.token);
    check('welcome does not advertise coordination', !(c.frames.find((f) => f.type === 'welcome')?.capabilities ?? []).includes('coordination.v1'));
    await c.cmd('session.open', { threadId: 'orch', spec: SPEC });
    await c.cmd('attach', { ch: 't:orch', afterSeq: 0 });
    const tools = await runTurn(c, 'orch', '/mcp-list claude_threads', 'l1', false);
    check('threads_create is unavailable', !tools.includes('threads_create'), tools);
    const called = await runTurn(c, 'orch', '/mcp claude_threads threads_create {"prompt":"x"}', 'c1', false);
    check('calling it is an error', /mcp error/.test(called), called.slice(0, 100));
    const names = new Set(c.events('t:orch').map((e) => e.name));
    check('journal has none of the new events', !['user_message', 'notice', 'thread.meta', 'thread.adopted'].some((n) => names.has(n)));
    check('no event carries a messageId', !c.events('t:orch').some((e) => 'messageId' in e));
    check('coordination.state is unknown_command', (await c.cmd('coordination.state')).code === 'unknown_command');
    check('no coordination directory was created', !existsSync(join(dataDir, 'coordination')));
    c.close();
  } finally {
    await stop(d);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

try {
  await scenarioEnabled();
  await scenarioDisabled();
} catch (err) {
  failures++;
  console.error(`FAIL  unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
} finally {
  for (const ch of daemons) if (ch.exitCode === null && !ch.signalCode) ch.kill('SIGKILL');
}
console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
