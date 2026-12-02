/**
 * Field-level differential between the oracle (what Geode builds) and the projector, after every event.
 * Discrepancies are classified so the Phase 0 report can count them:
 *
 *   cosmetic        different bytes, same meaning to a reader (a timestamp a few ms apart, an absent-vs-undefined field)
 *   semantic        the transcript a user or orchestrator reads differs (content, role, order, tool status, count, thread status)
 *   cursor          `updatedAt` differs (orchestrators use it as a review cursor)
 *   identity        message ids differ (Geode mints random UUIDs; no pure function of the journal can match them)
 *   missing-info    the journal does not contain what Geode used (a human click, a wall-clock read, client-local state)
 *
 * A single root cause is reported once per (kind, field) per thread, with the number of steps it touched,
 * so the table reads as "distinct discrepancies" rather than one row per event.
 */
import type { ChatMessage } from '../../src/types';
import type { ProjectedThread } from '../../src/protocol/transcript';
import type { ThreadSnapshot } from './transcriptOracle';

export type Category = 'cosmetic' | 'semantic' | 'cursor' | 'identity' | 'missing-info';

export interface Discrepancy {
  thread: string;
  seq: number;
  event: string;
  field: string;
  category: Category;
  oracle: unknown;
  projected: unknown;
  note?: string;
}

const TIMESTAMP_SKEW_MS = 5;

function normalize(m: ChatMessage): Record<string, unknown> {
  const { id: _id, ...rest } = m;
  return JSON.parse(JSON.stringify(rest)) as Record<string, unknown>;
}

function eq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface StepDiffInput {
  thread: string;
  seq: number;
  event: string;
  oracle: ThreadSnapshot;
  projected: ProjectedThread;
  /** Cause hints supplied by the caller for known-unrecoverable behaviors (keyed by `field`). */
  explain?: (field: string, ctx: { event: string }) => { category: Category; note?: string } | undefined;
}

export function diffStep(input: StepDiffInput): Discrepancy[] {
  const { oracle, projected, thread, seq, event } = input;
  const out: Discrepancy[] = [];
  const add = (field: string, category: Category, o: unknown, p: unknown, note?: string) => {
    const hint = input.explain?.(field, { event });
    out.push({ thread, seq, event, field, category: hint?.category ?? category, oracle: o, projected: p, note: hint?.note ?? note });
  };

  const om = oracle.messages;
  const pm = projected.messages;
  if (om.length !== pm.length) {
    add('messages.length', 'semantic', om.length, pm.length);
  }
  const n = Math.min(om.length, pm.length);
  for (let i = 0; i < n; i++) {
    const a = om[i];
    const b = pm[i];
    if (a.id !== b.id) add(`messages[${i}].id`, 'identity', a.id, b.id);
    const na = normalize(a);
    const nb = normalize(b);
    for (const key of new Set([...Object.keys(na), ...Object.keys(nb)])) {
      if (eq(na[key], nb[key])) continue;
      if (key === 'timestamp') {
        const d = Math.abs(Number(na[key]) - Number(nb[key]));
        add(`messages[].timestamp`, d <= TIMESTAMP_SKEW_MS ? 'cosmetic' : 'missing-info', na[key], nb[key], `delta ${d}ms (${a.role})`);
      } else {
        add(`messages[].${key}`, 'semantic', na[key], nb[key], `role ${a.role}`);
      }
    }
  }
  if (oracle.updatedAt !== projected.updatedAt) add('updatedAt', 'cursor', oracle.updatedAt, projected.updatedAt, `delta ${projected.updatedAt - oracle.updatedAt}ms`);
  if (oracle.status !== projected.status) add('status', 'semantic', oracle.status, projected.status);
  if ((oracle.lastError ?? undefined) !== (projected.lastError ?? undefined)) add('lastError', 'semantic', oracle.lastError, projected.lastError);
  if ((oracle.pendingPlan ?? undefined) !== (projected.pendingPlan ?? undefined)) add('pendingPlan', 'semantic', oracle.pendingPlan, projected.pendingPlan);
  if (oracle.pendingQuestions !== ((projected.pendingQuestions as unknown[] | undefined)?.length ? true : projected.pendingQuestions !== undefined)) {
    add('pendingQuestions', 'semantic', oracle.pendingQuestions, projected.pendingQuestions !== undefined);
  }
  if (oracle.reviewed !== projected.reviewed) add('reviewed', 'missing-info', oracle.reviewed, projected.reviewed, 'human review flag; journal cannot carry it');
  if ((oracle.sessionId ?? undefined) !== (projected.sessionId ?? undefined)) add('sessionId', 'semantic', oracle.sessionId, projected.sessionId);
  return out;
}

export interface Summary {
  steps: number;
  stepsWithDiff: number;
  byCategory: Record<Category, number>;
  /** Distinct root causes: (category, field) -> {count of steps, first example}. */
  distinct: Map<string, { category: Category; field: string; steps: number; example: Discrepancy }>;
}

export function summarize(all: Discrepancy[], steps: number): Summary {
  const byCategory: Record<Category, number> = { cosmetic: 0, semantic: 0, cursor: 0, identity: 0, 'missing-info': 0 };
  const distinct: Summary['distinct'] = new Map();
  const seqs = new Set<string>();
  for (const d of all) {
    byCategory[d.category]++;
    seqs.add(`${d.thread}:${d.seq}`);
    const key = `${d.category}|${d.field}`;
    const cur = distinct.get(key);
    if (cur) cur.steps++;
    else distinct.set(key, { category: d.category, field: d.field, steps: 1, example: d });
  }
  return { steps, stepsWithDiff: seqs.size, byCategory, distinct };
}
