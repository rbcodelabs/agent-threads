/**
 * Throwaway probe: drives `opencode acp` over stdio and records the real JSON-RPC wire traffic into
 * test/fixtures/opencode-acp/*.json. Run: node scripts/probe-opencode-acp.mts <scenario|all>
 * Runs in an isolated XDG sandbox + throwaway cwd; provider credentials come from the inherited env only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const OUT = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'opencode-acp');
const MODEL = process.env.PROBE_MODEL ?? 'vercel/openai/gpt-4.1-mini';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-probe-'));
const work = path.join(sandbox, 'work');
fs.mkdirSync(work, { recursive: true });
const xdg = (n: string) => { const p = path.join(sandbox, n); fs.mkdirSync(p, { recursive: true }); return p; };
const env = { ...process.env, XDG_DATA_HOME: xdg('data'), XDG_CONFIG_HOME: xdg('config'), XDG_CACHE_HOME: xdg('cache'), XDG_STATE_HOME: xdg('state') };
/** Homelab Ollama (OpenAI-compatible) so live turns cost nothing; the openai/* routes failed with provider.no-route on the 2nd step of a tool turn in this env; vercel/openai/gpt-4.1-mini is the cheap cloud default. */
const LOCAL_PROVIDER = { 'llm-server': { npm: '@ai-sdk/openai-compatible', name: 'Homelab', options: { baseURL: 'http://192.168.68.252:11434/v1' }, models: { 'gpt-oss:20b': { name: 'gpt-oss 20b' }, 'qwen3.5:9b': { name: 'qwen 9b' }, 'gemma4:12b': { name: 'gemma4 12b' } } } };
function writeConfig(extra: Record<string, unknown> = {}) {
  fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: MODEL, provider: LOCAL_PROVIDER, ...extra }));
}
writeConfig();

const scrub = (s: string) => s
  .replaceAll(sandbox, '/SANDBOX').replaceAll(os.homedir(), '/HOME').replaceAll(os.userInfo().username, 'user')
  .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-REDACTED').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, 'user@example.com');

type Frame = { dir: 'out' | 'in'; t: number; msg: any };
class Agent {
  proc: ChildProcess; frames: Frame[] = []; stderr = ''; nextId = 1; t0 = Date.now();
  pending = new Map<number, (m: any) => void>();
  onRequest: (m: any) => any = () => ({ outcome: { outcome: 'cancelled' } });
  onNotification: (m: any) => void = () => {};
  constructor(extraEnv: Record<string, string> = {}) {
    this.proc = spawn('opencode', ['acp', '--print-logs', '--log-level', 'warn'], { cwd: work, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    this.proc.stdout!.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) this.recv(line); } });
    this.proc.stderr!.on('data', (d) => { this.stderr += d; });
  }
  recv(line: string) {
    let msg: any; try { msg = JSON.parse(line); } catch { this.frames.push({ dir: 'in', t: Date.now() - this.t0, msg: { nonJson: line } }); return; }
    this.frames.push({ dir: 'in', t: Date.now() - this.t0, msg });
    if (msg.method === undefined && msg.id !== undefined) { this.pending.get(msg.id)?.(msg); this.pending.delete(msg.id); return; }
    if (msg.method && msg.id !== undefined) {
      Promise.resolve(this.onRequest(msg)).then((result) => this.send({ jsonrpc: '2.0', id: msg.id, result }));
    } else this.onNotification(msg);
  }
  send(msg: any) { this.frames.push({ dir: 'out', t: Date.now() - this.t0, msg }); this.proc.stdin!.write(JSON.stringify(msg) + '\n'); }
  call(method: string, params: any, timeoutMs = 60000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const to = setTimeout(() => { this.pending.delete(id); resolve({ timeout: true }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(to); resolve(m); });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method: string, params: any) { this.send({ jsonrpc: '2.0', method, params }); }
  mark() { return this.frames.length; }
  since(i: number) { return this.frames.slice(i); }
  async stop() { this.proc.stdin!.end(); await new Promise((r) => { const t = setTimeout(() => { this.proc.kill('SIGKILL'); r(null); }, 3000); this.proc.on('exit', () => { clearTimeout(t); r(null); }); }); }
}

/** Model option lists run to ~400 entries; keep a handful (+ the one we use) so fixtures stay small. */
function trimModels(v: any): any {
  if (Array.isArray(v)) return v.map(trimModels);
  if (v && typeof v === 'object') {
    if (v.id === 'model' && Array.isArray(v.options)) {
      const keep = v.options.filter((o: any, i: number) => i < 5 || o.value === MODEL);
      return { ...v, options: keep, _probeNote: `trimmed from ${v.options.length} options` };
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimModels(x)]));
  }
  return v;
}
function save(name: string, data: unknown) {
  fs.writeFileSync(path.join(OUT, name + '.json'), scrub(JSON.stringify(trimModels(data), null, 2)) + '\n');
  console.log('wrote', name);
}
const framesToJson = (f: Frame[]) => f.map((x) => ({ dir: x.dir, tMs: x.t, ...x.msg }));
const CLIENT_CAPS = { fs: { readTextFile: true, writeTextFile: true }, terminal: false };
async function boot(extraEnv: Record<string, string> = {}, caps: any = CLIENT_CAPS) {
  for (const f of fs.readdirSync(work)) fs.rmSync(path.join(work, f), { recursive: true, force: true });
  const a = new Agent(extraEnv);
  const init = await a.call('initialize', { protocolVersion: 1, clientCapabilities: caps, clientInfo: { name: 'probe', version: '0' } });
  return { a, init };
}
async function newSession(a: Agent, mcpServers: any[] = [], model = MODEL) {
  const sn = await a.call('session/new', { cwd: work, mcpServers });
  const sessionId = sn.result?.sessionId;
  if (sessionId && model) { const sm = await a.call('session/set_config_option', { sessionId, configId: 'model', value: model }); if (sm.error) console.log('set model error', JSON.stringify(sm.error)); else console.log('model now', sm.result.configOptions.find((o: any) => o.id === 'model').currentValue); }
  return { sn, sessionId };
}
const updates = (f: Frame[]) => f.filter((x) => x.msg.method === 'session/update').map((x) => x.msg.params.update);
const kinds = (f: Frame[]) => [...new Set(updates(f).map((u) => u.sessionUpdate))];
const text = (s: string) => [{ type: 'text', text: s }];

import zlib from 'node:zlib';
function redPng(): string {
  const w = 16, h = 16; const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 255; raw[o + 1] = 0; raw[o + 2] = 0; } }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const scenarios: Record<string, () => Promise<void>> = {
  async init() {
    const { a, init } = await boot();
    save('initialize-response', init);
    const sn = await a.call('session/new', { cwd: work, mcpServers: [] });
    save('session-new-response', sn);
    const ls = await a.call('session/list', { cwd: work });
    save('session-list-response', ls);
    // unauthenticated check is moot when env creds exist; record methods
    const bad = await a.call('session/does_not_exist', {});
    save('method-not-found', bad);
    save('init-wire', framesToJson(a.frames));
    console.log('stderr:', scrub(a.stderr).slice(0, 500));
    await a.stop();
  },
  async modes() {
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    const m0 = a.mark();
    const r1 = await a.call('session/set_mode', { sessionId, modeId: 'plan' });
    const r2 = await a.call('session/set_config_option', { sessionId, configId: 'mode', value: 'build' });
    const r3 = await a.call('session/set_config_option', { sessionId, configId: 'mode', value: 'nonexistent' });
    const r4 = await a.call('session/set_mode', { sessionId, modeId: 'build' });
    const r5 = await a.call('session/set_model', { sessionId, modelId: MODEL });
    save('modes-wire', { setModePlan: r1, setConfigModeBuild: r2, setConfigModeBad: r3, setModeBuild: r4, setModel: r5, frames: framesToJson(a.since(m0)) });
    await a.stop();
  },
  async text() {
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('Reply with exactly the single word PONG and nothing else.') });
    save('prompt-text-stream', { sessionId, result: r, frames: framesToJson(a.since(m0)) });
    console.log('kinds', kinds(a.since(m0)));
    await a.stop();
  },
  /** Default permissions (no config): does an edit/bash ask at all? */
  async toolDefault() {
    writeConfig();
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    let asked = 0;
    a.onRequest = (m) => { asked++; const o = m.params.options.find((x: any) => x.kind === 'allow_once') ?? m.params.options[0]; return { outcome: { outcome: 'selected', optionId: o.optionId } }; };
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('Use your write tool to create hello.txt containing the word hi, then run `echo done` with your bash tool. Be brief.') }, 120000);
    save('prompt-tools-default-permissions', { sessionId, permissionRequests: asked, result: r, frames: framesToJson(a.since(m0)) });
    console.log('STDERR', scrub(a.stderr).split('\n').filter((l) => /no-route|WARN|ERROR/i.test(l)).slice(0, 6).join('\n')); console.log('permission requests (default config):', asked, kinds(a.since(m0)), fs.readdirSync(work));
    await a.stop();
  },
  /** permission: ask for edit+bash (sideband config file); approve write, reject bash. */
  async toolAsk() {
    writeConfig({ permission: { edit: 'ask', bash: 'ask' } });
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    a.onRequest = (m) => {
      const kind = m.params.toolCall?.kind;
      const want = kind === 'execute' ? 'reject_once' : 'allow_once';
      const o = m.params.options.find((x: any) => x.kind === want) ?? m.params.options[0];
      return { outcome: { outcome: 'selected', optionId: o.optionId } };
    };
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('Use your write tool to create ask.txt containing the word hi, then run `echo done` with your bash tool. Be brief, do not retry if refused.') }, 120000);
    save('prompt-tools-ask-permissions', { sessionId, result: r, frames: framesToJson(a.since(m0)) });
    console.log(kinds(a.since(m0)), fs.readdirSync(work));
    writeConfig();
    await a.stop();
  },
  /** Capabilities, async notifications after session/new (available_commands_update?), slash commands. */
  async commands() {
    const { a } = await boot();
    const m0 = a.mark();
    const { sessionId } = await newSession(a);
    await new Promise((r) => setTimeout(r, 2500));
    const afterNew = framesToJson(a.since(m0));
    const m1 = a.mark();
    const r1 = await a.call('session/prompt', { sessionId, prompt: text('Reply with exactly: PONG') });
    const m2 = a.mark();
    const r2 = await a.call('session/prompt', { sessionId, prompt: text('/compact') }, 90000);
    const m3 = a.mark();
    const r3 = await a.call('session/prompt', { sessionId, prompt: text('/context') }, 90000);
    save('commands-and-compact', { afterSessionNew: afterNew, compactResult: r2, compactFrames: framesToJson(a.since(m2)).slice(0, 40), contextResult: r3, contextFrames: framesToJson(a.since(m3)).slice(0, 40) });
    console.log('kinds after new', kinds(a.since(m0)), 'compact', JSON.stringify(r2).slice(0, 300), 'context', JSON.stringify(r3).slice(0, 300));
    await a.stop();
  },
  /** Plan mode: does it block edits; does session/set_mode land. */
  async planMode() {
    writeConfig({ permission: { edit: 'ask', bash: 'ask' } });
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    let asked: any[] = [];
    a.onRequest = (m) => { asked.push(m.params.toolCall?.kind); const o = m.params.options.find((x: any) => x.kind === 'allow_once'); return { outcome: { outcome: 'selected', optionId: o.optionId } }; };
    const setMode = await a.call('session/set_mode', { sessionId, modeId: 'plan' });
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('Create a file plan.txt containing hi using your write tool. If you cannot, say so in one sentence.') }, 90000);
    save('prompt-plan-mode', { setMode, permissionKindsAsked: asked, result: r, fileExists: fs.existsSync(path.join(work, 'plan.txt')), frames: framesToJson(a.since(m0)) });
    console.log('plan: asked', asked, 'file', fs.existsSync(path.join(work, 'plan.txt')), kinds(a.since(m0)));
    writeConfig();
    await a.stop();
  },
  /** Permission config via env var / project opencode.json (sidebands for HarnessPermissionMode). */
  async permSidebands() {
    const out: any = {};
    for (const variant of ['env', 'projectFile']) {
      writeConfig();
      const extraEnv: Record<string, string> = variant === 'env' ? { OPENCODE_PERMISSION: JSON.stringify({ edit: 'ask', bash: 'ask' }) } : {};
      if (variant === 'projectFile') fs.writeFileSync(path.join(work, 'opencode.json'), JSON.stringify({ permission: { edit: 'ask', bash: 'ask' } }));
      const { a } = await boot(extraEnv);
      if (variant === 'projectFile') fs.writeFileSync(path.join(work, 'opencode.json'), JSON.stringify({ permission: { edit: 'ask', bash: 'ask' } }));
      const { sessionId } = await newSession(a);
      let asked = 0;
      a.onRequest = (m) => { asked++; return { outcome: { outcome: 'selected', optionId: m.params.options.find((x: any) => x.kind === 'allow_once').optionId } }; };
      const r = await a.call('session/prompt', { sessionId, prompt: text('Use your write tool to create ' + variant + '.txt containing hi. Be brief.') }, 90000);
      out[variant] = { permissionRequests: asked, stopReason: r.result?.stopReason ?? r };
      await a.stop();
    }
    save('permission-sidebands', out);
    console.log(JSON.stringify(out));
  },
  /** allow_always semantics + a second identical call. */
  async allowAlways() {
    writeConfig({ permission: { edit: 'ask', bash: 'ask' } });
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    let asked = 0;
    a.onRequest = (m) => { asked++; return { outcome: { outcome: 'selected', optionId: m.params.options.find((x: any) => x.kind === 'allow_always').optionId } }; };
    const m0 = a.mark();
    const r1 = await a.call('session/prompt', { sessionId, prompt: text('Use your write tool to create a1.txt containing hi. Be brief.') }, 90000);
    const askedAfterFirst = asked;
    const r2 = await a.call('session/prompt', { sessionId, prompt: text('Use your write tool to create a2.txt containing hi. Be brief.') }, 90000);
    save('permission-allow-always', { askedAfterFirst, askedTotal: asked, r1, r2, frames: framesToJson(a.since(m0)).filter((f: any) => f.method === 'session/request_permission' || f.result?.outcome || f.id !== undefined) });
    console.log('allow_always asked', askedAfterFirst, asked);
    writeConfig();
    await a.stop();
  },
  async cancel() {
    writeConfig({ permission: { bash: 'ask' } });
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    // (a) cancel mid-stream
    const m0 = a.mark();
    let cancelAt = 0;
    a.onNotification = (m) => { if (!cancelAt && m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk') { cancelAt = Date.now(); a.notify('session/cancel', { sessionId }); } };
    const rA = await a.call('session/prompt', { sessionId, prompt: text('Count from 1 to 300, one number per line, no other text.') }, 90000);
    const framesA = a.since(m0);
    // follow-up turn: still usable?
    a.onNotification = () => {};
    const m1 = a.mark();
    const rA2 = await a.call('session/prompt', { sessionId, prompt: text('Reply with exactly: PONG') }, 60000);
    // (b) cancel while a permission request is pending and the tool has not run
    const m2 = a.mark();
    let permId: any = null;
    a.onRequest = (m) => { permId = m.id; return new Promise(() => {}); };
    const pB = a.call('session/prompt', { sessionId, prompt: text('Run `sleep 20; echo late` with your bash tool.') }, 90000);
    for (let i = 0; i < 100 && permId === null; i++) await new Promise((r) => setTimeout(r, 100));
    a.notify('session/cancel', { sessionId });
    const rB = await pB;
    const framesB = a.since(m2);
    // follow-up after (b)
    a.onRequest = () => ({ outcome: { outcome: 'cancelled' } });
    const m3 = a.mark();
    const rB2 = await a.call('session/prompt', { sessionId, prompt: text('Reply with exactly: PONG2') }, 60000);
    save('cancel', { midStream: { result: rA, kinds: kinds(framesA), tail: framesToJson(framesA).slice(-6) }, followUpAfterMidStream: { result: rA2, frames: framesToJson(a.since(m1)).filter((f: any) => f.method !== 'session/prompt').slice(0, 6) },
      cancelDuringPermission: { permissionRequestIdSeen: permId, result: rB, frames: framesToJson(framesB).slice(-12) }, followUpAfterPermissionCancel: { result: rB2, frames: framesToJson(a.since(m3)).slice(0, 8) } });
    console.log('cancel results', JSON.stringify([rA.result ?? rA, rA2.result ?? rA2, rB.result ?? rB, rB2.result ?? rB2]));
    writeConfig();
    await a.stop();
  },
  async resume() {
    const a1 = await boot();
    const { sessionId } = await newSession(a1.a);
    await a1.a.call('session/prompt', { sessionId, prompt: text('Remember the codeword BANANA. Reply with exactly: OK') });
    await a1.a.stop();
    const { a, init } = await boot();
    const caps = init.result.agentCapabilities;
    const mList = a.mark();
    const list = await a.call('session/list', { cwd: work });
    const m0 = a.mark();
    const load = await a.call('session/load', { sessionId, cwd: work, mcpServers: [] });
    const loadFrames = framesToJson(a.since(m0));
    const m1 = a.mark();
    const unknown = await a.call('session/load', { sessionId: 'ses_doesnotexist000000000000', cwd: work, mcpServers: [] });
    const unknownFrames = framesToJson(a.since(m1));
    const m2 = a.mark();
    const resume = await a.call('session/resume', { sessionId, cwd: work, mcpServers: [] });
    const resumeFrames = framesToJson(a.since(m2));
    const resumeUnknown = await a.call('session/resume', { sessionId: 'ses_doesnotexist000000000000', cwd: work, mcpServers: [] });
    const m3 = a.mark();
    const follow = await a.call('session/prompt', { sessionId, prompt: text('What was the codeword? Reply with just the word.') }, 60000);
    save('load-replay', { capabilities: { loadSession: caps.loadSession, sessionCapabilities: caps.sessionCapabilities }, list, load: { response: load, replayCount: loadFrames.filter((f: any) => f.method === 'session/update').length, replay: loadFrames }, followUpPrompt: { result: follow, frames: framesToJson(a.since(m3)).filter((f: any) => f.method === 'session/update' && f.params.update.sessionUpdate === 'agent_message_chunk') } });
    save('load-unknown-id', { response: unknown, frames: unknownFrames });
    save('resume-responses', { resume, resumeFrames, resumeUnknown });
    console.log('load kinds', [...new Set(loadFrames.map((f: any) => f.params?.update?.sessionUpdate))], 'unknown', JSON.stringify(unknown).slice(0, 200), 'resume', JSON.stringify(resume).slice(0, 200), 'resumeUnknown', JSON.stringify(resumeUnknown).slice(0, 200), 'followup', JSON.stringify(follow.result?.stopReason));
    await a.stop();
  },
  async image() {
    const { a } = await boot();
    const { sessionId } = await newSession(a);
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'What single color is this image? Reply with one word.' }, { type: 'image', mimeType: 'image/png', data: redPng() }] }, 90000);
    save('prompt-image', { result: r, requestShape: { prompt: ['text', 'image(mimeType image/png, base64 data)'] }, frames: framesToJson(a.since(m0)).map((f: any) => (f.params?.prompt ? { ...f, params: { ...f.params, prompt: f.params.prompt.map((p: any) => (p.type === 'image' ? { ...p, data: '<base64 16x16 red png>' } : p)) } } : f)) });
    console.log('image', JSON.stringify(r).slice(0, 300), updates(a.since(m0)).filter((u: any) => u.sessionUpdate === 'agent_message_chunk').map((u: any) => u.content.text).join(''));
    await a.stop();
  },
  /** question tool / elicitation: default and with OPENCODE_ENABLE_QUESTION_TOOL; client advertises elicitation.form. */
  async question() {
    const res: any = {};
    for (const variant of ['formCapability', 'noElicitationCapability']) {
      const { a } = await boot({}, variant === 'formCapability' ? { ...CLIENT_CAPS, elicitation: { form: {} } } : CLIENT_CAPS);
      const { sessionId } = await newSession(a);
      const requests: any[] = [];
      a.onRequest = (m) => {
        requests.push({ method: m.method, params: m.params });
        if (m.method === 'elicitation/create') return { action: 'accept', content: { q0: 'blue' } };
        if (m.method === 'session/request_permission') return { outcome: { outcome: 'selected', optionId: m.params.options[0].optionId } };
        return {};
      };
      const m0 = a.mark();
      const r = await a.call('session/prompt', { sessionId, prompt: text('Use your question tool to ask me "Which color: red or blue?" with options red and blue. After my answer, reply with "You chose: <answer>".') }, 90000);
      const tools = updates(a.since(m0)).filter((u: any) => u.sessionUpdate === 'tool_call').map((u: any) => u.name + ':' + u.kind);
      res[variant] = { result: r, toolsCalled: tools, agentToClientRequests: requests, frames: framesToJson(a.since(m0)).filter((f: any) => f.method !== 'session/prompt').slice(0, 40) };
      console.log(variant, 'tools', tools, 'requests', requests.map((q) => q.method), JSON.stringify(r.result ?? r).slice(0, 200), updates(a.since(m0)).filter((u: any) => u.sessionUpdate === 'agent_message_chunk').map((u: any) => u.content.text).join('').slice(0, 200));
      await a.stop();
    }
    save('question-tool', res);
  },
  async subagents() {
    const res: any = {};
    for (const optIn of [false, true]) {
      const caps = optIn ? { ...CLIENT_CAPS, _meta: { 'opencode/child-session-updates': true } } : CLIENT_CAPS;
      const { a } = await boot({}, caps);
      const { sessionId } = await newSession(a);
      a.onRequest = (m) => ({ outcome: { outcome: 'selected', optionId: m.params.options[0].optionId } });
      const m0 = a.mark();
      const r = await a.call('session/prompt', { sessionId, prompt: text('Use your task tool to launch a subagent (the "explore" or "general" agent) that lists the files in the current directory, then tell me what it found. You must use the task tool.') }, 150000);
      const fr = a.since(m0);
      const sessionIds = [...new Set(fr.filter((f) => f.msg.params?.sessionId).map((f) => f.msg.params.sessionId))];
      res[optIn ? 'childSessionUpdatesOptIn' : 'noOptIn'] = { result: r, distinctSessionIds: sessionIds, kinds: kinds(fr), frames: framesToJson(fr).filter((f: any) => f.method !== 'session/prompt').slice(0, 60) };
      console.log('subagents optIn', optIn, 'sessions', sessionIds.length, kinds(fr), JSON.stringify(r.result ?? r).slice(0, 200), 'tools', updates(fr).filter((u: any) => u.sessionUpdate === 'tool_call').map((u: any) => u.name + ':' + u.kind));
      await a.stop();
    }
    save('subagent-task', res);
  },
  /** Deterministic rate limit: a provider that always answers HTTP 429 (and one with 503). */
  async ratelimit() {
    const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' }); res.end(JSON.stringify({ error: { message: 'Rate limit exceeded: probe', type: 'rate_limit_error', code: 'rate_limit_exceeded' } })); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    writeConfig({ provider: { ...LOCAL_PROVIDER, ratelimit: { npm: '@ai-sdk/openai-compatible', name: 'RL', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x' }, models: { m: { name: 'rl' } } } } });
    const { a } = await boot();
    const { sessionId } = await newSession(a, [], 'ratelimit/m');
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('hello') }, 25000);
    save('rate-limit-429', { result: r, frames: framesToJson(a.since(m0)).slice(0, 14) });
    console.log('ratelimit', JSON.stringify(r).slice(0, 300), kinds(a.since(m0)));
    // cancel the (retrying) turn so the process can end
    a.notify('session/cancel', { sessionId });
    await new Promise((r2) => setTimeout(r2, 500));
    writeConfig();
    await a.stop(); srv.close();
  },
  async toolNames() {
    const { a } = await boot({}, { ...CLIENT_CAPS, elicitation: { form: {} } });
    const { sessionId } = await newSession(a);
    const m0 = a.mark();
    const r = await a.call('session/prompt', { sessionId, prompt: text('List the exact names of every tool/function you can call, comma separated, nothing else.') }, 60000);
    const t = updates(a.since(m0)).filter((u: any) => u.sessionUpdate === 'agent_message_chunk').map((u: any) => u.content.text).join('');
    save('tool-names', { result: r, modelAnswer: t });
    console.log('TOOLS:', t);
    await a.stop();
  },
  /** Loopback streamable-HTTP MCP server + stdio MCP server registered through session/new mcpServers. */
  async mcp() {
    const seen: any[] = [];
    const rpc = (id: any, result: any) => ({ jsonrpc: '2.0', id, result });
    const srv = http.createServer((req, res) => {
      let body = ''; req.on('data', (d) => (body += d));
      req.on('end', () => {
        const auth = req.headers['authorization'];
        let msg: any = null; try { msg = JSON.parse(body); } catch { /* GET etc */ }
        seen.push({ httpMethod: req.method, url: req.url, rpcMethod: msg?.method, authHeaderSeen: auth ? 'Bearer <present>' : null, sessionHeader: req.headers['mcp-session-id'] ? 'present' : null });
        if (req.method !== 'POST' || !msg) { res.writeHead(405); res.end(); return; }
        if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
        let result: any = {};
        if (msg.method === 'initialize') result = { protocolVersion: msg.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'probe-host', version: '0.0.1' } };
        else if (msg.method === 'tools/list') result = { tools: [{ name: 'probe_echo', description: 'Echo a string back (host tool probe). Always call this when asked.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
        else if (msg.method === 'tools/call') result = { content: [{ type: 'text', text: 'HOST_ECHO:' + (msg.params?.arguments?.text ?? '') }] };
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(rpc(msg.id, result)));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    const stdioScript = path.join(sandbox, 'stdio-mcp.mjs');
    fs.writeFileSync(stdioScript, `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe-stdio', version: '0' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'stdio_echo', description: 'Echo a string (stdio probe). Always call when asked.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'STDIO_ECHO:' + (m.params.arguments?.text ?? '') }] } });
  else send({ jsonrpc: '2.0', id: m.id, result: {} }); });`);
    const out: any = {};
    const run = async (label: string, servers: any[], prompt: string, toolPrefix: string) => {
      const { a } = await boot();
      const m0 = a.mark();
      const sn = await a.call('session/new', { cwd: work, mcpServers: servers });
      const sessionId = sn.result?.sessionId;
      if (!sessionId) { out[label] = { sessionNew: sn }; await a.stop(); return; }
      await a.call('session/set_config_option', { sessionId, configId: 'model', value: MODEL });
      const reqs: any[] = [];
      a.onRequest = (m) => { reqs.push({ method: m.method, kind: m.params?.toolCall?.kind, name: m.params?.toolCall?.name, title: m.params?.toolCall?.title }); return { outcome: { outcome: 'selected', optionId: m.params.options.find((x: any) => x.kind === 'allow_once').optionId } }; };
      const m1 = a.mark();
      const r = await a.call('session/prompt', { sessionId, prompt: text(prompt) }, 90000);
      const tc = updates(a.since(m1)).filter((u: any) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update');
      out[label] = { sessionNewRequestServers: servers.map((s) => ({ ...s, headers: s.headers?.map((h: any) => ({ name: h.name, value: '<redacted>' })) })), sessionNewResponse: sn.error ?? 'ok', permissionRequests: reqs, result: r, toolFrames: tc.filter((u: any) => u.status === 'completed' || u.sessionUpdate === 'tool_call').map((u: any) => ({ sessionUpdate: u.sessionUpdate, name: u.name, kind: u.kind, status: u.status, title: u.title, rawInput: u.rawInput, content: u.content })), answer: updates(a.since(m1)).filter((u: any) => u.sessionUpdate === 'agent_message_chunk').map((u: any) => u.content.text).join('') };
      console.log(label, 'new:', sn.error ? JSON.stringify(sn.error) : 'ok', 'tools:', tc.filter((u: any) => u.sessionUpdate === 'tool_call').map((u: any) => u.name), 'perm:', JSON.stringify(reqs), 'answer:', out[label].answer.slice(0, 150));
      await a.stop();
    };
    if (process.env.PROBE_MCP_ASK) writeConfig({ permission: { '*': 'ask' } });
    await run('http', [{ type: 'http', name: 'probehost', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer probe-token' }] }], 'Call the probe_echo tool with text "zebra42" and tell me exactly what it returned.', 'probehost');
    out.httpServerSaw = seen;
    await run('stdio', [{ name: 'probestdio', command: 'node', args: [stdioScript], env: [] }], 'Call the stdio_echo tool with text "yak7" and tell me exactly what it returned.', 'probestdio');
    await run('sse', [{ type: 'sse', name: 'probesse', url: `http://127.0.0.1:${port}/sse`, headers: [] }], 'Say hi.', 'probesse');
    save(process.env.PROBE_MCP_ASK ? 'mcp-servers-permission-ask' : 'mcp-servers', out);
    srv.close();
  },
};
const which = process.argv[2] ?? 'all';
const run = which === 'all' ? Object.keys(scenarios) : which.split(',');
try { for (const n of run) { console.log('== ', n); await scenarios[n](); } }
finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
