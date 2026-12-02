/**
 * Fixture replay: the real `codex-acp` 2.13.0 frames recorded by scripts/spikes/codex-transport-probe.mts
 * (test/fixtures/codex-acp) are played into `CodexAcpSession` through the in-process FakeAcpChannel. This proves the
 * thin profile drives the generic `AcpSession` correctly on real wire shapes, without spawning anything.
 */
import { describe, expect, it, vi } from 'vitest';
import { CodexAcpSession } from '../../src/CodexAcpSession';
import { CODEX_ACP_NETWORK_MODE } from '../../src/CodexAcpProfile';
import type { HarnessSessionOptions } from '../../src/HarnessSession';
import type { SessionCallbacks } from '../../src/ClaudeSession';
import { FakeAcpChannel, HOLD, fakeAcpLauncher } from '../helpers/fake-acp-channel';
import { agentFramesAfter, loadCodexAcpFixture, recordedResponse, type FixtureEntry } from '../helpers/codexAcpFixture';

function makeCallbacks(over: Record<string, unknown> = {}) {
  const log = {
    messages: [] as Array<{ text: string; tools: string[] }>,
    toolUses: [] as Array<{ id: string; name: string; summary: string }>,
    toolResults: [] as Array<[string, string]>,
    filesEdited: [] as string[][],
    permissions: [] as Array<{ tool: string; detail: string }>,
    questions: [] as any[],
    done: 0,
    interrupted: 0,
    errors: [] as Error[],
  };
  const callbacks = {
    onToken: () => undefined,
    onThinking: () => undefined,
    onToolUse: (record: any) => log.toolUses.push({ id: record.toolUseId, name: record.name, summary: record.summary }),
    onMessage: (text: string, tools: Array<{ toolUseId: string }>) => log.messages.push({ text, tools: tools.map((t) => t.toolUseId) }),
    onRecap: () => undefined,
    onDone: () => { log.done++; },
    onInterrupted: () => { log.interrupted++; },
    onError: (error: Error) => log.errors.push(error),
    onPermissionRequest: async (tool: string, detail: string) => { log.permissions.push({ tool, detail }); return true; },
    onAskUserQuestion: async (questions: any[]) => { log.questions.push(questions); return { [questions[0].id]: 'Python' }; },
    onAskUserQuestionCanceled: vi.fn(),
    onOpenNewTab: async () => ({ threadId: 'x', title: 'x' }),
    onToolResult: (id: string, status: string) => log.toolResults.push([id, status]),
    onFilesEdited: (paths: string[]) => log.filesEdited.push(paths),
    onUsage: vi.fn(),
    onCapabilitiesDiscovered: vi.fn(),
    onCommandsChanged: vi.fn(),
    onEnterPlanMode: vi.fn(),
    onNotification: vi.fn(),
    onRawEvent: vi.fn(),
    ...over,
  } as unknown as SessionCallbacks;
  return { callbacks, log };
}

interface Rig {
  entries: FixtureEntry[];
  session: CodexAcpSession;
  channel: () => FakeAcpChannel;
  channels: FakeAcpChannel[];
  log: ReturnType<typeof makeCallbacks>['log'];
  options: HarnessSessionOptions;
  /** Feed the recorded agent frames of the nth prompt into the client and answer the prompt like the real agent did. */
  replayTurn: (nth?: number) => Promise<void>;
}

function rig(scenario: string, config: {
  options?: Partial<HarnessSessionOptions>;
  callbacks?: Record<string, unknown>;
  mutateNew?: (result: any) => any;
  responders?: Record<string, (params: any, message: any) => unknown>;
} = {}): Rig {
  const entries = loadCodexAcpFixture(scenario);
  const sessionNew = () => {
    const result = recordedResponse(entries, 'session/new').result;
    return config.mutateNew ? config.mutateNew(structuredClone(result)) : result;
  };
  const { launcher, channels } = fakeAcpLauncher({
    initialize: () => recordedResponse(entries, 'initialize').result,
    'session/new': sessionNew,
    'session/set_model': () => ({}),
    'session/set_mode': () => ({}),
    'session/set_config_option': () => ({ configOptions: [] }),
    'session/prompt': () => HOLD,
    ...config.responders,
  });
  const { callbacks, log } = makeCallbacks(config.callbacks);
  const session = new CodexAcpSession('codex-acp', launcher, 5_000);
  const options: HarnessSessionOptions = { cwd: '/tmp/work', permissionMode: 'default', extraEnvRaw: '', callbacks, ...config.options };
  const channel = () => channels[channels.length - 1];
  const replayTurn = async (nth = 0) => {
    const { requestId, frames } = agentFramesAfter(entries, 'session/prompt', nth);
    const ours = channel().requests('session/prompt')[nth];
    for (const frame of frames) {
      if (frame.method === 'session/update') channel().agentSend(frame);
      else if (frame.method && frame.id !== undefined) {
        channel().agentSend(frame);
        await vi.waitFor(() => expect(channel().replyTo(frame.id)).toBeDefined());
      } else if (frame.id === requestId) {
        if (frame.error) channel().agentSend({ jsonrpc: '2.0', id: ours.id, error: frame.error });
        else channel().respond(ours.id, frame.result);
      }
    }
    await vi.waitFor(() => expect(session.turnInFlight).toBe(false));
  };
  return { entries, session, channel, channels, log, options, replayTurn };
}

const modeRequests = (channel: FakeAcpChannel) => channel.requests('session/set_mode').map((m) => m.params.modeId);
const configRequests = (channel: FakeAcpChannel) => channel.requests('session/set_config_option').map((m) => `${m.params.configId}=${m.params.value}`);

describe('CodexAcpSession over recorded codex-acp frames', () => {
  it('handshakes with the profile capabilities and no launch flags, then reports models and commands (a_text)', async () => {
    const r = rig('a_text');
    await r.session.start(r.options);
    const channel = r.channel();
    expect(channel.options.args).toEqual([]);
    expect(channel.options.binaryPath).toBe('codex-acp');
    const init = channel.requests('initialize')[0].params;
    expect(init.clientCapabilities).toMatchObject({ terminal: false, elicitation: { form: {} } });
    expect(r.options.callbacks.onCapabilitiesDiscovered).toHaveBeenCalled();
    r.session.close();
  });

  it('runs a plain text turn to completion with usage (a_text)', async () => {
    const r = rig('a_text');
    await r.session.start(r.options);
    r.session.send('Reply with the single word PONG.');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.messages.map((m) => m.text).join('')).toBe('PONG');
    expect(r.log.done).toBe(1);
    expect(r.log.errors).toEqual([]);
    expect((await r.session.getContextUsage())?.maxTokens).toBe(258400);
    r.session.close();
  });

  it('applies the thread permission mode as an ACP mode (default asks: read-only)', async () => {
    const r = rig('a_text', { options: { permissionMode: 'default' } });
    await r.session.start(r.options);
    // The recorded session/new starts in "agent" (Auto review); a default thread must not stay there.
    expect(modeRequests(r.channel())).toEqual(['read-only']);
    r.session.close();
  });

  it('shows an approval card for a shell command in default mode and answers allow_once (b_shell)', async () => {
    const r = rig('b_shell', { options: { permissionMode: 'default' } });
    await r.session.start(r.options);
    r.session.send('run it');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.permissions).toHaveLength(1);
    expect(r.log.permissions[0].tool).toBe('Codex (ACP): Bash');
    expect(r.log.permissions[0].detail).toContain('echo approved');
    expect(r.channel().replyTo(0)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    expect(r.log.toolUses[0]).toMatchObject({ name: 'Bash' });
    expect(r.log.toolResults).toContainEqual([r.log.toolUses[0].id, 'success']);
    r.session.close();
  });

  it('auto-approves the same command in bypassPermissions without a card but keeps the workspace sandbox (b_shell)', async () => {
    const r = rig('b_shell', { options: { permissionMode: 'bypassPermissions' } });
    await r.session.start(r.options);
    expect(modeRequests(r.channel())).toEqual(['workspace-write']);
    r.session.send('run it');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.permissions).toEqual([]);
    expect(r.channel().replyTo(0)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    r.session.close();
  });

  it('refuses a shell approval outright when the thread denylist forbids Bash (b_shell)', async () => {
    const r = rig('b_shell', { options: { permissionMode: 'bypassPermissions', disallowedTools: ['Bash'] } });
    await r.session.start(r.options);
    r.session.send('run it');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.permissions).toEqual([]);
    expect(r.channel().replyTo(0)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } });
    r.session.close();
  });

  it('reports the edited file once an approved edit completes (b_edit)', async () => {
    const r = rig('b_edit', { options: { permissionMode: 'acceptEdits' } });
    await r.session.start(r.options);
    r.session.send('edit');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.permissions).toEqual([]);
    expect(r.log.filesEdited).toContainEqual(['/tmp/probe-scratch/b_edit/notes.txt']);
    expect(r.log.toolUses.map((t) => t.name)).toContain('Edit');
    r.session.close();
  });

  it('puts a Plan thread in read-only plus collaboration_mode=plan, and never auto-approves the plan hand-off (c_plan)', async () => {
    const r = rig('c_plan', { options: { permissionMode: 'plan' } });
    await r.session.start(r.options);
    expect(modeRequests(r.channel())).toEqual(['read-only']);
    expect(configRequests(r.channel())).toEqual(['collaboration_mode=plan']);
    r.session.send('plan it');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    // The plan reached the user as an approval card showing the plan text, not as a silent allow.
    expect(r.log.permissions).toHaveLength(1);
    expect(r.log.permissions[0].tool).toBe('Codex (ACP): ExitPlanMode');
    expect(r.log.permissions[0].detail).toContain('## Add `greet()` in `hello.js`');
    r.session.close();
  });

  it('still surfaces the plan hand-off in bypassPermissions instead of implementing silently (c_plan)', async () => {
    const r = rig('c_plan', { options: { permissionMode: 'bypassPermissions' } });
    await r.session.start(r.options);
    // Not a plan thread: collaboration mode already "default", so nothing to switch.
    expect(configRequests(r.channel())).toEqual([]);
    r.session.send('plan it');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.permissions.map((p) => p.tool)).toEqual(['Codex (ACP): ExitPlanMode']);
    r.session.close();
  });

  it('flips collaboration mode live when the thread enters and leaves plan', async () => {
    const r = rig('a_text', { options: { permissionMode: 'default' } });
    await r.session.start(r.options);
    await r.session.setPermissionMode('plan');
    await r.session.setPermissionMode('default');
    expect(configRequests(r.channel())).toEqual(['collaboration_mode=plan', 'collaboration_mode=default']);
    r.session.close();
  });

  it('names MCP tools mcp__server__tool and settles them (e_mcp)', async () => {
    const r = rig('e_mcp', { options: { permissionMode: 'bypassPermissions' } });
    await r.session.start(r.options);
    r.session.send('call tools');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.toolUses.map((t) => t.name)).toEqual(['mcp__probe_stdio__probe_echo', 'mcp__probe_http__probe_echo']);
    expect(r.log.toolResults.map(([, status]) => status)).toEqual(['success', 'success']);
    r.session.close();
  });

  it('passes external MCP servers to session/new in the ACP name/value shape', async () => {
    const r = rig('e_mcp', {
      options: { codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', mcpServers: { probe_stdio: { command: 'node', args: ['s.mjs'], env: { A: '1' } } } } },
    });
    await r.session.start(r.options);
    const params = r.channel().requests('session/new')[0].params;
    expect(params.mcpServers).toContainEqual({ name: 'probe_stdio', command: 'node', args: ['s.mjs'], env: [{ name: 'A', value: '1' }] });
    r.session.close();
  });

  it('turns an elicitation into a question card and answers with the option const (h_question)', async () => {
    const r = rig('h_question', { options: { permissionMode: 'plan' } });
    await r.session.start(r.options);
    r.session.send('ask me');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.questions).toHaveLength(1);
    expect(r.log.questions[0][0]).toMatchObject({ id: 'language', allowOther: true, source: 'codex' });
    expect(r.channel().replyTo(0)?.result).toEqual({ action: 'accept', content: { language: 'Python' } });
    r.session.close();
  });

  it('interrupts with session/cancel and ends the turn on stopReason cancelled (f_cancel)', async () => {
    const r = rig('f_cancel', { options: { permissionMode: 'bypassPermissions' } });
    await r.session.start(r.options);
    r.session.send('sleep');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    const { frames } = agentFramesAfter(r.entries, 'session/prompt');
    r.channel().agentSend(frames.find((f) => f.params?.update?.sessionUpdate === 'tool_call'));
    await r.session.interrupt();
    expect(r.channel().notifications('session/cancel')).toHaveLength(1);
    await r.replayTurn();
    expect(r.log.interrupted).toBe(1);
    expect(r.session.turnInFlight).toBe(false);
    // codex-acp never settles the cancelled tool call; the base must, or the card would spin forever.
    expect(r.log.toolResults).toHaveLength(1);
    r.session.close();
  });

  it('swallows session/load history replay and does not create a second session (g_resume_2_load)', async () => {
    const entries = loadCodexAcpFixture('g_resume_2_load');
    const savedId = entries.find((e) => e.frame.method === 'session/load')!.frame.params.sessionId as string;
    const replay = agentFramesAfter(entries, 'session/load').frames.filter((f) => f.method === 'session/update');
    const r: Rig = rig('g_resume_2_load', {
      options: { resume: savedId },
      responders: {
        'session/load': () => {
          for (const frame of replay) r.channel().agentSend(frame);
          return { ...recordedResponse(entries, 'session/load').result, sessionId: savedId };
        },
      },
    });
    await r.session.start(r.options);
    expect(r.channel().requests('session/load')).toHaveLength(1);
    expect(r.channel().requests('session/new')).toHaveLength(0);
    expect(r.log.messages).toEqual([]);
    expect(r.log.toolUses).toEqual([]);
    r.session.close();
  });

  it('falls back to a fresh session and replays the transcript when the saved session is gone (g_resume_4_unknown)', async () => {
    const r = rig('g_resume_4_unknown', {
      options: { resume: '00000000-0000-7000-8000-000000000000', resumeFallbackHistory: '<history>earlier turns</history>\n' },
      responders: {
        'session/load': () => { throw { error: recordedResponse(loadCodexAcpFixture('g_resume_4_unknown'), 'session/load').error }; },
        'session/new': () => ({ sessionId: 'S-NEW', modes: { currentModeId: 'read-only' }, models: { currentModelId: 'm', availableModels: [] } }),
      },
    });
    await r.session.start(r.options);
    expect(r.channel().requests('session/new')).toHaveLength(1);
    r.session.send('continue');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    const text = r.channel().requests('session/prompt')[0].params.prompt[0].text as string;
    expect(text.startsWith('<history>earlier turns</history>')).toBe(true);
    r.session.close();
  });

  it('ignores subagent child-session updates and still completes the parent turn (i_subagent)', async () => {
    const r = rig('i_subagent', { options: { permissionMode: 'bypassPermissions' } });
    await r.session.start(r.options);
    r.session.send('spawn');
    await vi.waitFor(() => expect(r.channel().requests('session/prompt')).toHaveLength(1));
    await r.replayTurn();
    expect(r.log.errors).toEqual([]);
    expect(r.log.done).toBe(1);
    // GAP (see matrix area 5): no subagent card is produced; only the parent's own messages and tools show.
    expect(r.log.messages.map((m) => m.text).join('')).toContain('alpha file');
    r.session.close();
  });
});

describe('network opt-in through the user-defined permission profile', () => {
  const withProfile = (result: any) => {
    result.modes.availableModes.push({ id: CODEX_ACP_NETWORK_MODE, name: 'agent-threads-network', description: 'Use the agent-threads-network Codex permission profile.' });
    return result;
  };

  it('selects the profile at start and flips back live when the opt-in is withdrawn', async () => {
    const r = rig('a_text', {
      mutateNew: withProfile,
      options: { permissionMode: 'acceptEdits', codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', networkAccessEnabled: true } },
    });
    await r.session.start(r.options);
    expect(modeRequests(r.channel())).toEqual([CODEX_ACP_NETWORK_MODE]);
    await r.session.setNetworkAccessEnabled(false);
    await r.session.setNetworkAccessEnabled(true);
    expect(modeRequests(r.channel())).toEqual([CODEX_ACP_NETWORK_MODE, 'workspace-write', CODEX_ACP_NETWORK_MODE]);
    expect(r.channel().killed).toBe(false);
    r.session.close();
  });

  it('stays on workspace-write and warns when the user has not defined the profile', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = rig('a_text', { options: { permissionMode: 'acceptEdits', codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } } });
    await r.session.start(r.options);
    await r.session.setNetworkAccessEnabled(true);
    expect(modeRequests(r.channel())).toEqual(['workspace-write']);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('no network switch'))).toBe(true);
    warn.mockRestore();
    r.session.close();
  });

  it('keeps read-only threads offline even when the profile exists', async () => {
    const r = rig('a_text', {
      mutateNew: withProfile,
      options: { permissionMode: 'default', codex: { approvalPolicy: 'untrusted', sandbox: 'workspace-write', networkAccessEnabled: true } },
    });
    await r.session.start(r.options);
    expect(modeRequests(r.channel())).toEqual(['read-only']);
    r.session.close();
  });
});

describe('recorded gaps (pinned so a codex-acp upgrade that closes one is noticed)', () => {
  const allFrames = () => ['a_text', 'j_long', 'j_compact', 'i_subagent', 'b_shell'].flatMap((name) => loadCodexAcpFixture(name).map((e) => JSON.stringify(e.frame)));

  it('carries no structured rate-limit or credit data on any recorded frame (area 4)', () => {
    const joined = allFrames().join('\n');
    expect(joined).not.toMatch(/rateLimit|usedPercent|resetsAt|windowDurationMins/);
  });

  it('reports a manual compaction only as a generic think tool call, not a compaction event (area 4)', () => {
    const tool = loadCodexAcpFixture('j_compact').find((e) => e.frame.params?.update?.title === 'Compact conversation')!.frame.params.update;
    expect(tool).toMatchObject({ sessionUpdate: 'tool_call', kind: 'think', title: 'Compact conversation' });
  });

  it('delivers subagents as subagent_update plus child-session ids the base does not model (area 5)', () => {
    const kinds = new Set(loadCodexAcpFixture('i_subagent').map((e) => e.frame.params?.update?.sessionUpdate));
    expect(kinds.has('subagent_update')).toBe(true);
    expect(kinds.has('session_message')).toBe(true);
    const child = loadCodexAcpFixture('i_subagent').find((e) => String(e.frame.params?.sessionId ?? '').includes(':subagent:'));
    expect(child).toBeDefined();
  });
});
