import { agentHarnessLabel, type AgentHarness } from './types';
import type { ScheduledItem, Thread } from './types';

export interface ScheduledWorkGroups {
  recurring: ScheduledItem[];
  threadSpecific: ScheduledItem[];
}

export interface ScheduledExecutionDisplay {
  summary: string;
  detail: string;
  missingTarget: boolean;
}

export interface NextOccurrenceDisplay {
  label: 'Next run' | 'Next check';
  relative: string;
  exact: string;
  overdue: boolean;
}

/** Builds the dashboard's user-visible groups without exposing system heartbeats. */
export function classifyScheduledItems(items: ScheduledItem[]): ScheduledWorkGroups {
  const visible = items.filter((item) => !item.isOrchestratorHeartbeat);
  const sorted = (group: ScheduledItem[]) => group.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (!a.enabled) return 0;
    return (a.nextRun ?? Number.POSITIVE_INFINITY) - (b.nextRun ?? Number.POSITIVE_INFINITY);
  });

  return {
    recurring: sorted(visible.filter((item) => !item.targetThreadId && item.origin !== 'wakeup')),
    threadSpecific: sorted(visible.filter((item) => !!item.targetThreadId || item.origin === 'wakeup')),
  };
}

function harnessLabel(harness: AgentHarness): string {
  return agentHarnessLabel(harness);
}

function modelLabel(model: string | undefined): string {
  return model || 'CLI default model';
}

export function describeScheduledExecution(
  item: ScheduledItem,
  globalHarness: AgentHarness,
  globalModel: string | ((harness: AgentHarness) => string | undefined),
  targetThread?: Pick<Thread, 'agentHarness' | 'model'>,
  /** Display name of the item's `runOn` override (e.g. "Homelab"); omit when the item follows the Run-on priority list. */
  runOnLabel?: string,
): ScheduledExecutionDisplay {
  const resolveModel = typeof globalModel === 'function'
    ? (harness: AgentHarness) => globalModel(harness) || ''
    : (harness: AgentHarness) => (harness === globalHarness || !targetThread ? globalModel : globalModel);
  const globalDefaultModel = resolveModel(globalHarness);
  const globalHarnessName = harnessLabel(globalHarness);
  const globalModelName = modelLabel(globalDefaultModel);
  const globalModelPhrase = globalDefaultModel ? `${globalModelName} model` : 'the CLI default model';

  if (!item.targetThreadId) {
    // Per-item overrides win over the global defaults.
    const harness = item.agentHarness ?? globalHarness;
    const harnessName = harnessLabel(harness);
    const defaultModel = harness === globalHarness ? globalDefaultModel : resolveModel(harness);
    const modelName = modelLabel(item.model ?? defaultModel);
    const modelPhrase = item.model
      ? `its ${modelName} model override`
      : defaultModel ? `${modelName} model` : 'the CLI default model';
    const harnessPhrase = item.agentHarness ? `its ${harnessName} harness override` : `the current global ${harnessName} harness`;
    return {
      summary: `New thread · ${harnessName} · ${modelName}${runOnLabel ? ` · ${runOnLabel}` : ''}`,
      detail: `Creates a new thread using ${harnessPhrase} and ${modelPhrase}${runOnLabel ? `, running on ${runOnLabel}` : ''} at fire time.`,
      missingTarget: false,
    };
  }

  if (!targetThread) {
    return {
      summary: 'Target thread missing · falls back to new thread',
      detail: `The target thread is missing. At fire time this item falls back to a new thread using the current global ${globalHarnessName} harness and ${globalModelPhrase}.`,
      missingTarget: true,
    };
  }

  const targetHarness: AgentHarness = targetThread.agentHarness ?? 'claude';
  const targetHarnessDefault = typeof globalModel === 'function' ? (globalModel(targetHarness) || '') : globalModel;
  const targetHarnessName = harnessLabel(targetHarness);
  const targetModelName = modelLabel(targetThread.model ?? targetHarnessDefault);
  const targetModelPhrase = targetThread.model
    ? `its persisted ${targetModelName} model`
    : targetHarnessDefault
      ? `the current global ${targetModelName} model`
      : 'the CLI default model';
  return {
    summary: `Existing thread · ${targetHarnessName} · ${targetModelName}`,
    detail: `Resumes the target thread using its persisted ${targetHarnessName} harness and ${targetModelPhrase}.`,
    missingTarget: false,
  };
}

export function formatRelativeTime(targetMs: number, nowMs = Date.now()): string {
  const seconds = Math.max(0, Math.ceil((targetMs - nowMs) / 1_000));
  if (seconds < 60) return `in ${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.ceil(hours / 24)}d`;
}

export function formatNextOccurrence(
  item: ScheduledItem,
  nowMs = Date.now(),
): NextOccurrenceDisplay | null {
  if (!item.enabled || !Number.isFinite(item.nextRun)) return null;
  const nextRun = item.nextRun as number;
  const overdue = nextRun <= nowMs;
  return {
    label: item.gate?.command ? 'Next check' : 'Next run',
    relative: overdue ? 'Overdue — catching up' : formatRelativeTime(nextRun, nowMs),
    exact: new Date(nextRun).toLocaleString(),
    overdue,
  };
}
