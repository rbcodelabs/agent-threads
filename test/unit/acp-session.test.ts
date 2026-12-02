import { describe, expect, it, vi } from 'vitest';
import { AcpSession, type AcpInboundKind, type AcpTurnResetReason } from '../../src/AcpSession';
import type { AcpAgentProfile } from '../../src/AcpAgentProfile';
import { acpEditedPaths, defaultAcpToolSummary, type AcpToolCall } from '../../src/acpTools';
import { resolveAcpPermission } from '../../src/acpPermissions';
import type { HarnessSession, HarnessSessionOptions } from '../../src/HarnessSession';
import type { SessionCallbacks } from '../../src/ClaudeSession';
import { FakeAcpChannel, HOLD, fakeAcpLauncher } from '../helpers/fake-acp-channel';

const TEST_PROFILE: AcpAgentProfile = {
  harness: 'antigravity',
  label: 'TestAgent',
  rawEventPrefix: 'test',
  installHint: 'Install testagent.',
  clientCapabilities: { terminal: false, custom: { yes: true } },
  compatibilityHint: ' (check the version)',
  buildLaunchArgs: (mode) => (mode === 'bypassPermissions' ? ['acp', '--yolo'] : ['acp']),
  sessionModeFor: (mode) => (mode === 'plan' ? 'plan' : 'default'),
  mapPermission: resolveAcpPermission,
  toolName: (tool) => tool.name ?? 'tool',
  toolSummary: defaultAcpToolSummary,
  editedPaths: (tool) => acpEditedPaths(tool),
  permissionDetail: defaultAcpToolSummary,
  parseModels: (setup) => (setup?.models?.availableModels ?? []).map((m: any) => ({ value: m.modelId, displayName: m.name ?? m.modelId, description: '' })),
  readHarnessOptions: (options) => ({ mcpServers: options.antigravity?.mcpServers }),
};

/** No hooks overridden: proves the base is a complete, working harness on its own. */
class TestAcpSession extends AcpSession {
  constructor(binaryPath: string, launcher: any, startTimeoutMs?: number, profile: AcpAgentProfile = TEST_PROFILE) {
    super(profile, binaryPath, launcher, startTimeoutMs);
  }
}

const _check: HarnessSession = new TestAcpSession('test', undefined);
void _check;

const defaultResponders = (over: Record<string, any> = {}): Record<string, any> => ({
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: 'fake', version: '1.0.0' }, agentCapabilities: { loadSession: true } }),
  'session/new': () => ({
    sessionId: 'S1',
    modes: { currentModeId: 'default' },
    models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1' }, { modelId: 'm2', name: 'M2' }] },
  }),
  'session/set_mode': () => ({}),
  'session/set_model': () => ({}),
  'session/load': () => ({ modes: { currentModeId: 'default' } }),
  'session/prompt': () => HOLD,
  ...over,
});

function makeCallbacks() {
  const log: string[] = [];
  const messages: Array<{ text: string; tools: string[] }> = [];
  const toolResults: Array<[string, string]> = [];
  const filesEdited: string[][] = [];
  const tokens: string[] = [];
  const thoughts: string[] = [];
  const errors: Error[] = [];
  const permissionRequests: Array<{ tool: string; detail: string }> = [];
  let permissionAnswer = true;
  const callbacks = {
    onToken: (t: string) => { tokens.push(t); log.push('token'); },
    onThinking: (t: string) => thoughts.push(t),
    onToolUse: (r: any) => log.push(`toolUse:${r.toolUseId}`),
    onMessage: (text: string, tools: Array<{ toolUseId: string }>) => { messages.push({ text, tools: tools.map((t) => t.toolUseId) }); log.push('message'); },
    onRecap: () => undefined,
    onDone: (_s: string, _c: number, _n: number, meta?: unknown) => log.push(`done${meta ? `:${JSON.stringify(meta)}` : ''}`),
    onInterrupted: () => log.push('interrupted'),
    onError: (e: Error) => { errors.push(e); log.push('error'); },
    onPermissionRequest: async (tool: string, detail: string) => { permissionRequests.push({ tool, detail }); return permissionAnswer; },
    onAskUserQuestion: async () => ({}),
    onAskUserQuestionCanceled: vi.fn(),
    onOpenNewTab: async () => ({ threadId: 'x', title: 'x' }),
    onToolResult: (id: string, status: string) => { toolResults.push([id, status]); log.push(`toolResult:${id}:${status}`); },
    onFilesEdited: (paths: string[]) => filesEdited.push(paths),
    onUsage: vi.fn(),
    onCapabilitiesDiscovered: vi.fn(),
    onCommandsChanged: vi.fn(),
    onEnterPlanMode: vi.fn(),
    onNotification: vi.fn(),
    onRawEvent: vi.fn(),
  } as unknown as SessionCallbacks;
  return { callbacks, log, messages, toolResults, filesEdited, tokens, thoughts, errors, permissionRequests, setPermissionAnswer: (v: boolean) => { permissionAnswer = v; } };
}

function setup(opts: {
  responders?: Record<string, any> | ((index: number) => Record<string, any>);
  options?: Partial<HarnessSessionOptions>;
  profile?: AcpAgentProfile;
  create?: (launcher: any, profile: AcpAgentProfile) => TestAcpSession;
} = {}) {
  const resp = opts.responders ?? {};
  const { launcher, channels } = fakeAcpLauncher((index) => defaultResponders(typeof resp === 'function' ? resp(index) : resp));
  const cb = makeCallbacks();
  const profile = opts.profile ?? TEST_PROFILE;
  const session = opts.create ? opts.create(launcher, profile) : new TestAcpSession('testagent', launcher, 5_000, profile);
  const options: HarnessSessionOptions = { cwd: '/work', permissionMode: 'default', extraEnvRaw: '', callbacks: cb.callbacks, ...opts.options };
  const promptId = () => channels[channels.length - 1].requests('session/prompt').slice(-1)[0].id as number;
  const prompts = () => channels.flatMap((c) => c.requests('session/prompt'));
  const finish = (channel: FakeAcpChannel, stopReason = 'end_turn', extra: Record<string, unknown> = {}) => channel.respond(promptId(), { stopReason, ...extra });
  return { session, options, channels, cb, promptId, prompts, finish };
}

describe('AcpSession handshake and session setup', () => {
  it('spawns with the profile launch args and sends protocol version and client capabilities', async () => {
    const t = setup();
    await t.session.start(t.options);
    expect(t.channels).toHaveLength(1);
    expect(t.channels[0].options.binaryPath).toBe('testagent');
    expect(t.channels[0].options.args).toEqual(['acp']);
    expect(t.channels[0].options.cwd).toBe('/work');
    const init = t.channels[0].requests('initialize')[0];
    expect(init.params).toEqual({ protocolVersion: 1, clientCapabilities: { terminal: false, custom: { yes: true } } });
    expect(t.cb.callbacks.onRawEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'test/initialize' }));
    expect(t.cb.callbacks.onCapabilitiesDiscovered).toHaveBeenCalledWith([{ value: 'm1', displayName: 'M1', description: '' }, { value: 'm2', displayName: 'M2', description: '' }], []);
  });

  it('uses the profile label and install hint in start failures, and the compatibility hint when no session id returns', async () => {
    const missing = setup({ create: (_l, profile) => new TestAcpSession('nope', (options: any) => {
      const channel = new FakeAcpChannel(options);
      queueMicrotask(() => channel.exit(null, Object.assign(new Error('spawn nope ENOENT'), { code: 'ENOENT' })));
      return channel;
    }, 5_000, profile) });
    await expect(missing.session.start(missing.options)).rejects.toThrow(/Could not start TestAgent.*"nope" was not found\. Install testagent\./);

    const noId = setup({ responders: { 'session/new': () => ({}) } });
    await expect(noId.session.start(noId.options)).rejects.toThrow('TestAgent did not return a session id. (check the version)');
    expect(noId.channels[0].killed).toBe(true);
  });

  it('passes MCP servers in ACP name/value shape to session/new', async () => {
    const t = setup({ options: { antigravity: { mcpServers: {
      local: { command: 'node', args: ['srv.js'], env: { A: '1' } },
      remote: { type: 'http', url: 'http://x/mcp', headers: { H: 'v' } },
    } } } });
    await t.session.start(t.options);
    const params = t.channels[0].requests('session/new')[0].params;
    expect(params.cwd).toBe('/work');
    // External servers keep their order, and the host-tool bridge (a loopback http server) is appended after them.
    expect(params.mcpServers.slice(0, 2)).toEqual([
      { name: 'local', command: 'node', args: ['srv.js'], env: [{ name: 'A', value: '1' }] },
      { type: 'http', name: 'remote', url: 'http://x/mcp', headers: [{ name: 'H', value: 'v' }] },
    ]);
    expect(params.mcpServers).toHaveLength(3);
    expect(params.mcpServers[2]).toEqual(expect.objectContaining({ type: 'http', name: 'agent-threads', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) }));
    t.session.close();
  });

  it('sets mode and model only when they differ from the agent defaults', async () => {
    const same = setup({ options: { model: 'm1' } });
    await same.session.start(same.options);
    expect(same.channels[0].requests('session/set_mode')).toHaveLength(0);
    expect(same.channels[0].requests('session/set_model')).toHaveLength(0);

    const differs = setup({ options: { permissionMode: 'plan', model: 'm2' } });
    await differs.session.start(differs.options);
    expect(differs.channels[0].requests('session/set_mode')[0].params).toEqual({ sessionId: 'S1', modeId: 'plan' });
    expect(differs.channels[0].requests('session/set_model')[0].params).toEqual({ sessionId: 'S1', modelId: 'm2' });

    const unknown = setup({ options: { model: 'ghost' } });
    await unknown.session.start(unknown.options);
    expect(unknown.channels[0].requests('session/set_model')).toHaveLength(0);

    // Live changes: setModel always switches; setPermissionMode only when the mapped mode changes.
    await same.session.setModel('m2');
    expect(same.channels[0].requests('session/set_model')).toHaveLength(1);
    await same.session.setPermissionMode('default');
    expect(same.channels[0].requests('session/set_mode')).toHaveLength(0);
    await same.session.setPermissionMode('plan');
    expect(same.channels[0].requests('session/set_mode')[0].params.modeId).toBe('plan');
  });
});

describe('AcpSession resume', () => {
  const replay = (channel: () => FakeAcpChannel | undefined, frames: number) => () => {
    for (let i = 0; i < frames; i++) channel()?.update('OLD', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `old ${i}` } });
    return { sessionId: 'OLD', modes: { currentModeId: 'default' }, models: { currentModelId: 'm1', availableModels: [] } };
  };

  it('swallows replayed history and does not prepend the fallback transcript', async () => {
    let channels: FakeAcpChannel[] = [];
    const t = setup({
      options: { resume: 'OLD', resumeFallbackHistory: 'HISTORY\n' },
      responders: { 'session/load': replay(() => channels[0], 3) },
    });
    channels = t.channels;
    await t.session.start(t.options);
    expect(t.channels[0].requests('session/load')[0].params).toEqual({ sessionId: 'OLD', cwd: '/work', mcpServers: [] });
    expect(t.channels[0].requests('session/new')).toHaveLength(0);
    expect(t.cb.tokens).toEqual([]);
    expect(t.cb.messages).toEqual([]);
    t.session.send('hello');
    expect(t.channels[0].requests('session/prompt')[0].params.prompt[0].text).toBe('hello');
  });

  it('treats zero replayed history as a failed resume and prepends the transcript to the first prompt only', async () => {
    const t = setup({ options: { resume: 'OLD', resumeFallbackHistory: 'HISTORY\n' }, responders: { 'session/load': () => ({ modes: { currentModeId: 'default' } }) } });
    await t.session.start(t.options);
    t.session.send('hello');
    expect(t.prompts()[0].params.prompt[0].text).toBe('HISTORY\nhello');
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    t.session.send('again');
    expect(t.prompts()[1].params.prompt[0].text).toBe('again');
  });

  it('falls back to session/new when session/load is rejected', async () => {
    const t = setup({ options: { resume: 'OLD', resumeFallbackHistory: 'HISTORY\n' }, responders: { 'session/load': () => { throw { error: { code: -32000, message: 'no such session' } }; } } });
    await t.session.start(t.options);
    expect(t.channels[0].requests('session/new')).toHaveLength(1);
    t.session.send('hello');
    expect(t.prompts()[0].params.prompt[0].text).toBe('HISTORY\nhello');
  });

  it('skips session/load when the agent does not advertise loadSession', async () => {
    const t = setup({ options: { resume: 'OLD' }, responders: { initialize: () => ({ agentCapabilities: {} }) } });
    await t.session.start(t.options);
    expect(t.channels[0].requests('session/load')).toHaveLength(0);
    expect(t.channels[0].requests('session/new')).toHaveLength(1);
  });
});

describe('AcpSession turns', () => {
  it('streams text, closes a message with the tools that followed it, and reports edited files', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    const ch = t.channels[0];
    ch.update('S1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } });
    ch.update('S1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'edit.' } });
    ch.update('S1', { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'write_file', kind: 'edit', status: 'in_progress', locations: [{ path: '/work/a.txt' }] });
    ch.update('S1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'diff', path: '/work/a.txt', newText: 'x' }] });
    ch.update('S1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
    t.finish(ch);
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    expect(t.cb.messages).toEqual([{ text: 'Let me edit.', tools: ['c1'] }, { text: 'Done.', tools: [] }]);
    expect(t.cb.tokens).toEqual(['Let me ', 'edit.', 'Done.']);
    expect(t.cb.toolResults).toEqual([['c1', 'success']]);
    expect(t.cb.filesEdited).toEqual([['/work/a.txt']]);
    expect(t.session.turnInFlight).toBe(false);
    expect(t.cb.log).toEqual(['token', 'token', 'toolUse:c1', 'toolResult:c1:success', 'message', 'token', 'message', 'done']);
  });

  it('ignores updates for other sessions and failed tools do not report edits', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    const ch = t.channels[0];
    ch.update('OTHER', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'nope' } });
    ch.update('S1', { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'write_file', kind: 'edit', status: 'failed', locations: [{ path: '/work/a.txt' }] });
    t.finish(ch);
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    expect(t.cb.tokens).toEqual([]);
    expect(t.cb.toolResults).toEqual([['c1', 'error']]);
    expect(t.cb.filesEdited).toEqual([]);
  });

  it('prefixes the system prompt on the first prompt only, queues a second message, and reports queuedTurnCount', async () => {
    const t = setup({ options: { appendSystemPrompt: 'BE BRIEF' } });
    await t.session.start(t.options);
    t.session.send('one', undefined, 'u1');
    t.session.send('two', undefined, 'u2');
    expect(t.prompts()).toHaveLength(1);
    expect(t.prompts()[0].params.prompt[0].text).toBe('<system-instructions>\nBE BRIEF\n</system-instructions>\n\none');
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(t.prompts()).toHaveLength(2));
    expect(t.prompts()[1].params.prompt[0].text).toBe('two');
    expect(t.cb.log[t.cb.log.length - 1]).toBe('done:{"queuedTurnCount":1,"userMessageUuid":"u1"}');
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(t.cb.log.filter((l) => l.startsWith('done'))).toHaveLength(2));
    expect(t.cb.log[t.cb.log.length - 1]).toBe('done:{"userMessageUuid":"u2"}');
  });

  it('attaches images, announces plan mode, and notes an early stop', async () => {
    const t = setup({ options: { permissionMode: 'plan' } });
    await t.session.start(t.options);
    t.session.send('look', [{ mediaType: 'image/png', base64: 'AAA' } as any]);
    const prompt = t.prompts()[0].params.prompt;
    expect(prompt.find((b: any) => b.type === 'image')).toEqual({ type: 'image', mimeType: 'image/png', data: 'AAA' });
    expect(t.cb.callbacks.onEnterPlanMode).toHaveBeenCalled();
    t.finish(t.channels[0], 'max_tokens');
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    expect(t.cb.callbacks.onNotification).toHaveBeenCalledWith('TestAgent stopped early (max tokens).', 'medium');
  });

  it('reports a refusal as an error and a thrown prompt as an error with tools settled', async () => {
    const refused = setup();
    await refused.session.start(refused.options);
    refused.session.send('go');
    refused.finish(refused.channels[0], 'refusal');
    await vi.waitFor(() => expect(refused.cb.errors).toHaveLength(1));
    expect(refused.cb.errors[0].message).toBe('TestAgent declined to continue with this request.');
    expect(refused.session.turnInFlight).toBe(false);

    const failed = setup();
    await failed.session.start(failed.options);
    failed.session.send('go');
    failed.channels[0].update('S1', { sessionUpdate: 'tool_call', toolCallId: 'c9', name: 'run', kind: 'execute', status: 'in_progress' });
    failed.channels[0].agentSend({ jsonrpc: '2.0', id: failed.promptId(), error: { code: -32000, message: 'boom' } });
    await vi.waitFor(() => expect(failed.cb.errors).toHaveLength(1));
    expect(failed.cb.errors[0].message).toBe('boom');
    expect(failed.cb.toolResults).toEqual([['c9', 'error']]);
  });

  it('tracks context usage and cumulative token usage', async () => {
    const t = setup({ options: { model: 'm1' } });
    await t.session.start(t.options);
    t.session.send('go');
    t.channels[0].update('S1', { sessionUpdate: 'usage_update', used: 250, size: 1000 });
    expect(await t.session.getContextUsage()).toEqual(expect.objectContaining({ totalTokens: 250, maxTokens: 1000, percentage: 25, model: 'm1' }));
    t.finish(t.channels[0], 'end_turn', { usage: { totalTokens: 10, inputTokens: 6, outputTokens: 4 } });
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    expect(t.cb.callbacks.onUsage).toHaveBeenCalledTimes(1);
    const snapshot = await t.session.getUsageSnapshot();
    expect(snapshot?.provider).toBe('antigravity');
    expect(snapshot?.tokens).toEqual(expect.objectContaining({ total: 10, input: 6, output: 4 }));
  });

  it('logs non-streaming updates under the profile prefix and forwards the command list', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    t.channels[0].update('S1', { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help', description: 'Help' }] });
    t.channels[0].update('S1', { sessionUpdate: 'plan', entries: [] });
    expect(t.cb.callbacks.onCommandsChanged).toHaveBeenCalledWith([{ name: 'help', description: 'Help', argumentHint: '' }]);
    expect(t.cb.callbacks.onRawEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'test/plan' }));
  });
});

describe('AcpSession permissions and elicitation', () => {
  const req = (tool: AcpToolCall) => ({
    sessionId: 'S1',
    toolCall: tool,
    options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
  });

  it('allows read-only kinds, denies under dontAsk, and prompts otherwise using the profile name and detail', async () => {
    const t = setup();
    await t.session.start(t.options);
    expect(await t.session.handlePermissionRequest(req({ toolCallId: 'r', kind: 'read', name: 'read' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    const prompted = t.session.handlePermissionRequest(req({ toolCallId: 'p', kind: 'execute', name: 'run', rawInput: { command: 'ls -la' } }));
    expect(t.session.hasPendingPermission).toBe(true);
    expect(await prompted).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(t.cb.permissionRequests).toEqual([{ tool: 'TestAgent: run', detail: 'ls -la' }]);
    expect(t.session.hasPendingPermission).toBe(false);
    t.cb.setPermissionAnswer(false);
    expect(await t.session.handlePermissionRequest(req({ toolCallId: 'p2', kind: 'execute', name: 'run' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });

    const unattended = setup({ options: { permissionMode: 'dontAsk' } });
    await unattended.session.start(unattended.options);
    expect(await unattended.session.handlePermissionRequest(req({ toolCallId: 'x', kind: 'execute' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
    const bypass = setup({ options: { permissionMode: 'bypassPermissions' } });
    await bypass.session.start(bypass.options);
    expect(await bypass.session.handlePermissionRequest(req({ toolCallId: 'x', kind: 'execute' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
  });

  it('a per-thread denylist refuses the shell and edits even in a permissive mode', async () => {
    const t = setup({ options: { permissionMode: 'bypassPermissions', disallowedTools: ['Bash', 'Write'] } });
    await t.session.start(t.options);
    expect(await t.session.handlePermissionRequest(req({ toolCallId: 'a', kind: 'execute' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
    expect(await t.session.handlePermissionRequest(req({ toolCallId: 'b', kind: 'edit' }))).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  });

  it('answers permission requests over the wire and cancels a pending one on interrupt', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    const ch = t.channels[0];
    ch.request('perm-1', 'session/request_permission', req({ toolCallId: 'p', kind: 'execute', name: 'run' }));
    await vi.waitFor(() => expect(ch.replyTo('perm-1')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));

    t.cb.callbacks.onPermissionRequest = () => new Promise<boolean>(() => undefined);
    ch.request('perm-2', 'session/request_permission', req({ toolCallId: 'q', kind: 'execute', name: 'run' }));
    await vi.waitFor(() => expect(t.session.hasPendingPermission).toBe(true));
    await t.session.interrupt();
    await vi.waitFor(() => expect(ch.replyTo('perm-2')?.result).toEqual({ outcome: { outcome: 'cancelled' } }));
  });

  it('declines elicitation when the profile has none, cancels in dontAsk, and declines unsupported forms', async () => {
    const t = setup();
    await t.session.start(t.options);
    expect(await t.session.handleElicitationCreate({ sessionId: 'S1', requestedSchema: { properties: { a: { type: 'string' } } } })).toEqual({ action: 'decline' });

    const unattended = setup({ options: { permissionMode: 'dontAsk' } });
    await unattended.session.start(unattended.options);
    expect(await unattended.session.handleElicitationCreate({ sessionId: 'S1' })).toEqual({ action: 'cancel' });

    const withElicitation = setup({ profile: { ...TEST_PROFILE, elicitation: {
      parse: (params: any) => (params?.mode === 'form' ? [{ askQuestion: { id: 'q', question: 'Q?', header: '', options: [], multiSelect: false, allowOther: true, source: 'antigravity' } }] : null),
      buildReply: (_fields: any, answers: Record<string, string>) => ({ action: 'accept', content: answers }),
    } } });
    await withElicitation.session.start(withElicitation.options);
    expect(await withElicitation.session.handleElicitationCreate({ sessionId: 'S1', mode: 'url' })).toEqual({ action: 'decline' });
    withElicitation.cb.callbacks.onAskUserQuestion = async () => ({ q: 'yes' });
    expect(await withElicitation.session.handleElicitationCreate({ sessionId: 'S1', mode: 'form' })).toEqual({ action: 'accept', content: { q: 'yes' } });
  });

  it('cancels a pending elicitation on close and notifies the card', async () => {
    const t = setup({ profile: { ...TEST_PROFILE, elicitation: {
      parse: () => [{ askQuestion: { id: 'q', question: 'Q?', header: '', options: [], multiSelect: false, allowOther: true, source: 'antigravity' } }],
      buildReply: () => ({ action: 'accept' }),
    } } });
    await t.session.start(t.options);
    t.cb.callbacks.onAskUserQuestion = () => new Promise(() => undefined);
    const pending = t.session.handleElicitationCreate({ sessionId: 'S1', mode: 'form' });
    expect(t.session.hasPendingElicitation).toBe(true);
    t.session.close();
    expect(await pending).toEqual({ action: 'cancel' });
    expect(t.cb.callbacks.onAskUserQuestionCanceled).toHaveBeenCalled();
  });
});

describe('AcpSession interrupt, close and crash', () => {
  it('interrupts with session/cancel and reports the cancelled stop as interrupted, dropping queued turns', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    t.session.send('queued');
    await t.session.interrupt();
    expect(t.channels[0].notifications('session/cancel')[0].params).toEqual({ sessionId: 'S1' });
    t.finish(t.channels[0], 'cancelled');
    await vi.waitFor(() => expect(t.cb.log).toContain('interrupted'));
    expect(t.cb.log).not.toContain('done');
    expect(t.prompts()).toHaveLength(1);
    expect(t.session.turnInFlight).toBe(false);
  });

  it('close() kills the child and makes send() fail fast', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.close();
    expect(t.channels[0].killed).toBe(true);
    expect(() => t.session.send('x')).toThrow('TestAgent session is not running');
    await t.session.interrupt();
  });

  it('reports a channel exit mid-turn as one error with tools settled, then refuses sends', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    t.channels[0].update('S1', { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run', kind: 'execute', status: 'in_progress' });
    t.channels[0].exit(1);
    await vi.waitFor(() => expect(t.cb.errors).toHaveLength(1));
    expect(t.cb.errors[0].message).toMatch(/TestAgent exited unexpectedly/);
    expect(t.cb.toolResults).toEqual([['c1', 'error']]);
    expect(t.session.turnInFlight).toBe(false);
    expect(() => t.session.send('x')).toThrow('not running');
  });
});

describe('AcpSession relaunch when launch args change', () => {
  it('relaunches with the new args and session/load on the same id when idle', async () => {
    const t = setup();
    await t.session.start(t.options);
    // A mode change that maps to the same launch args never relaunches.
    await t.session.setPermissionMode('acceptEdits');
    expect(t.channels).toHaveLength(1);
    await t.session.setPermissionMode('bypassPermissions');
    expect(t.channels).toHaveLength(2);
    expect(t.channels[0].killed).toBe(true);
    expect(t.channels[1].options.args).toEqual(['acp', '--yolo']);
    expect(t.channels[1].requests('session/load')[0].params.sessionId).toBe('S1');
    await t.session.setPermissionMode('bypassPermissions');
    expect(t.channels).toHaveLength(2);
  });

  it('defers the relaunch until the active turn settles and then relaunches', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.session.send('go');
    await t.session.setPermissionMode('bypassPermissions');
    expect(t.channels).toHaveLength(1);
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(t.channels).toHaveLength(2));
    await vi.waitFor(() => expect(t.session.canIdleReap()).toBe(true));
    expect(t.cb.log).toContain('done');
  });

  it('queues a send made while the launch args are stale, relaunches, then runs it on the new child', async () => {
    const t = setup();
    await t.session.start(t.options);
    t.options.permissionMode = 'bypassPermissions';
    t.session.send('after toggle');
    expect(t.prompts()).toHaveLength(0);
    await vi.waitFor(() => expect(t.channels).toHaveLength(2));
    await vi.waitFor(() => expect(t.prompts()).toHaveLength(1));
    expect(t.channels[1].requests('session/prompt')[0].params.prompt[0].text).toBe('after toggle');
  });
});

describe('AcpSession canIdleReap', () => {
  it('is false while a turn runs, a prompt or question is open, a relaunch is in flight, or background work remains', async () => {
    class BusySession extends TestAcpSession {
      busy = false;
      protected override hasBackgroundWork(): boolean { return this.busy; }
    }
    const t = setup({ create: (launcher, profile) => new BusySession('testagent', launcher, 5_000, profile) });
    const session = t.session as BusySession;
    await session.start(t.options);
    expect(session.canIdleReap()).toBe(true);
    session.busy = true;
    expect(session.canIdleReap()).toBe(false);
    session.busy = false;

    session.send('go');
    expect(session.canIdleReap()).toBe(false);
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(session.canIdleReap()).toBe(true));

    t.cb.callbacks.onPermissionRequest = () => new Promise<boolean>(() => undefined);
    void session.handlePermissionRequest({ sessionId: 'S1', toolCall: { toolCallId: 'p', kind: 'execute' } });
    expect(session.canIdleReap()).toBe(false);
    session.close();
    expect(session.canIdleReap()).toBe(true);
  });
});

describe('AcpSession hook order contract', () => {
  class RecordingSession extends TestAcpSession {
    events: string[] = [];
    holdOpen = false;
    dropText: string | null = null;
    private note(event: string) { this.events.push(event); }
    protected override createStartState(): void { this.note('createStartState'); }
    protected override onInitialized(init: any): void { this.note(`onInitialized:${init?.agentInfo?.name}`); }
    protected override onSessionEstablished(id: string, phase: string): void { this.note(`onSessionEstablished:${id}:${phase}`); }
    protected override onTurnStarting(_c: SessionCallbacks, id: string): void { this.note(`onTurnStarting:${id}:${this._turnInFlight}:${this.acpPromptInFlight}`); }
    protected override onTurnReset(reason: AcpTurnResetReason): void { this.note(`onTurnReset:${reason}`); }
    protected override beforeInbound(kind: AcpInboundKind, ctx: { text?: string }): 'skip' | 'continue' {
      this.note(`beforeInbound:${kind}`);
      return kind === 'message_chunk' && this.dropText !== null && ctx.text === this.dropText ? 'skip' : 'continue';
    }
    protected override afterMessageChunk(text: string): void { this.note(`afterMessageChunk:${text}`); }
    protected override afterThoughtChunk(): void { this.note('afterThoughtChunk'); }
    protected override thoughtSummary(thought: string): string | undefined { return thought.toUpperCase(); }
    protected override onToolAnnounced(id: string, isNew: boolean): void { this.note(`onToolAnnounced:${id}:${isNew}`); }
    protected override onToolSettled(tool: AcpToolCall, settledNow: boolean): void { this.note(`onToolSettled:${tool.toolCallId}:${settledNow}`); }
    protected override onPendingInteractionChanged(): void { this.note('onPendingInteractionChanged'); }
    protected override beforePromptFlush(): void { this.note('beforePromptFlush'); }
    protected override onPromptResolved(): { holdOpen: boolean } { this.note('onPromptResolved'); return { holdOpen: this.holdOpen }; }
    protected override beforeTurnComplete(): void { this.note('beforeTurnComplete'); }
    protected override abortBackgroundWork(_c: SessionCallbacks, reason: string, settleTools = false): void { this.note(`abortBackgroundWork:${reason}:${settleTools}`); }
    protected override hasBackgroundWork(): boolean { return this.holdOpen; }
    protected override onClosing(): void { this.note('onClosing'); }
    protected override onClientClosedUnexpectedly(error: Error): void { this.note(`onClientClosedUnexpectedly:${error.message.slice(0, 22)}`); }
    finishHeldTurn(): void { this.completeTurn(this.options!.callbacks); }
  }

  const recording = (opts: Parameters<typeof setup>[0] = {}) => {
    const t = setup({ ...opts, create: (launcher, profile) => new RecordingSession('testagent', launcher, 5_000, profile) });
    return { ...t, session: t.session as RecordingSession };
  };

  it('fires the start-up hooks in order', async () => {
    const t = recording();
    await t.session.start(t.options);
    expect(t.session.events).toEqual([
      'onTurnReset:end', 'onClosing', 'onTurnReset:end', 'createStartState', 'onInitialized:fake', 'onSessionEstablished:S1:initial',
    ]);
  });

  it('fires the turn hooks in order for a text + tool turn, with beforeInbound able to skip', async () => {
    const t = recording();
    await t.session.start(t.options);
    t.session.events.length = 0;
    t.session.dropText = 'DROP';
    t.session.send('go');
    const ch = t.channels[0];
    ch.update('S1', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
    ch.update('S1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DROP' } });
    ch.update('S1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    ch.update('S1', { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run', kind: 'execute', status: 'in_progress' });
    ch.update('S1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    t.finish(ch);
    await vi.waitFor(() => expect(t.cb.log).toContain('done'));
    expect(t.session.events).toEqual([
      'onTurnStarting:S1:true:true', 'onTurnReset:start',
      'beforeInbound:thought_chunk', 'afterThoughtChunk',
      'beforeInbound:message_chunk',
      'beforeInbound:message_chunk', 'afterMessageChunk:hi',
      'beforeInbound:tool_call', 'onToolAnnounced:c1:true', 'onToolSettled:c1:false',
      'beforeInbound:tool_call_update', 'onToolAnnounced:c1:false', 'onToolSettled:c1:true',
      'beforePromptFlush', 'onPromptResolved', 'beforeTurnComplete', 'onTurnReset:complete',
    ]);
    // The dropped chunk never reached the callbacks; the thought summary came from the hook.
    expect(t.cb.tokens).toEqual(['hi']);
    expect(t.cb.thoughts).toEqual(['HMM']);
  });

  it('holds the turn open when onPromptResolved asks, until the subclass completes it', async () => {
    const t = recording();
    await t.session.start(t.options);
    t.session.holdOpen = true;
    t.session.send('go');
    t.finish(t.channels[0]);
    await vi.waitFor(() => expect(t.session.events).toContain('onPromptResolved'));
    expect(t.cb.log).not.toContain('done');
    expect(t.session.turnInFlight).toBe(true);
    expect(t.session.canIdleReap()).toBe(false);
    t.session.finishHeldTurn();
    expect(t.cb.log).toContain('done');
    expect(t.session.turnInFlight).toBe(false);
  });

  it('fires the abort, pending-interaction and teardown hooks', async () => {
    const t = recording();
    await t.session.start(t.options);
    t.session.send('go');
    t.session.events.length = 0;
    t.cb.callbacks.onPermissionRequest = () => new Promise<boolean>(() => undefined);
    void t.session.handlePermissionRequest({ sessionId: 'S1', toolCall: { toolCallId: 'p', kind: 'execute' } });
    expect(t.session.events).toEqual(['beforeInbound:permission_request', 'onPendingInteractionChanged']);
    t.session.events.length = 0;

    t.finish(t.channels[0], 'cancelled');
    await vi.waitFor(() => expect(t.cb.log).toContain('interrupted'));
    expect(t.session.events).toEqual(['abortBackgroundWork:Interrupted:false', 'onTurnReset:end']);

    t.session.events.length = 0;
    t.session.send('again');
    t.channels[0].exit(2);
    await vi.waitFor(() => expect(t.cb.errors).toHaveLength(1));
    expect(t.session.events).toEqual([
      'onTurnStarting:S1:true:true', 'onTurnReset:start',
      'onPendingInteractionChanged', 'abortBackgroundWork:TestAgent exited unexpectedly:true', 'onTurnReset:end', expect.stringMatching(/^onClientClosedUnexpectedly:TestAgent exited unex/),
    ]);
  });

  it('close() resets the turn then calls onClosing before answering pending prompts', async () => {
    const t = recording();
    await t.session.start(t.options);
    t.session.events.length = 0;
    t.session.close();
    expect(t.session.events).toEqual(['onTurnReset:end', 'onClosing']);
  });
});
