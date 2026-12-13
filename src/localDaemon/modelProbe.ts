/**
 * Local daemon: model discovery inside the daemon container.
 *
 * With containers only there is no host `claude` or `agy`, so Settings → "Refresh models" asks the copies baked into
 * the image instead. The CLI runs through `container exec -i` as the daemon user; nothing is installed on the host and
 * no host environment is forwarded into the container.
 */

import type { AcpChannel, AcpLauncher } from '../AcpClient';
import { VM_BINARY } from '../containerCli';
import { createClaudeProcessGroupSpawner, processGroupSpawnOptions, terminateProcessTree } from '../processTree';
import type { HarnessModelProbeDeps } from '../harnessModelProbe';
import { ANTIGRAVITY_BINARY_IN_IMAGE, CLAUDE_BINARY_IN_IMAGE, DAEMON_UID } from './spec';

/** Harnesses whose catalog can be read from the daemon container. */
export const CONTAINER_PROBE_HARNESSES = ['claude', 'antigravity'] as const;

export function containerExecArgs(containerName: string, binary: string, args: string[]): string[] {
  return ['exec', '-i', '--user', String(DAEMON_UID), containerName, binary, ...args];
}

/** Probe deps that run the Claude and Antigravity CLIs inside `containerName`. `hostEnv` is for the `container` binary only. */
export function containerProbeDeps(
  containerName: string,
  hostEnv: Record<string, string | undefined>,
  containerBinary: string = VM_BINARY,
): HarnessModelProbeDeps {
  const claudeSpawner = createClaudeProcessGroupSpawner(undefined, undefined, (o) => ({
    command: containerBinary,
    args: containerExecArgs(containerName, CLAUDE_BINARY_IN_IMAGE, o.args),
    env: hostEnv,
  }));

  const antigravityLauncher: AcpLauncher = (options): AcpChannel => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { spawn } = require('child_process') as typeof import('child_process');
    const child = spawn(containerBinary, containerExecArgs(containerName, ANTIGRAVITY_BINARY_IN_IMAGE, options.args), {
      env: hostEnv as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...processGroupSpawnOptions(),
    });
    let exitHandler: ((info: { code: number | null; signal: string | null; error?: Error }) => void) | undefined;
    let exited = false;
    const finish = (info: { code: number | null; signal: string | null; error?: Error }) => {
      if (exited) return;
      exited = true;
      exitHandler?.(info);
    };
    child.on('error', (error) => finish({ code: null, signal: null, error }));
    child.on('exit', (code, signal) => finish({ code, signal }));
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    return {
      write: (line) => { if (!exited && child.stdin.writable) child.stdin.write(`${line}\n`); },
      onData: (handler) => { child.stdout.on('data', handler); },
      onStderr: (handler) => { child.stderr.on('data', handler); },
      onExit: (handler) => { exitHandler = handler; if (exited) handler({ code: null, signal: null }); },
      kill: () => { if (!exited) void terminateProcessTree(child, { graceMs: 3000 }); },
    };
  };

  return { claudeSpawner, antigravityLauncher };
}
