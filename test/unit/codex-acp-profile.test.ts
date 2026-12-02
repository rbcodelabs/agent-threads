import { describe, expect, it } from 'vitest';
import {
  CODEX_ACP_NETWORK_MODE,
  buildCodexElicitationReply,
  codexAcpCollaborationModeFor,
  codexAcpEditedPaths,
  codexAcpModeFor,
  codexAcpModels,
  codexAcpPermissionDetail,
  codexAcpSelectedMode,
  codexAcpToolName,
  codexAcpToolSummary,
  createCodexAcpProfile,
  parseCodexElicitation,
  resolveCodexAcpPermission,
} from '../../src/CodexAcpProfile';
import type { HarnessPermissionMode } from '../../src/HarnessSession';
import { acpContextUsage, acpTurnTokens } from '../../src/acpUsage';
import { loadCodexAcpFixture, recordedResponse } from '../helpers/codexAcpFixture';

const MODES: HarnessPermissionMode[] = ['default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'];

/** The first recorded `tool_call` update of a scenario, optionally filtered. */
function recordedTool(scenario: string, predicate: (update: any) => boolean = () => true): any {
  const entries = loadCodexAcpFixture(scenario);
  const frame = entries.find((e) => e.dir === 'in' && e.frame.params?.update?.sessionUpdate === 'tool_call' && predicate(e.frame.params.update));
  if (!frame) throw new Error(`no matching tool_call in ${scenario}`);
  return frame.frame.params.update;
}

describe('permission mode mapping', () => {
  it('maps every plugin mode to an ACP mode codex-acp actually offers', () => {
    const offered = recordedResponse(loadCodexAcpFixture('handshake'), 'session/new').result.modes.availableModes.map((m: any) => m.id);
    for (const mode of MODES) expect(offered).toContain(codexAcpModeFor(mode));
  });

  it('asks for approval on default and plan (read-only), keeps the workspace sandbox for the rest', () => {
    expect(codexAcpModeFor('default')).toBe('read-only');
    expect(codexAcpModeFor('plan')).toBe('read-only');
    for (const mode of ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'] as const) expect(codexAcpModeFor(mode)).toBe('workspace-write');
  });

  it('never widens to the unsandboxed full-access or auto-review presets', () => {
    for (const mode of MODES) expect(['agent', 'agent-full-access']).not.toContain(codexAcpModeFor(mode));
  });

  it('forces read-only when the thread denylist forbids edits or the shell', () => {
    expect(codexAcpModeFor('bypassPermissions', ['Bash'])).toBe('read-only');
    expect(codexAcpModeFor('acceptEdits', ['Edit'])).toBe('read-only');
    expect(codexAcpModeFor('acceptEdits', ['WebSearch'])).toBe('workspace-write');
  });

  it('puts Plan in the collaboration_mode config option, not in the ACP mode', () => {
    expect(codexAcpCollaborationModeFor('plan')).toBe('plan');
    for (const mode of MODES.filter((m) => m !== 'plan')) expect(codexAcpCollaborationModeFor(mode)).toBe('default');
    const options = recordedResponse(loadCodexAcpFixture('handshake'), 'session/new').result.configOptions;
    expect(options.find((o: any) => o.id === 'collaboration_mode').options.map((o: any) => o.value)).toEqual(['default', 'plan']);
  });
});

describe('network opt-in mode selection', () => {
  const on = { networkAccess: true, networkProfileAvailable: true };
  it('selects the user-defined network profile only for workspace-write with the profile present', () => {
    expect(codexAcpSelectedMode('acceptEdits', undefined, on)).toBe(CODEX_ACP_NETWORK_MODE);
    expect(codexAcpSelectedMode('acceptEdits', undefined, { networkAccess: true, networkProfileAvailable: false })).toBe('workspace-write');
    expect(codexAcpSelectedMode('acceptEdits', undefined, { networkAccess: false, networkProfileAvailable: true })).toBe('workspace-write');
  });
  it('keeps the read-only modes offline whatever the opt-in says', () => {
    expect(codexAcpSelectedMode('default', undefined, on)).toBe('read-only');
    expect(codexAcpSelectedMode('plan', undefined, on)).toBe('read-only');
    expect(codexAcpSelectedMode('bypassPermissions', ['Bash'], on)).toBe('read-only');
  });
  it('follows the live state object (one profile for the session lifetime)', () => {
    const state = { networkAccess: false, networkProfileAvailable: true };
    const profile = createCodexAcpProfile(state);
    expect(profile.sessionModeFor('acceptEdits')).toBe('workspace-write');
    state.networkAccess = true;
    expect(profile.sessionModeFor('acceptEdits')).toBe(CODEX_ACP_NETWORK_MODE);
  });
});

describe('launch args', () => {
  it('has no launch flags: codex-acp 2.x ignores argv config, so nothing can force a relaunch', () => {
    const profile = createCodexAcpProfile();
    for (const mode of MODES) expect(profile.buildLaunchArgs(mode)).toEqual([]);
    expect(profile.buildLaunchArgs('bypassPermissions', ['Bash'])).toEqual([]);
  });

  it('advertises client capabilities that keep codex-acp from asking us to host fs or terminals', () => {
    const caps = createCodexAcpProfile().clientCapabilities as any;
    expect(caps.terminal).toBe(false);
    expect(caps.fs).toEqual({ readTextFile: false, writeTextFile: false });
    expect(caps.elicitation).toEqual({ form: {} });
  });
});

describe('permission requests', () => {
  it('never auto-approves the plan hand-off (kind switch_mode), unlike the shared mapper', () => {
    for (const mode of MODES.filter((m) => m !== 'dontAsk')) expect(resolveCodexAcpPermission(mode, 'switch_mode')).toBe('prompt');
    expect(resolveCodexAcpPermission('dontAsk', 'switch_mode')).toBe('deny');
  });
  it('delegates every other kind to the shared mapper', () => {
    expect(resolveCodexAcpPermission('default', 'execute')).toBe('prompt');
    expect(resolveCodexAcpPermission('acceptEdits', 'edit')).toBe('allow');
    expect(resolveCodexAcpPermission('plan', 'edit')).toBe('deny');
    expect(resolveCodexAcpPermission('bypassPermissions', 'execute')).toBe('allow');
    expect(resolveCodexAcpPermission('default', 'read')).toBe('allow');
  });
});

describe('tool mapping from recorded frames', () => {
  it('names and summarises a shell call (b_shell.jsonl)', () => {
    const tool = recordedTool('b_shell', (u) => u.kind === 'execute');
    expect(codexAcpToolName(tool)).toBe('Bash');
    expect(codexAcpToolSummary(tool)).toContain('echo approved');
    expect(codexAcpPermissionDetail(tool)).toContain('echo approved');
  });

  it('names an MCP call mcp__server__tool and summarises it server/tool (e_mcp.jsonl)', () => {
    const tool = recordedTool('e_mcp', (u) => u.rawInput?.server === 'probe_stdio');
    expect(tool.kind).toBe('execute');
    expect(codexAcpToolName(tool)).toBe('mcp__probe_stdio__probe_echo');
    expect(codexAcpToolSummary(tool)).toBe('probe_stdio/probe_echo');
  });

  it('treats a file edit as an Edit with its path and a diff in the approval detail (b_edit.jsonl)', () => {
    const tool = recordedTool('b_edit', (u) => u.kind === 'edit');
    expect(codexAcpToolName(tool)).toBe('Edit');
    expect(codexAcpEditedPaths(tool)).toEqual(['/tmp/probe-scratch/b_edit/notes.txt']);
    const detail = codexAcpPermissionDetail(tool);
    expect(detail).toContain('- foo line one');
    expect(detail).toContain('+ bar line one');
  });

  it('treats reads as Read and the plan hand-off as ExitPlanMode showing the plan text (c_plan.jsonl)', () => {
    expect(codexAcpToolName({ kind: 'read', title: "Read file 'a'" })).toBe('Read');
    const request = loadCodexAcpFixture('c_plan').find((e) => e.frame.method === 'session/request_permission')!.frame.params;
    expect(request.toolCall.kind).toBe('switch_mode');
    expect(codexAcpToolName(request.toolCall)).toBe('ExitPlanMode');
    expect(codexAcpPermissionDetail(request.toolCall)).toContain('## Add `greet()` in `hello.js`');
  });

  it('falls back to the tool name or a neutral label for unknown shapes', () => {
    expect(codexAcpToolName({ name: 'weird_tool', kind: 'other' })).toBe('weird_tool');
    expect(codexAcpToolName({})).toBe('tool');
  });
});

describe('models and usage mapping from recorded frames', () => {
  it('reads the live model catalog with the effort baked into the id (handshake.jsonl)', () => {
    const models = codexAcpModels(recordedResponse(loadCodexAcpFixture('handshake'), 'session/new').result);
    expect(models.length).toBeGreaterThan(3);
    expect(models[0]).toMatchObject({ value: 'gpt-6-luna[low]', displayName: '6 Luna (low)' });
    expect(codexAcpModels(undefined)).toEqual([]);
  });

  it('maps usage_update to the shared /context snapshot and the prompt result to turn token totals (a_text.jsonl)', () => {
    const entries = loadCodexAcpFixture('a_text');
    const usage = entries.find((e) => e.frame.params?.update?.sessionUpdate === 'usage_update')!.frame.params.update;
    const context = acpContextUsage(usage.used, usage.size, 'gpt-6-luna');
    expect(context).toMatchObject({ maxTokens: 258400, totalTokens: usage.used });
    const turn = recordedResponse(entries, 'session/prompt').result;
    const tokens = acpTurnTokens(turn.usage)!;
    expect(tokens.total).toBe(turn.usage.totalTokens);
    expect(tokens.cachedInput).toBe(turn.usage.cachedReadTokens);
  });
});

describe('structured questions (elicitation/create, h_question.jsonl)', () => {
  const params = () => loadCodexAcpFixture('h_question').find((e) => e.frame.method === 'elicitation/create')!.frame.params;

  it('turns the oneOf property into one question card and folds the _note property away', () => {
    const fields = parseCodexElicitation(params())!;
    expect(fields).toHaveLength(1);
    expect(fields[0].askQuestion).toMatchObject({ id: 'language', question: 'Which language should I use?', multiSelect: false, allowOther: true, source: 'codex' });
    // "None of the above" is the free-form marker, not a real option.
    expect(fields[0].askQuestion.options.map((o) => o.label)).toEqual(['TypeScript', 'Python']);
    expect(fields[0].noteKey).toBe('language_note');
  });

  it('replies with the option const for a listed answer', () => {
    const fields = parseCodexElicitation(params())!;
    expect(buildCodexElicitationReply(fields, { language: 'Python' })).toEqual({ action: 'accept', content: { language: 'Python' } });
  });

  it('routes a free-form answer through "None of the above" plus the note field', () => {
    const fields = parseCodexElicitation(params())!;
    expect(buildCodexElicitationReply(fields, { language: 'Rust please' })).toEqual({
      action: 'accept',
      content: { language: 'None of the above', language_note: 'Rust please' },
    });
  });

  it('cancels on an empty answers map and declines url-mode or non-question forms', () => {
    const fields = parseCodexElicitation(params())!;
    expect(buildCodexElicitationReply(fields, {})).toEqual({ action: 'cancel' });
    expect(parseCodexElicitation({ mode: 'url', requestedSchema: {} })).toBeNull();
    expect(parseCodexElicitation({ mode: 'form', requestedSchema: { properties: { flag: { type: 'boolean' } } } })).toBeNull();
    expect(parseCodexElicitation(undefined)).toBeNull();
  });
});
