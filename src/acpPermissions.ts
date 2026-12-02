/**
 * Map the plugin permission mode onto one ACP `session/request_permission` (by ACP tool kind). Pure and
 * harness-neutral; an adapter may refine it (denylists, bridged host tools) before it reaches here.
 */
import type { HarnessPermissionMode } from './HarnessSession';
import { ACP_EDIT_KINDS } from './acpTools';

/** ACP tool kinds that never need approval. */
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think', 'switch_mode']);

export function resolveAcpPermission(mode: HarnessPermissionMode, kind: string | undefined): 'allow' | 'deny' | 'prompt' {
  if (kind !== undefined && READ_ONLY_KINDS.has(kind)) return 'allow';
  const edits = kind !== undefined && ACP_EDIT_KINDS.has(kind);
  switch (mode) {
    case 'bypassPermissions':
    case 'auto':
      return 'allow';
    case 'dontAsk':
      // Never stall an unattended run: anything that would prompt is denied.
      return 'deny';
    case 'plan':
      // Plan mode is read-only: an edit is refused outright, anything else still asks.
      return edits ? 'deny' : 'prompt';
    case 'acceptEdits':
      return edits ? 'allow' : 'prompt';
    case 'default':
    default:
      return 'prompt';
  }
}
