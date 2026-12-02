import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * Real Geode defines --color-red/--color-green/--color-orange but NOT --text-error/--text-success/--text-warning, so a bare
 * var(--text-*) in the chip CSS renders colourless there (the harness theme hid this). Every use must carry a fallback.
 */
describe('orchestrator chip CSS theme variables', () => {
  const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* ── Orchestrator chip + popover'));

  it('never uses a bare --text-error / --text-success / --text-warning', () => {
    expect(block.match(/(?<!, )var\(--text-(error|success|warning)\)/g) ?? []).toEqual([]);
  });

  it('falls back to --color-red for the failed chip', () => {
    expect(block).toMatch(/\.ct-orch-chip-failed \.ct-orch-chip-dot \{ background: var\(--text-error, var\(--color-red\)\)/);
  });
});
