import type { AcpChannel, AcpLaunchOptions, AcpLauncher } from '../../src/AcpClient';

/** Return from an `autoRespond` handler to leave a request unanswered; reply later with `respond(id, result)`. */
export const HOLD = Symbol('hold');

type Responder = (params: any, message: any) => unknown | typeof HOLD;

/**
 * In-process `AcpChannel`: the agent side of an ACP connection driven from a test. Everything the client writes is
 * parsed into `written`; the test pushes agent messages with `agentSend`, answers requests by hand with `respond`, or
 * lets `autoRespond` answer them (a handler that throws `{ error }` replies with a JSON-RPC error).
 */
export class FakeAcpChannel implements AcpChannel {
  written: any[] = [];
  killed = false;
  autoRespond: Record<string, Responder> = {};
  private dataHandler: ((chunk: string) => void) | null = null;
  private exitHandler: ((info: { code: number | null; signal: string | null; error?: Error }) => void) | null = null;
  private exited = false;

  constructor(readonly options: AcpLaunchOptions, defaults: Record<string, Responder> = {}) {
    this.autoRespond = { ...defaults };
  }

  write(line: string): void {
    const message = JSON.parse(line);
    this.written.push(message);
    if (message.id === undefined || typeof message.method !== 'string') return;
    const handler = this.autoRespond[message.method];
    if (!handler) return;
    // Answer on a microtask so a handler can emit agent frames (e.g. replayed history) before the response, as agents do.
    queueMicrotask(() => {
      try {
        const result = handler(message.params, message);
        if (result !== HOLD) this.agentSend({ jsonrpc: '2.0', id: message.id, result: result ?? null });
      } catch (error) {
        const failure = (error as { error?: { code?: number; message?: string } }).error ?? { code: -32000, message: String(error) };
        this.agentSend({ jsonrpc: '2.0', id: message.id, error: failure });
      }
    });
  }

  onData(handler: (chunk: string) => void): void { this.dataHandler = handler; }
  onStderr(): void { /* diagnostics only */ }
  onExit(handler: (info: { code: number | null; signal: string | null; error?: Error }) => void): void { this.exitHandler = handler; }
  kill(): void { this.killed = true; }

  /** Deliver one agent-originated message (response, request or notification) to the client. */
  agentSend(message: Record<string, unknown>): void {
    this.dataHandler?.(`${JSON.stringify(message)}\n`);
  }

  notify(method: string, params: unknown): void { this.agentSend({ jsonrpc: '2.0', method, params }); }
  update(sessionId: string, update: Record<string, unknown>): void { this.notify('session/update', { sessionId, update }); }
  respond(id: number | string, result: unknown): void { this.agentSend({ jsonrpc: '2.0', id, result }); }

  /** Agent-initiated request; the client's answer lands in `written` as `{ id, result }`. */
  request(id: string, method: string, params: unknown): void { this.agentSend({ jsonrpc: '2.0', id, method, params }); }

  exit(code: number | null = 1, error?: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.exitHandler?.({ code, signal: null, ...(error ? { error } : {}) });
  }

  requests(method: string): any[] { return this.written.filter((m) => m.method === method && m.id !== undefined); }
  notifications(method: string): any[] { return this.written.filter((m) => m.method === method && m.id === undefined); }
  /** Client replies to agent-initiated requests, keyed by request id. */
  replyTo(id: string): any { return this.written.find((m) => m.method === undefined && m.id === id); }
}

/** A launcher that hands out one `FakeAcpChannel` per spawn and remembers them all. */
export function fakeAcpLauncher(defaults: Record<string, Responder> | ((index: number) => Record<string, Responder>) = {}): { launcher: AcpLauncher; channels: FakeAcpChannel[] } {
  const channels: FakeAcpChannel[] = [];
  const launcher: AcpLauncher = (options) => {
    const channel = new FakeAcpChannel(options, typeof defaults === 'function' ? defaults(channels.length) : defaults);
    channels.push(channel);
    return channel;
  };
  return { launcher, channels };
}
