import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  OPENCODE_ACP_PROFILE,
  OpenCodeAcpSession,
  openCodeAcpModeFor,
  openCodeAcpModels,
  openCodeAcpToolName,
} from '../../src/OpenCodeAcpSession';
import type { HarnessSession, HarnessSessionOptions } from '../../src/HarnessSession';
import type { SessionCallbacks } from '../../src/ClaudeSession';
import { HOLD, fakeAcpLauncher, type FakeAcpChannel } from '../helpers/fake-acp-channel';

// Recorded from `opencode acp` 2.0.32 (see test/fixtures/opencode-acp/). The turn frames are replayed verbatim through
// the in-process fake channel; only the session id is rewritten to the one the fake `session/new` hands out.
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/opencode-acp', name), 'utf8'));
const initializeResult = fixture('initialize-response.json').result;
const sessionNewResult = fixture('session-new-response.json').result;
const SID = sessionNewResult.sessionId as string;

const _check: HarnessSession = new OpenCodeAcpSession('opencode');
void _check;

const responders = (over: Record<string, any> = {}): Record<string, any> => ({
  initialize: () => initializeResult,
  'session/new': () => sessionNewResult,
  'session/set_mode': () => ({}),
  'session/set_config_option': () => ({}),
  'session/set_model': () => { throw { error: { code: -32601, message: '"Method not found": session/set_model' } }; },
  'session/load': () => ({ configOptions: sessionNewResult.configOptions }),
  'session/prompt': () => HOLD,
  ...over,
});

function makeCallbacks(permissionAnswers: boolean[] = []) {
  const messages: Array<{ text: string; tools: Array<{ name: string; toolUseId: string }> }> = [];
  const tokens: string[] = [];
  const toolUses: any[] = [];
  const toolResults: Array<[string, string]> = [];
  const filesEdited: string[][] = [];
  const errors: Error[] = [];
  const events: string[] = [];
  const permissionRequests: Array<{ tool: string; detail: string }> = [];
  const callbacks = {
    onToken: (t: string) => tokens.push(t),
    onThinking: () => undefined,
    onToolUse: (r: any) => toolUses.push(r),
    onMessage: (text: string, tools: any[]) => messages.push({ text, tools }),
    onRecap: () => undefined,
    onDone: () => events.push('done'),
    onInterrupted: () => events.push('interrupted'),
    onError: (e: Error) => errors.push(e),
    onPermissionRequest: async (tool: string, detail: string) => { permissionRequests.push({ tool, detail }); return permissionAnswers.shift() ?? true; },
    onAskUserQuestion: async () => ({}),
    onAskUserQuestionCanceled: vi.fn(),
    onOpenNewTab: async () => ({ threadId: 'x', title: 'x' }),
    onToolResult: (id: string, status: string) => toolResults.push([id, status]),
    onFilesEdited: (paths: string[]) => filesEdited.push(paths),
    onUsage: vi.fn(),
    onCapabilitiesDiscovered: vi.fn(),
    onCommandsChanged: vi.fn(),
    onEnterPlanMode: vi.fn(),
    onNotification: vi.fn(),
    onRawEvent: vi.fn(),
  } as unknown as SessionCallbacks;
  return { callbacks, messages, tokens, toolUses, toolResults, filesEdited, errors, events, permissionRequests };
}

function setup(opts: { options?: Partial<HarnessSessionOptions>; responders?: Record<string, any>; permissionAnswers?: boolean[]; binary?: string } = {}) {
  const { launcher, channels } = fakeAcpLauncher(() => responders(opts.responders));
  const cb = makeCallbacks(opts.permissionAnswers);
  const session = new OpenCodeAcpSession(opts.binary ?? 'opencode', launcher, 5_000);
  const options: HarnessSessionOptions = { cwd: '/work', permissionMode: 'default', extraEnvRaw: '', callbacks: cb.callbacks, ...opts.options };
  const promptId = () => channels[0].requests('session/prompt').slice(-1)[0].id as number;
  return { session, options, channels, cb, promptId };
}

/** Replay the agent-originated frames of a recorded turn, then answer `session/prompt` with the recorded result. */
function replayTurn(channel: FakeAcpChannel, recorded: any, promptId: number): void {
  const swap = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(recorded.sessionId, SID));
  for (const frame of recorded.frames) {
    if (frame.dir !== 'in' || frame.result !== undefined || frame.error !== undefined) continue;
    const { dir: _dir, tMs: _tMs, ...message } = swap(frame);
    if (message.method === 'session/request_permission') channel.request(`perm-${message.id}`, message.method, message.params);
    else channel.agentSend(message);
  }
  channel.respond(promptId, swap(recorded.result).result);
}

const permissionReplies = (channel: FakeAcpChannel) => channel.written.filter((m) => m.method === undefined && m.result?.outcome).map((m) => m.result.outcome);

describe('OpenCode ACP profile (pure)', () => {
  it('maps plugin permission modes to the build and plan agents', () => {
    expect(openCodeAcpModeFor('plan')).toBe('plan');
    for (const mode of ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'] as const) expect(openCodeAcpModeFor(mode)).toBe('build');
    expect(OPENCODE_ACP_PROFILE.buildLaunchArgs('plan')).toEqual(['acp']);
    expect(OPENCODE_ACP_PROFILE.harness).toBe('opencode');
    expect(OPENCODE_ACP_PROFILE.rawEventPrefix).toBe('opencode-acp');
  });

  it('reads the model catalog from the recorded configOptions', () => {
    const models = openCodeAcpModels(sessionNewResult);
    expect(models.length).toBeGreaterThanOrEqual(5);
    expect(models[0]).toEqual(expect.objectContaining({ value: expect.stringContaining('/'), displayName: expect.any(String) }));
    expect(openCodeAcpModels({})).toEqual([]);
  });

  it('names tools by the recorded OpenCode tool id, then by ACP kind', () => {
    expect(openCodeAcpToolName({ name: 'shell', kind: 'execute', title: 'echo done' })).toBe('Bash');
    expect(openCodeAcpToolName({ name: 'write', kind: 'edit' })).toBe('Write');
    expect(openCodeAcpToolName({ name: 'weird', kind: 'search' })).toBe('Grep');
    expect(openCodeAcpToolName({ name: 'agent-threads_search_vault' })).toBe('search_vault');
    expect(openCodeAcpToolName({})).toBe('tool');
  });
});

describe('OpenCodeAcpSession handshake', () => {
  it('launches `opencode acp`, advertises no client fs/terminal but elicitation forms, and reports the model catalog', async () => {
    const t = setup({ binary: '/x/opencode' });
    await t.session.start(t.options);
    expect(t.channels[0].options.binaryPath).toBe('/x/opencode');
    expect(t.channels[0].options.args).toEqual(['acp']);
    expect(t.channels[0].requests('initialize')[0].params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    });
    expect(t.cb.callbacks.onCapabilitiesDiscovered).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ value: expect.any(String) })]), []);
    expect(t.cb.callbacks.onRawEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'opencode-acp/initialize' }));
    t.session.close();
  });

  it('switches the agent with set_mode and the model with set_config_option (set_model does not exist)', async () => {
    const t = setup({ options: { permissionMode: 'plan', model: 'openai/gpt-daybreak-blue-latest' } });
    await t.session.start(t.options);
    const ch = t.channels[0];
    expect(ch.requests('session/set_mode')[0].params).toEqual({ sessionId: SID, modeId: 'plan' });
    expect(ch.requests('session/set_config_option')[0].params).toEqual({ sessionId: SID, configId: 'model', value: 'openai/gpt-daybreak-blue-latest' });
    expect(ch.requests('session/set_model')).toHaveLength(0);
    await t.session.setModel('llm-server/qwen3.5:9b');
    expect(ch.requests('session/set_config_option')[1].params.value).toBe('llm-server/qwen3.5:9b');
    await t.session.setPermissionMode('default');
    expect(ch.requests('session/set_mode')[1].params.modeId).toBe('build');
    t.session.close();
  });

  it('does not set the mode when the agent already runs it, and ignores a model it does not offer', async () => {
    const t = setup({ options: { model: 'nope/ghost' } });
    await t.session.start(t.options);
    expect(t.channels[0].requests('session/set_mode')).toHaveLength(0);
    expect(t.channels[0].requests('session/set_config_option')).toHaveLength(0);
    t.session.close();
  });

  it('degrades to a warning, not a throw, when the agent rejects a model change', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ responders: { 'session/set_config_option': () => { throw { error: { code: -32602, message: 'bad' } }; } } });
    await t.session.start(t.options);
    await expect(t.session.setModel('openai/gpt-daybreak-blue-latest')).resolves.toBeUndefined();
    warn.mockRestore();
    t.session.close();
  });

  it('registers external MCP servers and the host-tool bridge through session/new mcpServers', async () => {
    const t = setup({ options: { opencode: { mcpServers: { remote: { type: 'http', url: 'http://x/mcp', headers: { H: 'v' } } } } } });
    await t.session.start(t.options);
    const servers = t.channels[0].requests('session/new')[0].params.mcpServers;
    expect(servers[0]).toEqual({ type: 'http', name: 'remote', url: 'http://x/mcp', headers: [{ name: 'H', value: 'v' }] });
    expect(servers[1]).toEqual(expect.objectContaining({ type: 'http', name: 'agent-threads', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) }));
    t.session.close();
  });
});

describe('OpenCodeAcpSession turns (recorded frames)', () => {
  it('streams the recorded text turn and reports the turn usage', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('Reply with exactly the single word PONG and nothing else.');
    await vi.waitFor(() => expect(t.channels[0].requests('session/prompt')).toHaveLength(1));
    replayTurn(t.channels[0], fixture('prompt-text-stream.json'), t.promptId());
    await vi.waitFor(() => expect(t.cb.events).toContain('done'));
    expect(t.cb.tokens.join('')).toBe('PONG');
    expect(t.cb.messages.map((m) => m.text)).toEqual(['PONG']);
    expect(t.cb.callbacks.onUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: 'opencode', lastTurnTokens: expect.objectContaining({ total: 7789, input: 873, output: 4 }) }));
    expect(t.cb.errors).toEqual([]);
    expect(t.session.turnInFlight).toBe(false);
    t.session.close();
  });

  it('asks for a write and a shell command in default mode: allow once, then reject, with the recorded diff on the card', async () => {
    const t = setup({ permissionAnswers: [true, false] });
    await t.session.start(t.options);
    t.session.send('write then shell');
    await vi.waitFor(() => expect(t.channels[0].requests('session/prompt')).toHaveLength(1));
    replayTurn(t.channels[0], fixture('prompt-tools-ask-permissions.json'), t.promptId());
    await vi.waitFor(() => expect(t.cb.events.length).toBeGreaterThan(0));
    expect(t.cb.permissionRequests.map((p) => p.tool)).toEqual(['OpenCode: Write', 'OpenCode: Bash']);
    expect(t.cb.permissionRequests[0].detail).toContain('+ hi');
    expect(t.cb.permissionRequests[1].detail).toBe('echo done');
    expect(permissionReplies(t.channels[0])).toEqual([
      { outcome: 'selected', optionId: 'once' },
      { outcome: 'selected', optionId: 'reject' },
    ]);
    expect(t.cb.filesEdited).toEqual([['/SANDBOX/work/ask.txt']]);
    expect(t.cb.toolResults.map(([, status]) => status).sort()).toEqual(['error', 'success']);
    expect(t.cb.callbacks.onUsage).toHaveBeenCalled();
    t.session.close();
  });

  it('does not prompt when the mode allows it: acceptEdits writes silently, plan refuses the write', async () => {
    const accept = setup({ options: { permissionMode: 'acceptEdits' }, permissionAnswers: [true] });
    await accept.session.start(accept.options);
    accept.session.send('go');
    await vi.waitFor(() => expect(accept.channels[0].requests('session/prompt')).toHaveLength(1));
    replayTurn(accept.channels[0], fixture('prompt-tools-ask-permissions.json'), accept.promptId());
    await vi.waitFor(() => expect(accept.cb.events.length).toBeGreaterThan(0));
    expect(accept.cb.permissionRequests.map((p) => p.tool)).toEqual(['OpenCode: Bash']);
    expect(permissionReplies(accept.channels[0])[0]).toEqual({ outcome: 'selected', optionId: 'once' });
    accept.session.close();

    const plan = setup({ options: { permissionMode: 'plan' } });
    await plan.session.start(plan.options);
    plan.session.send('go');
    await vi.waitFor(() => expect(plan.channels[0].requests('session/prompt')).toHaveLength(1));
    replayTurn(plan.channels[0], fixture('prompt-tools-ask-permissions.json'), plan.promptId());
    await vi.waitFor(() => expect(plan.cb.events.length).toBeGreaterThan(0));
    expect(permissionReplies(plan.channels[0])[0]).toEqual({ outcome: 'selected', optionId: 'reject' });
    expect(plan.cb.callbacks.onEnterPlanMode).toHaveBeenCalled();
    plan.session.close();
  });

  it('surfaces a recorded provider error (no model route) as an error, not a hang', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('write then shell');
    await vi.waitFor(() => expect(t.channels[0].requests('session/prompt')).toHaveLength(1));
    // Shape observed on the wire for an unroutable model (-32603, errorName provider.no-route).
    const error = { code: -32603, message: 'Model unavailable', data: { errorName: 'provider.no-route' } };
    t.channels[0].agentSend({ jsonrpc: '2.0', id: t.promptId(), error });
    await vi.waitFor(() => expect(t.cb.errors).toHaveLength(1));
    expect(t.cb.errors[0].message).toMatch(/Model unavailable/);
    expect(t.session.turnInFlight).toBe(false);
    t.session.close();
  });
});

describe('OpenCodeAcpSession cancel and resume', () => {
  it('cancels with session/cancel and reports the cancelled stop as interrupted', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('hang');
    await vi.waitFor(() => expect(t.channels[0].requests('session/prompt')).toHaveLength(1));
    t.channels[0].update(SID, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
    await t.session.interrupt();
    expect(t.channels[0].notifications('session/cancel')[0].params.sessionId).toBe(SID);
    t.channels[0].respond(t.promptId(), { stopReason: 'cancelled' });
    await vi.waitFor(() => expect(t.cb.events).toContain('interrupted'));
    expect(t.cb.errors).toEqual([]);
    expect(t.session.turnInFlight).toBe(false);
    t.session.close();
  });

  it('resumes through session/load, swallowing replayed history', async () => {
    let channels: FakeAcpChannel[] = [];
    const t = setup({
      options: { resume: 'ses_old' },
      responders: {
        'session/load': () => {
          channels[0].update('ses_old', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old reply' } });
          return { configOptions: sessionNewResult.configOptions };
        },
      },
    });
    channels = t.channels;
    await t.session.start(t.options);
    expect(t.channels[0].requests('session/load')[0].params).toEqual({ sessionId: 'ses_old', cwd: '/work', mcpServers: [] });
    expect(t.channels[0].requests('session/new')).toHaveLength(0);
    expect(t.cb.tokens).toEqual([]);
    t.session.close();
  });
});
