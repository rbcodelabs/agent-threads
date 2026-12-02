import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * The chip popover lives on <body>, so a plugin reload must always remove it. That wiring once sat inside
 * `if (this.settings.enableAgentBrowser) { ... }` and so never ran under the default setting.
 */
describe('main.ts orchestrator chip teardown wiring', () => {
  const src = readFileSync(resolve(__dirname, '../../src/main.ts'), 'utf8');

  /** Index ranges of every `if (this.settings.<flag>) { ... }` block, by brace matching. */
  function conditionalRanges(): Array<[number, number, string]> {
    const out: Array<[number, number, string]> = [];
    const re = /if \(this\.settings\.\w+\) \{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      let depth = 1; let i = m.index + m[0].length;
      while (i < src.length && depth > 0) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++; }
      out.push([m.index, i, m[0]]);
    }
    return out;
  }

  for (const call of ['removeStrayOrchestratorPopovers();', 'this.register(() => disposeOrchestratorChip());']) {
    it(`${call} is present and not inside a settings-conditional block`, () => {
      const at = src.indexOf(call);
      expect(at, `${call} missing from main.ts`).toBeGreaterThan(-1);
      expect(src.indexOf(call, at + 1), 'only one registration').toBe(-1);
      const enclosing = conditionalRanges().filter(([a, b]) => at > a && at < b).map(r => r[2]);
      expect(enclosing).toEqual([]);
    });
  }
});
