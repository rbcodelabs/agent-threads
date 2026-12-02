#!/usr/bin/env node
/**
 * Throwaway spike probe: drive the SAME scripted prompts through Codex over both transports and capture the raw JSON
 * wire traffic, so the gap matrix in docs/spikes/codex-acp-gap-matrix.md rests on observed frames, not documentation.
 *
 *   node scripts/spikes/codex-transport-probe.mts --transport acp --bin /path/to/codex-acp --scenario all --out DIR
 *   node scripts/spikes/codex-transport-probe.mts --transport app-server --bin codex --scenario b_shell,f_cancel --out DIR
 *
 * Scenarios (letters match the spike brief): handshake, a_text, b_shell, b_edit, c_plan, d_image, e_mcp, f_cancel,
 * g_resume, h_question, i_subagent, j_long, j_compact, k_network_off, k_network_on.
 *
 * Output: one `<scenario>.jsonl` per scenario in --out. Every line is `{ "dir": "out"|"in"|"note", "ms": n, "frame": ... }`
 * where `out` is client to agent, `in` is agent to client and `note` is probe commentary (decisions, timeouts).
 * Frames are scrubbed on the way out (home dir, emails, account ids, tokens) and huge strings are truncated.
 *
 * Live calls spend the signed-in Codex account's quota; prompts are short and use the cheapest model on offer.
 * A call that cannot complete (auth, network, feature disabled) is recorded as a `note` and the scenario ends, so the
 * doc can label it UNOBSERVED instead of guessing.
 *
 * Desktop/Node only. Never imported by the plugin.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.join(here, 'probe-mcp-server.mjs');
const HOME = os.homedir();
const USER = os.userInfo().username;

// ── Args ────────────────────────────────────────────────────────────────────

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const transport = arg('transport', 'acp') as 'acp' | 'app-server';
const bin = arg('bin', transport === 'acp' ? 'codex-acp' : 'codex')!;
const outDir = path.resolve(arg('out', `/tmp/codex-probe-captures/${transport}`)!);
const workRoot = path.resolve(arg('work', '/tmp/probe-scratch')!);
const only = (arg('scenario', 'all') ?? 'all').split(',');
const turnTimeoutMs = Number(arg('turn-timeout-ms', '150000'));
const extraArgs = (arg('acp-args', '') ?? '').split(' ').filter(Boolean);
const model = arg('model');
// Id of a conversation created by the OTHER transport (g_cross): ACP session ids and Codex thread ids are the same ids.
const crossId = arg('cross-id');
// Isolation: a throwaway CODEX_HOME so the user's own ~/.codex/config.toml (MCP servers, hooks, memories) neither leaks
// into the captures nor gets side effects from them. Only auth.json is linked in (never copied) so live calls work.
const codexHome = arg('codex-home', path.join(path.resolve(arg('work', '/tmp/probe-scratch')!), 'codex-home'))!;
// A directory outside every sandbox writable root, to force an approval prompt for a shell write.
const OUTSIDE_DIR = path.join(os.homedir(), '.codex-probe-outside');

// ── Scrubbing ───────────────────────────────────────────────────────────────

const SECRET_KEYS = /^(account_?id|chatgpt_?account_?id|user_?id|organization_?id|org_?id|workspace_?id|email|accessToken|access_token|refresh_token|id_token|authorization|apiKey|api_key|token|secret|password|cookie|balance|lifetimeTokens|installationId|environmentId)$/i;
const MAX_STRING = 600;

export function scrubString(value: string): string {
  let text = value;
  if (HOME) text = text.split(HOME).join('/Users/USER');
  if (USER) text = text.replace(new RegExp(`\\b${USER}\\b`, 'g'), 'USER');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user@example.com');
  text = text.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<JWT>');
  text = text.replace(/(Credits:\*\* )[0-9.]+/g, '$1<SCRUBBED>');
  text = text.replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, '<API-KEY>');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 <TOKEN>');
  return text;
}

export function scrub(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    if (SECRET_KEYS.test(key)) return '<SCRUBBED>';
    const clean = scrubString(value);
    return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}...<truncated ${clean.length - MAX_STRING} chars>` : clean;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrub(v, k)]));
  }
  return value;
}

// ── Wire: one child process speaking newline-delimited JSON-RPC ─────────────

type Frame = Record<string, any>;
type ServerRequestHandler = (params: any, frame: Frame) => unknown | Promise<unknown>;

class Wire {
  readonly frames: Array<{ dir: 'out' | 'in' | 'note'; ms: number; frame: unknown }> = [];
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = '';
  private readonly started = Date.now();
  private readonly pending = new Map<number | string, { resolve: (v: Frame) => void; method: string }>();
  private readonly listeners: Array<(frame: Frame) => void> = [];
  readonly requestHandlers = new Map<string, ServerRequestHandler>();
  exited = false;
  stderr = '';

  constructor(command: string, args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
    this.child = spawn(command, args, { cwd, env: { ...process.env, ...(codexHome === 'inherit' ? {} : { CODEX_HOME: codexHome }), ...env }, stdio: 'pipe' });
    this.child.stdout.on('data', (chunk: Buffer) => this.consume(chunk.toString()));
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString(); });
    this.child.on('exit', (code) => { this.exited = true; this.note({ exited: code }); for (const p of this.pending.values()) p.resolve({ error: { message: 'process exited' } }); });
    this.child.on('error', (error) => { this.exited = true; this.note({ spawnError: String(error) }); });
  }

  note(value: unknown): void { this.frames.push({ dir: 'note', ms: Date.now() - this.started, frame: value }); }

  private consume(text: string): void {
    this.buffer += text;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let frame: Frame;
      try { frame = JSON.parse(line); } catch { this.note({ unparseable: line.slice(0, 200) }); continue; }
      this.frames.push({ dir: 'in', ms: Date.now() - this.started, frame });
      this.dispatch(frame);
    }
  }

  private dispatch(frame: Frame): void {
    if (frame.id !== undefined && frame.method === undefined) {
      const pending = this.pending.get(frame.id);
      if (pending) { this.pending.delete(frame.id); pending.resolve(frame); }
    } else if (frame.id !== undefined && typeof frame.method === 'string') {
      const handler = this.requestHandlers.get(frame.method);
      Promise.resolve(handler ? handler(frame.params, frame) : undefined)
        .then((result) => this.send(this.reply(frame, handler ? { result: result ?? null } : { error: { code: -32601, message: `probe: no handler for ${frame.method}` } })))
        .catch((error) => this.send(this.reply(frame, { error: { code: -32000, message: String(error) } })));
    }
    for (const listener of [...this.listeners]) listener(frame);
  }

  private reply(frame: Frame, body: Record<string, unknown>): Frame {
    return transport === 'acp' || this.jsonrpcTag ? { jsonrpc: '2.0', id: frame.id, ...body } : { id: frame.id, ...body };
  }

  /** ACP always tags `jsonrpc`; the Codex app-server omits it, matching src/CodexSession.ts. */
  jsonrpcTag = transport === 'acp';

  send(frame: Frame): void {
    this.frames.push({ dir: 'out', ms: Date.now() - this.started, frame });
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  async request(method: string, params: unknown, timeoutMs = 60000): Promise<Frame> {
    const id = this.nextId++;
    const done = new Promise<Frame>((resolve) => this.pending.set(id, { resolve, method }));
    this.send(this.jsonrpcTag ? { jsonrpc: '2.0', id, method, params } : { id, method, params });
    const timeout = new Promise<Frame>((resolve) => setTimeout(() => resolve({ error: { message: `probe timeout after ${timeoutMs}ms`, timeout: true } }), timeoutMs));
    const result = await Promise.race([done, timeout]);
    if (result.error?.timeout) this.note({ timedOut: method });
    return result;
  }

  notify(method: string, params?: unknown): void {
    this.send(this.jsonrpcTag ? { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) } : { method, ...(params === undefined ? {} : { params }) });
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    this.listeners.push(listener);
    return () => { const i = this.listeners.indexOf(listener); if (i >= 0) this.listeners.splice(i, 1); };
  }

  waitFor(predicate: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame | undefined> {
    const existing = this.frames.find((entry) => entry.dir === 'in' && predicate(entry.frame as Frame));
    if (existing) return Promise.resolve(existing.frame as Frame);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { off(); resolve(undefined); }, timeoutMs);
      const off = this.onFrame((frame) => { if (predicate(frame)) { clearTimeout(timer); off(); resolve(frame); } });
    });
  }

  close(): void { try { this.child.kill('SIGTERM'); } catch { /* already gone */ } }

  write(name: string): void {
    fs.mkdirSync(outDir, { recursive: true });
    const lines = this.frames.map((entry) => JSON.stringify(scrub(entry)));
    if (this.stderr.trim()) lines.push(JSON.stringify(scrub({ dir: 'note', ms: Date.now() - this.started, frame: { stderrTail: this.stderr.slice(-1500) } })));
    fs.writeFileSync(path.join(outDir, `${name}.jsonl`), `${lines.join('\n')}\n`);
    console.log(`wrote ${name}.jsonl (${this.frames.length} frames)`);
  }
}

// ── Scratch workspace + helpers ─────────────────────────────────────────────

function workspace(name: string): string {
  const dir = path.join(workRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'foo line one\nsecond line\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha file\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bravo file\n');
  return dir;
}

function redPng(): string {
  // 8x8 solid red RGB PNG, built by hand so the probe needs no image library.
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(8, 0); header.writeUInt32BE(8, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([255, 0, 0])))]);
  const raw = Buffer.concat(Array.from({ length: 8 }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

/** A tiny HTTP MCP server (what OpenCodeHostToolsBridge looks like to an agent) that records every JSON-RPC call. */
async function startHttpMcp(calls: unknown[]): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let message: Frame = {};
      try { message = JSON.parse(body); } catch { /* ignore */ }
      calls.push({ method: message.method, tool: message.params?.name });
      const answer = (result: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })); };
      if (message.id === undefined) { res.statusCode = 202; res.end(); return; }
      if (message.method === 'initialize') answer({ protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe_http', version: '0.0.1' } });
      else if (message.method === 'tools/list') answer({ tools: [{ name: 'probe_echo', description: 'Echo text back (HTTP probe server).', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] });
      else if (message.method === 'tools/call') answer({ content: [{ type: 'text', text: `probe_http echoed: ${message.params?.arguments?.text ?? ''}` }] });
      else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } })); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── ACP driver ──────────────────────────────────────────────────────────────

interface AcpRunOptions {
  name: string;
  args?: string[];
  mode?: string;
  collaborationMode?: string;
  modelId?: string;
  promptText?: string;
  promptBlocks?: Array<Record<string, unknown>>;
  clientCaps?: Record<string, unknown>;
  mcpServers?: unknown[];
  permission?: 'allow' | 'reject';
  /** Send `session/cancel` this long after the first tool_call (or the prompt when none arrives). */
  cancelAfterMs?: number;
  followUps?: string[];
  skipPrompt?: boolean;
  resumeId?: string;
  resumeMethod?: 'session/load' | 'session/resume';
  keepAlive?: (wire: Wire, sessionId: string) => Promise<void>;
  workspaceName?: string;
  env?: Record<string, string>;
  answerElicitation?: boolean;
}

async function acpRun(options: AcpRunOptions): Promise<{ wire: Wire; sessionId: string | undefined; setup: any }> {
  const cwd = workspace(options.workspaceName ?? options.name);
  const wire = new Wire(bin, [...extraArgs, ...(options.args ?? [])], cwd, options.env);
  wire.requestHandlers.set('session/request_permission', (params) => {
    const choices: Array<{ optionId: string; kind: string }> = params?.options ?? [];
    const wanted = (options.permission ?? 'allow') === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    const pick = choices.find((choice) => wanted.includes(choice.kind));
    wire.note({ decision: options.permission ?? 'allow', optionId: pick?.optionId, toolKind: params?.toolCall?.kind });
    return pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
  });
  wire.requestHandlers.set('elicitation/create', (params) => {
    if (!options.answerElicitation) { wire.note({ decision: 'decline-elicitation' }); return { action: 'decline' }; }
    const properties = params?.requestedSchema?.properties ?? {};
    const content: Record<string, unknown> = {};
    for (const [key, schema] of Object.entries<any>(properties)) {
      const choice = schema?.enum?.[0] ?? schema?.oneOf?.[0]?.const ?? schema?.anyOf?.[0]?.const ?? schema?.items?.enum?.[0];
      content[key] = schema?.type === 'array' ? (choice === undefined ? [] : [choice]) : (choice ?? 'ok');
    }
    wire.note({ decision: 'accept-elicitation', content });
    return { action: 'accept', content };
  });
  const init = await wire.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: options.clientCaps ?? { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  }, 30000);
  if (init.error) { wire.note({ initializeFailed: init.error }); wire.write(options.name); wire.close(); return { wire, sessionId: undefined, setup: undefined }; }
  const mcpServers = options.mcpServers ?? [];
  let setup: any;
  if (options.resumeId) {
    const method = options.resumeMethod ?? 'session/load';
    const loaded = await wire.request(method, { sessionId: options.resumeId, cwd, mcpServers }, 60000);
    setup = loaded.result ?? { error: loaded.error };
    setup.sessionId ??= options.resumeId;
  } else {
    const created = await wire.request('session/new', { cwd, mcpServers }, 60000);
    setup = created.result;
    if (created.error) { wire.note({ sessionNewFailed: created.error }); wire.write(options.name); wire.close(); return { wire, sessionId: undefined, setup: undefined }; }
  }
  const sessionId: string | undefined = setup?.sessionId;
  if (sessionId) {
    const modelId = options.modelId ?? model;
    if (modelId) await wire.request('session/set_model', { sessionId, modelId }, 20000);
    if (options.mode) await wire.request('session/set_mode', { sessionId, modeId: options.mode }, 20000);
    if (options.collaborationMode) await wire.request('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: options.collaborationMode }, 20000);
  }
  if (sessionId && !options.skipPrompt) {
    const prompts = [options.promptBlocks ?? [{ type: 'text', text: options.promptText ?? 'Reply with the single word PONG.' }], ...(options.followUps ?? []).map((text) => [{ type: 'text', text }])];
    for (const prompt of prompts) {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      if (options.cancelAfterMs !== undefined) {
        const off = wire.onFrame((frame) => {
          if (frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'tool_call' && !cancelTimer) {
            cancelTimer = setTimeout(() => { wire.note({ cancelSentAfterToolCall: true }); wire.notify('session/cancel', { sessionId }); }, options.cancelAfterMs);
            off();
          }
        });
        setTimeout(() => { if (!cancelTimer) { wire.note({ cancelSentNoToolCall: true }); wire.notify('session/cancel', { sessionId }); } }, 25000);
      }
      const result = await wire.request('session/prompt', { sessionId, prompt }, turnTimeoutMs);
      if (cancelTimer) clearTimeout(cancelTimer);
      wire.note({ promptResult: result.result ?? result.error });
      if (result.error) break;
    }
  }
  if (options.keepAlive && sessionId) await options.keepAlive(wire, sessionId);
  await sleep(400);
  wire.write(options.name);
  wire.close();
  return { wire, sessionId, setup };
}

const stdioMcp = (log: string) => ({ name: 'probe_stdio', command: 'node', args: [MCP_SERVER], env: [{ name: 'PROBE_MCP_LOG', value: log }, { name: 'PROBE_MCP_NAME', value: 'probe_stdio' }] });

const ACP_SCENARIOS: Record<string, () => Promise<unknown>> = {
  handshake: async () => {
    await acpRun({
      name: 'handshake',
      skipPrompt: true,
      keepAlive: async (wire, sessionId) => {
        await wire.request('session/list', { cwd: workRoot }, 15000);
        await wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'workspace-write' }, 15000);
        await wire.request('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: 'plan' }, 15000);
        await wire.request('session/set_config_option', { sessionId, configId: 'nonexistent_network', value: 'on' }, 15000);
        await wire.request('session/close', { sessionId }, 15000);
      },
    });
  },
  a_text: async () => { await acpRun({ name: 'a_text', modelId: model, promptText: 'Reply with the single word PONG.' }); },
  b_shell: async () => {
    // Writing outside the workspace in a sandboxed mode is the reliable way to force an approval for a shell command.
    const outside = OUTSIDE_DIR;
    fs.mkdirSync(outside, { recursive: true });
    await acpRun({ name: 'b_shell', mode: 'workspace-write', promptText: `Run exactly this shell command and report its output: echo approved > ${outside}/approval.txt && cat ${outside}/approval.txt` });
  },
  b_edit: async () => {
    await acpRun({ name: 'b_edit', mode: 'read-only', promptText: 'Edit notes.txt: replace the word "foo" with "bar" on the first line. Use your file editing tool, not the shell.' });
  },
  c_plan: async () => {
    await acpRun({ name: 'c_plan', mode: 'read-only', collaborationMode: 'plan', promptText: 'Plan (do not implement) how to add a greet() function to a new file hello.js. Keep the plan to three short steps.' });
  },
  d_image: async () => {
    await acpRun({ name: 'd_image', promptBlocks: [{ type: 'text', text: 'What single color fills this image? Answer with one word.' }, { type: 'image', mimeType: 'image/png', data: redPng() }] });
  },
  e_mcp: async () => {
    const stdioLog = path.join(workRoot, 'e_mcp-stdio.log');
    fs.rmSync(stdioLog, { force: true });
    const httpCalls: unknown[] = [];
    const http_ = await startHttpMcp(httpCalls);
    const { wire } = await acpRun({
      name: 'e_mcp',
      mode: 'agent-full-access',
      mcpServers: [stdioMcp(stdioLog), { type: 'http', name: 'probe_http', url: http_.url, headers: [] }],
      promptText: 'Call the probe_echo tool from the probe_stdio MCP server with text "hello-stdio", then call probe_echo from the probe_http MCP server with text "hello-http". Report both replies.',
      keepAlive: async (w) => {
        w.note({ stdioServerSawCalls: fs.existsSync(stdioLog) ? fs.readFileSync(stdioLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).method) : [] });
        w.note({ httpServerSawCalls: httpCalls });
      },
    });
    void wire;
    http_.close();
  },
  f_cancel: async () => {
    await acpRun({ name: 'f_cancel', mode: 'agent-full-access', cancelAfterMs: 2500, promptText: 'Run the shell command `sleep 40` and then say DONE.' });
  },
  g_resume: async () => {
    const first = await acpRun({ name: 'g_resume_1_create', promptText: 'Remember the number 4242. Reply with just OK.' });
    if (!first.sessionId) return;
    // Same workspace, new process: the persisted rollout is the only thing that can carry the conversation.
    await acpRun({ name: 'g_resume_2_load', workspaceName: 'g_resume_1_create', resumeId: first.sessionId, resumeMethod: 'session/load', promptText: 'What number did I ask you to remember? Reply with just the number.' });
    await acpRun({ name: 'g_resume_3_resume', workspaceName: 'g_resume_1_create', resumeId: first.sessionId, resumeMethod: 'session/resume', promptText: 'What number did I ask you to remember? Reply with just the number.' });
    await acpRun({ name: 'g_resume_4_unknown', resumeId: '00000000-0000-7000-8000-000000000000', resumeMethod: 'session/load', skipPrompt: true });
  },
  g_cross: async () => {
    // Resume a conversation that the app-server created (same CODEX_HOME rollout store), over ACP.
    if (!crossId) { console.log('g_cross needs --cross-id <app-server thread id>'); return; }
    await acpRun({ name: 'g_cross', workspaceName: 'g_resume_1_create', resumeId: crossId, resumeMethod: 'session/load', promptText: 'What number did I ask you to remember? Reply with just the number.' });
  },
  h_question: async () => {
    await acpRun({
      name: 'h_question',
      mode: 'read-only',
      collaborationMode: 'plan',
      answerElicitation: true,
      promptText: 'Before planning, you MUST call your request_user_input tool once to ask me which language to use (options: TypeScript, Python), then wait for my answer and state the chosen language.',
    });
  },
  i_subagent: async () => {
    await acpRun({
      name: 'i_subagent',
      mode: 'agent-full-access',
      clientCaps: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} }, subagents: {} },
      promptText: 'Use your spawn_agent tool to start one subagent that reads a.txt and reports its contents, wait for it, then tell me what it reported. If you have no spawn_agent tool, say NO_SUBAGENT_TOOL.',
    });
  },
  j_long: async () => {
    await acpRun({
      name: 'j_long',
      mode: 'workspace-write',
      promptText: 'Read notes.txt, a.txt and b.txt (use shell cat if easier), then write a five-sentence summary of what they contain.',
      followUps: ['Now list the three file names again in one line.'],
    });
  },
  j_compact: async () => {
    await acpRun({ name: 'j_compact', mode: 'workspace-write', promptText: 'Reply with the word READY.', followUps: ['/compact', '/status'] });
  },
  k_network_off: async () => {
    await acpRun({
      name: 'k_network_off',
      mode: 'workspace-write',
      permission: 'reject',
      promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.',
    });
  },
  k_network_env: async () => {
    // codex-acp 2.x ignores argv config flags; its documented config channel is the CODEX_CONFIG env JSON.
    await acpRun({
      name: 'k_network_env',
      mode: 'workspace-write',
      env: { CODEX_CONFIG: JSON.stringify({ sandbox_workspace_write: { network_access: true } }) },
      permission: 'reject',
      promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.',
    });
  },
  k_network_profile: async () => {
    // Needs --config-toml with a `[permissions.netdev]` profile (see docs/spikes/codex-acp-gap-matrix.md for the exact text).
    await acpRun({
      name: 'k_network_profile',
      mode: 'permission-profile:netdev',
      permission: 'reject',
      promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.',
    });
  },
  k_network_on: async () => {
    // `-c` is what the deprecated Rust codex-acp 0.x takes; 2.x ignores it (kept to record that).
    await acpRun({
      name: 'k_network_on',
      mode: 'workspace-write',
      args: ['-c', 'sandbox_workspace_write.network_access=true'],
      permission: 'reject',
      promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.',
    });
  },
};

// ── App-server driver (the protocol src/CodexSession.ts speaks) ─────────────

interface AppRunOptions {
  name: string;
  approvalPolicy?: 'untrusted' | 'on-request' | 'never';
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  networkAccess?: boolean;
  plan?: boolean;
  promptText?: string;
  input?: Array<Record<string, unknown>>;
  config?: Record<string, unknown>;
  dynamicTools?: unknown[];
  decision?: 'accept' | 'decline';
  interruptAfterMs?: number;
  followUps?: string[];
  skipTurn?: boolean;
  resumeThreadId?: string;
  workspaceName?: string;
  answerQuestions?: boolean;
  afterStart?: (wire: Wire, threadId: string) => Promise<void>;
  afterTurn?: (wire: Wire, threadId: string) => Promise<void>;
}

async function appRun(options: AppRunOptions): Promise<{ wire: Wire; threadId: string | undefined }> {
  const cwd = workspace(options.workspaceName ?? options.name);
  const wire = new Wire(bin, ['app-server', '--stdio'], cwd);
  const decide = (params: any) => { wire.note({ decision: options.decision ?? 'accept', method: 'approval', command: params?.command }); return { decision: options.decision ?? 'accept' }; };
  wire.requestHandlers.set('item/commandExecution/requestApproval', decide);
  wire.requestHandlers.set('item/fileChange/requestApproval', decide);
  wire.requestHandlers.set('item/permissions/requestApproval', decide);
  wire.requestHandlers.set('item/tool/requestUserInput', (params) => {
    const answers: Record<string, { answers: string[] }> = {};
    for (const question of params?.questions ?? []) answers[question.id] = { answers: [question.options?.[0]?.label ?? 'ok'] };
    wire.note({ decision: options.answerQuestions ? 'answer-question' : 'answer-question-default', answers });
    return { answers };
  });
  wire.requestHandlers.set('item/tool/call', (params) => {
    wire.note({ dynamicToolCall: params?.tool, arguments: params?.arguments });
    return { success: true, contentItems: [{ type: 'inputText', text: `host_echo echoed: ${params?.arguments?.text ?? ''}` }] };
  });
  wire.requestHandlers.set('mcpServer/elicitation/request', () => ({ action: 'accept', content: {}, _meta: null }));
  const init = await wire.request('initialize', { clientInfo: { name: 'codex-transport-probe', title: 'Probe', version: '0.0.0' }, capabilities: { experimentalApi: true } }, 30000);
  if (init.error) { wire.note({ initializeFailed: init.error }); wire.write(options.name); wire.close(); return { wire, threadId: undefined }; }
  wire.notify('initialized');
  await wire.request('experimentalFeature/list', { limit: 100 }, 15000);
  await wire.request('experimentalFeature/enablement/set', { enablement: { default_mode_request_user_input: true } }, 15000);
  await wire.request('account/rateLimits/read', {}, 15000);
  const common = { cwd, runtimeWorkspaceRoots: [cwd], model: model ?? null, effort: null, approvalPolicy: options.approvalPolicy ?? 'on-request', sandbox: options.sandbox ?? 'workspace-write', config: options.config ?? {} };
  const started = options.resumeThreadId
    ? await wire.request('thread/resume', { threadId: options.resumeThreadId, ...common }, 60000)
    : await wire.request('thread/start', { ...common, developerInstructions: null, dynamicTools: options.dynamicTools ?? [] }, 60000);
  const threadId: string | undefined = started.result?.thread?.id;
  if (!threadId) { wire.note({ threadStartFailed: started.error ?? started.result }); wire.write(options.name); wire.close(); return { wire, threadId }; }
  wire.note({ threadId, model: started.result?.model });
  const networkPolicy = options.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' }
    : options.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false }
    : { type: 'workspaceWrite', writableRoots: [], networkAccess: options.networkAccess === true };
  await wire.request('thread/settings/update', { threadId, sandboxPolicy: networkPolicy }, 20000);
  if (options.afterStart) await options.afterStart(wire, threadId);
  if (!options.skipTurn) {
    const prompts: Array<Array<Record<string, unknown>>> = [options.input ?? [{ type: 'text', text: options.promptText ?? 'Reply with the single word PONG.', text_elements: [] }], ...(options.followUps ?? []).map((text) => [{ type: 'text', text, text_elements: [] }])];
    for (const input of prompts) {
      const completed = wire.waitFor((frame) => frame.method === 'turn/completed' || frame.method === 'error', turnTimeoutMs);
      const turn = await wire.request('turn/start', { threadId, input, ...(options.plan ? { collaborationMode: { mode: 'plan', settings: { model: started.result?.model, reasoning_effort: null, developer_instructions: null } } } : {}) }, 60000);
      const turnId = turn.result?.turn?.id;
      if (options.interruptAfterMs !== undefined && turnId) {
        await wire.waitFor((frame) => frame.method === 'item/started' && /commandExecution/.test(frame.params?.item?.type ?? ''), 25000);
        await sleep(options.interruptAfterMs);
        wire.note({ interruptSent: true });
        await wire.request('turn/interrupt', { threadId, turnId }, 20000);
      }
      const end = await completed;
      wire.note({ turnEnd: end?.method ?? 'TIMEOUT', status: end?.params?.turn?.status });
      if (!end) break;
    }
  }
  if (options.afterTurn) await options.afterTurn(wire, threadId);
  await sleep(400);
  wire.write(options.name);
  wire.close();
  return { wire, threadId };
}

const APP_SCENARIOS: Record<string, () => Promise<unknown>> = {
  handshake: async () => {
    await appRun({
      name: 'handshake',
      skipTurn: true,
      afterStart: async (wire, threadId) => {
        await wire.request('model/list', { limit: 100 }, 15000);
        await wire.request('thread/list', { limit: 5 }, 15000);
        await wire.request('account/usage/read', {}, 15000);
        await wire.request('thread/settings/update', { threadId, collaborationMode: { mode: 'plan', settings: { model: 'gpt-6-luna', reasoning_effort: null, developer_instructions: null } } }, 15000);
      },
    });
  },
  a_text: async () => { await appRun({ name: 'a_text', promptText: 'Reply with the single word PONG.' }); },
  b_shell: async () => {
    const outside = OUTSIDE_DIR;
    fs.mkdirSync(outside, { recursive: true });
    await appRun({ name: 'b_shell', approvalPolicy: 'untrusted', promptText: `Run exactly this shell command and report its output: echo approved > ${outside}/approval.txt && cat ${outside}/approval.txt` });
  },
  b_edit: async () => {
    await appRun({ name: 'b_edit', approvalPolicy: 'untrusted', sandbox: 'read-only', promptText: 'Edit notes.txt: replace the word "foo" with "bar" on the first line. Use your file editing tool, not the shell.' });
  },
  c_plan: async () => {
    await appRun({ name: 'c_plan', approvalPolicy: 'on-request', sandbox: 'read-only', plan: true, promptText: 'Plan (do not implement) how to add a greet() function to a new file hello.js. Keep the plan to three short steps.' });
  },
  d_image: async () => {
    await appRun({ name: 'd_image', input: [{ type: 'text', text: 'What single color fills this image? Answer with one word.', text_elements: [] }, { type: 'image', url: `data:image/png;base64,${redPng()}` }] });
  },
  e_mcp: async () => {
    const stdioLog = path.join(workRoot, 'e_mcp-stdio-app.log');
    fs.rmSync(stdioLog, { force: true });
    const httpCalls: unknown[] = [];
    const http_ = await startHttpMcp(httpCalls);
    await appRun({
      name: 'e_mcp',
      // `never` makes Codex refuse every MCP call that needs approval; on-request lets the elicitation handler accept it.
      approvalPolicy: 'on-request',
      config: {
        mcp_servers: {
          probe_stdio: { command: 'node', args: [MCP_SERVER], env: { PROBE_MCP_LOG: stdioLog, PROBE_MCP_NAME: 'probe_stdio' } },
          probe_http: { url: http_.url },
        },
      },
      dynamicTools: [{ name: 'host_echo', description: 'Echo text back (a host-injected dynamic tool).', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
      promptText: 'Call probe_echo from the probe_stdio MCP server with text "hello-stdio", then probe_echo from the probe_http MCP server with text "hello-http", then your host_echo tool with text "hello-host". Report all three replies.',
      afterTurn: async (wire) => {
        wire.note({ stdioServerSawCalls: fs.existsSync(stdioLog) ? fs.readFileSync(stdioLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).method) : [] });
        wire.note({ httpServerSawCalls: httpCalls });
      },
    });
    http_.close();
  },
  f_cancel: async () => {
    await appRun({ name: 'f_cancel', approvalPolicy: 'never', sandbox: 'danger-full-access', interruptAfterMs: 2500, promptText: 'Run the shell command `sleep 40` and then say DONE.' });
  },
  g_resume: async () => {
    const first = await appRun({ name: 'g_resume_1_create', promptText: 'Remember the number 4242. Reply with just OK.' });
    if (!first.threadId) return;
    await appRun({ name: 'g_resume_2_resume', workspaceName: 'g_resume_1_create', resumeThreadId: first.threadId, promptText: 'What number did I ask you to remember? Reply with just the number.' });
    await appRun({ name: 'g_resume_3_unknown', resumeThreadId: '00000000-0000-7000-8000-000000000000', skipTurn: true });
  },
  g_cross: async () => {
    // Resume a conversation that codex-acp created, over the app-server.
    if (!crossId) { console.log('g_cross needs --cross-id <ACP session id>'); return; }
    await appRun({ name: 'g_cross', workspaceName: 'g_resume_1_create', resumeThreadId: crossId, promptText: 'What number did I ask you to remember? Reply with just the number.' });
  },
  h_question: async () => {
    await appRun({
      name: 'h_question',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      plan: true,
      answerQuestions: true,
      promptText: 'Before planning, you MUST call your request_user_input tool once to ask me which language to use (options: TypeScript, Python), then wait for my answer and state the chosen language.',
    });
  },
  i_subagent: async () => {
    await appRun({ name: 'i_subagent', approvalPolicy: 'never', sandbox: 'danger-full-access', promptText: 'Use your spawn_agent tool to start one subagent that reads a.txt and reports its contents, wait for it, then tell me what it reported. If you have no spawn_agent tool, say NO_SUBAGENT_TOOL.' });
  },
  j_long: async () => {
    await appRun({
      name: 'j_long',
      sandbox: 'workspace-write',
      promptText: 'Read notes.txt, a.txt and b.txt (use shell cat if easier), then write a five-sentence summary of what they contain.',
      followUps: ['Now list the three file names again in one line.'],
    });
  },
  j_compact: async () => {
    await appRun({
      name: 'j_compact',
      promptText: 'Reply with the word READY.',
      afterTurn: async (wire, threadId) => {
        const compacted = wire.waitFor((frame) => frame.method === 'thread/compacted' || frame.method === 'turn/completed', 60000);
        await wire.request('thread/compact/start', { threadId }, 30000);
        const end = await compacted;
        wire.note({ compactEvent: end?.method ?? 'TIMEOUT' });
        await sleep(1500);
      },
    });
  },
  k_network_off: async () => {
    await appRun({ name: 'k_network_off', approvalPolicy: 'on-request', sandbox: 'workspace-write', networkAccess: false, decision: 'decline', promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.' });
  },
  k_network_on: async () => {
    await appRun({ name: 'k_network_on', approvalPolicy: 'on-request', sandbox: 'workspace-write', networkAccess: true, decision: 'decline', promptText: 'Run exactly: curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com . Report the result or the exact error.' });
  },
};

// ── Main ────────────────────────────────────────────────────────────────────

const table = transport === 'acp' ? ACP_SCENARIOS : APP_SCENARIOS;
const names = only.includes('all') ? Object.keys(table) : only;
fs.mkdirSync(workRoot, { recursive: true });
if (codexHome !== 'inherit') {
  fs.mkdirSync(codexHome, { recursive: true });
  const auth = path.join(codexHome, 'auth.json');
  if (!fs.existsSync(auth)) fs.symlinkSync(path.join(os.homedir(), '.codex', 'auth.json'), auth);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `# probe: intentionally minimal so the user config does not leak into captures\n${arg('config-toml') ?? ''}\n`);
}
console.log(`transport=${transport} bin=${bin} out=${outDir} scenarios=${names.join(',')}`);
for (const name of names) {
  const run = table[name];
  if (!run) { console.error(`unknown scenario ${name}`); continue; }
  console.log(`--- ${name}`);
  try { await run(); } catch (error) { console.error(`scenario ${name} threw`, error); }
}
process.exit(0);
