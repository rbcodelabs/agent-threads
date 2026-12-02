import { describe, expect, it, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { CodexLineOverflowError, CodexSession, isExcludeTurnsRejection } from '../../src/CodexSession';

vi.mock('child_process', () => ({ spawn: vi.fn() }));

type Handler = (params: any, id: number) => { result?: unknown; error?: { message: string }; raw?: Buffer };

/** Fake `codex app-server`: answers JSON-RPC requests written to stdin. */
function fakeServer(handlers: Record<string, Handler>) {
  const calls: Array<{ method: string; params: any }> = [];
  const stdout = new EventEmitter();
  const child: any = Object.assign(new EventEmitter(), {
    stdout, stderr: new EventEmitter(), kill: vi.fn(), pid: undefined,
    stdin: {
      writable: true,
      write: vi.fn((data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (typeof msg.id !== 'number' || !msg.method) continue;
          calls.push({ method: msg.method, params: msg.params });
          const reply = (handlers[msg.method] ?? (() => ({ result: {} })))(msg.params, msg.id);
          setImmediate(() => {
            if (reply.raw) stdout.emit('data', reply.raw);
            else stdout.emit('data', Buffer.from(JSON.stringify({ id: msg.id, ...(reply.error ? { error: reply.error } : { result: reply.result }) }) + '\n'));
          });
        }
      }),
    },
  });
  vi.mocked(spawn).mockReturnValueOnce(child);
  return { calls, child };
}

const options = (resume?: string) => ({
  cwd: '/tmp', model: 'gpt', resume, extraEnvRaw: '', permissionMode: 'default',
  callbacks: { onError: vi.fn(), onRawEvent: vi.fn() },
}) as any;

const resumeOk: Handler = () => ({ result: { thread: { id: 'resumed' }, model: 'gpt' } });
const startOk: Handler = () => ({ result: { thread: { id: 'fresh' }, model: 'gpt' } });
const methods = (calls: Array<{ method: string }>) => calls.map((c) => c.method).filter((m) => m.startsWith('thread/') && m !== 'thread/settings/update');

describe('thread/resume excludeTurns', () => {
  beforeEach(() => vi.mocked(spawn).mockReset());

  it('requests resume without turn history', async () => {
    const { calls } = fakeServer({ 'thread/resume': resumeOk });
    const session = new CodexSession('codex', 1);
    await session.start(options('saved'));
    const resume = calls.filter((c) => c.method === 'thread/resume');
    expect(resume).toHaveLength(1);
    expect(resume[0].params.excludeTurns).toBe(true);
    expect((session as any).codexThreadId).toBe('resumed');
    session.close();
  });

  it('retries once without excludeTurns when rejected and remembers it', async () => {
    const reject: Handler = (params) => params.excludeTurns
      ? { error: { message: 'Invalid params: unknown field `excludeTurns`' } }
      : resumeOk(params, 0);
    const first = fakeServer({ 'thread/resume': reject });
    const session = new CodexSession('codex', 1);
    await session.start(options('saved'));
    expect(first.calls.filter((c) => c.method === 'thread/resume').map((c) => c.params.excludeTurns)).toEqual([true, undefined]);
    expect(methods(first.calls)).not.toContain('thread/start');
    const second = fakeServer({ 'thread/resume': reject });
    await session.start(options('saved'));
    expect(second.calls.filter((c) => c.method === 'thread/resume').map((c) => c.params.excludeTurns)).toEqual([undefined]);
    session.close();
  });

  it('falls back to thread/start on an unrelated resume error', async () => {
    const { calls } = fakeServer({ 'thread/resume': () => ({ error: { message: 'thread not found' } }), 'thread/start': startOk });
    const session = new CodexSession('codex', 1);
    const opts = options('saved');
    await session.start(opts);
    expect(methods(calls)).toEqual(['thread/resume', 'thread/start']);
    expect((session as any).resumeFallbackPending).toBe(true);
    session.close();
  });

  it('matches only param-rejection style errors', () => {
    expect(isExcludeTurnsRejection(new Error('unknown field `excludeTurns`'))).toBe(true);
    expect(isExcludeTurnsRejection(new Error('Invalid params'))).toBe(true);
    expect(isExcludeTurnsRejection(new Error('thread not found'))).toBe(false);
    expect(isExcludeTurnsRejection(new CodexLineOverflowError('excludeTurns invalid params'))).toBe(false);
  });
});

describe('oversized app-server lines', () => {
  beforeEach(() => vi.mocked(spawn).mockReset());

  it('rejects the resume request with a clear error and does not fall back to thread/start', async () => {
    const { calls } = fakeServer({
      'thread/resume': () => ({ raw: Buffer.from(`{"id":99,"result":{"thread":{"id":"x","turns":[${'"y",'.repeat(4000)}]}}}\n`) }),
      'thread/start': startOk,
    });
    const session = new CodexSession('codex', 1, 1024);
    const failure = await session.start(options('saved')).then(() => null, (e: Error) => e);
    expect(failure).toBeInstanceOf(CodexLineOverflowError);
    expect(failure!.message).toMatch(/larger than \d+ MiB/);
    expect(failure!.message).toContain('session was stopped');
    expect(methods(calls)).toEqual(['thread/resume']);
    expect((session as any).closed).toBe(true);
    expect((session as any).pending.size).toBe(0);
  });

  it('keeps working on a fresh start after an overflow and reports a turn error', () => {
    const session = new CodexSession('codex', 1, 64);
    const internal = session as any;
    const onError = vi.fn();
    internal.options = { callbacks: { onError } };
    internal._turnInFlight = true;
    internal.closed = false;
    internal.consume(Buffer.from('{"method":"item/x","params":{"pad":"' + 'x'.repeat(200)));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(CodexLineOverflowError);
    expect(internal.closed).toBe(true);
    expect(internal._turnInFlight).toBe(false);
  });
});
