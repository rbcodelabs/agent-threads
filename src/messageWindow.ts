/**
 * Windowing for the main panel transcript. Rendering every row of a long-running thread
 * freezes the UI on thread switch, so only the tail is drawn and the rest sits behind a
 * "Show earlier messages" row. View-only: the thread's messages are never touched.
 */

/** Rows drawn on first render, and the size of each "Show earlier messages" chunk. */
export const MAIN_WINDOW_ROWS = 60;

interface RoleRow { role: string }

/**
 * Index of the first row to draw so that `rows[start..]` is about `count` rows.
 * In compressed view, runs of assistant rows collapse into one block, so the window
 * must not begin inside a run: snap forward to the next non-assistant row, or back to
 * the previous one when the whole window is a single run. Never returns more than rows.length.
 */
export function computeWindowStart(rows: readonly RoleRow[], count: number, compressed: boolean): number {
  if (count <= 0 || rows.length <= count) return 0;
  let start = rows.length - count;
  if (!compressed || start === 0 || rows[start].role !== 'assistant' || rows[start - 1].role !== 'assistant') return start;
  // `start` sits inside an assistant run.
  for (let i = start; i < rows.length; i++) if (rows[i].role !== 'assistant') return i;
  while (start > 0 && rows[start - 1].role === 'assistant') start--;
  return start;
}
