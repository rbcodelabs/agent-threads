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

/**
 * Contrast of chip text, computed from Geode's REAL theme values (resources: ~/projects/geode styles/app.css .theme-light/.theme-dark),
 * not the harness approximation. The chip text is color-mix(tone N%, --text-normal) over a tint of the tone on --background-primary.
 */
describe('orchestrator chip text contrast in real Geode themes', () => {
  const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8');
  const hex = (c: string): number[] => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255);
  const mix = (a: number[], b: number[], pa: number): number[] => a.map((v, i) => v * pa + b[i] * (1 - pa));
  const lum = (c: number[]): number => { const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a: number[], b: number[]): number => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

  const themes = {
    dark: { bg: '#1e1e1e', text: '#dadada', muted: '#a6a6a6', alt: '#242424', orange: '#ff8c42', red: '#ff4444', blue: '#448aff' },
    light: { bg: '#ffffff', text: '#2a2a30', muted: '#70707a', alt: '#ececed', orange: '#e9973f', red: '#e05252', blue: '#4080ff' },
  } as const;
  const textPct = Number(/color: color-mix\(in srgb, var\(--ct-orch-tone\) (\d+)%, var\(--text-normal\)\);/.exec(css)?.[1]);
  const tintPct: Record<string, number> = { orange: 14, red: 12, blue: 12 };

  it('reads the mix percentage from the stylesheet', () => { expect(textPct).toBeGreaterThan(0); });

  for (const [name, t] of Object.entries(themes)) {
    for (const tone of ['orange', 'red', 'blue'] as const) {
      it(`${name}: ${tone} chip label >= 4.5:1`, () => {
        const toneC = hex(t[tone]);
        const bg = mix(toneC, hex(t.bg), tintPct[tone] / 100);
        const label = mix(toneC, hex(t.text), textPct / 100);
        expect(ratio(label, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
    it(`${name}: idle chip label >= 4.5:1`, () => {
      const idle = mix(hex(t.muted), hex(t.text), 0.5);
      expect(ratio(mix(idle, hex(t.text), textPct / 100), hex(t.alt))).toBeGreaterThanOrEqual(4.5);
    });
    it(`${name}: count badge text on the orange badge >= 4.5:1`, () => {
      const badgeText = mix(hex(t.text), [0, 0, 0], 0.1);
      expect(ratio(badgeText, hex(t.orange))).toBeGreaterThanOrEqual(4.5);
    });
  }
});
