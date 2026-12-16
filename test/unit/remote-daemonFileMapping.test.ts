import { describe, it, expect } from 'vitest';
import { mapDaemonFileToHost } from '../../src/remote/vaultMapping';

const mapping = { localRoot: '/Users/me/vault', remoteRoot: '/vault' };
const mounts = [{ host: '/Users/me/projects/app', name: 'app' }];

describe('mapDaemonFileToHost', () => {
  it('maps a file under the vault mapping to the host vault path', () => {
    expect(mapDaemonFileToHost(mapping, undefined, mounts, '/vault/notes/x.md')).toBe('/Users/me/vault/notes/x.md');
  });

  it('maps a file under a shared /work folder to its host folder', () => {
    expect(mapDaemonFileToHost(mapping, undefined, mounts, '/work/app/src/a.ts')).toBe('/Users/me/projects/app/src/a.ts');
  });

  it('returns undefined for a path the host cannot see (no vault-root fallback)', () => {
    expect(mapDaemonFileToHost(mapping, '/Users/me/vault', mounts, '/tmp/scratch.md')).toBeUndefined();
    expect(mapDaemonFileToHost(undefined, '/Users/me/vault', [], '/vault/x.md')).toBeUndefined();
  });

  it('does not match a sibling folder that merely shares a prefix', () => {
    expect(mapDaemonFileToHost(mapping, undefined, mounts, '/work/app2/a.ts')).toBeUndefined();
    expect(mapDaemonFileToHost(mapping, undefined, mounts, '/vault2/x.md')).toBeUndefined();
  });
});
