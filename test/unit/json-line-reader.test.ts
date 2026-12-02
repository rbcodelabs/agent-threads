import { describe, expect, it } from 'vitest';
import { JsonLineReader, MAX_APP_SERVER_LINE_BYTES, type LineOverflow } from '../../src/jsonLineReader';

function harness(maxLineBytes?: number) {
  const lines: string[] = [];
  const overflows: LineOverflow[] = [];
  const reader = new JsonLineReader({ maxLineBytes, onLine: (l) => lines.push(l), onOverflow: (o) => overflows.push(o) });
  return { reader, lines, overflows };
}
const buf = (s: string) => Buffer.from(s, 'utf8');

describe('JsonLineReader framing', () => {
  it('exposes a 128 MiB default cap', () => {
    expect(MAX_APP_SERVER_LINE_BYTES).toBe(128 * 1024 * 1024);
  });

  it('joins a line split across many chunks', () => {
    const { reader, lines } = harness();
    for (const ch of '{"a":1}\n') reader.push(buf(ch));
    expect(lines).toEqual(['{"a":1}']);
  });

  it('emits several lines from one chunk and holds the trailing partial', () => {
    const { reader, lines } = harness();
    reader.push(buf('one\ntwo\nthr'));
    expect(lines).toEqual(['one', 'two']);
    reader.push(buf('ee\n'));
    expect(lines).toEqual(['one', 'two', 'three']);
  });

  it('keeps \\r for the caller to trim and skips nothing but empties are delivered only when non-empty', () => {
    const { reader, lines } = harness();
    reader.push(buf('a\r\nb\r\n\n\nc\n'));
    expect(lines.map((l) => l.trim())).toEqual(['a', 'b', 'c']);
  });

  it('decodes multi-byte characters split at every byte boundary', () => {
    const text = 'é 日本語 🙂 end';
    const bytes = buf(`${text}\n`);
    for (let cut = 1; cut < bytes.length; cut++) {
      const { reader, lines } = harness();
      reader.push(bytes.subarray(0, cut));
      reader.push(bytes.subarray(cut));
      expect(lines).toEqual([text]);
    }
    const { reader, lines } = harness();
    for (const byte of bytes) reader.push(Buffer.from([byte]));
    expect(lines).toEqual([text]);
  });

  it('reset drops a partial line', () => {
    const { reader, lines } = harness();
    reader.push(buf('partial'));
    reader.reset();
    reader.push(buf('fresh\n'));
    expect(lines).toEqual(['fresh']);
  });
});

describe('JsonLineReader overflow', () => {
  it('reports once, discards the rest of the line, then resynchronises', () => {
    const { reader, lines, overflows } = harness(10);
    reader.push(buf('ok\n'));
    reader.push(buf('{"id":7,"method":"x'));
    reader.push(buf('xxxxxxxxxxxxxxxx'));
    reader.push(buf('yyyyyyyyyyyyyyyy'));
    expect(overflows).toHaveLength(1);
    expect(overflows[0].maxLineBytes).toBe(10);
    expect(overflows[0].bytesSeen).toBeGreaterThan(10);
    expect(overflows[0].prefix.startsWith('{"id":7,')).toBe(true);
    reader.push(buf('zzz\nnext\n'));
    expect(overflows).toHaveLength(1);
    expect(lines).toEqual(['ok', 'next']);
  });

  it('detects overflow when the oversized line arrives in one chunk with no newline', () => {
    const { reader, lines, overflows } = harness(10);
    reader.push(buf('x'.repeat(500)));
    expect(overflows).toHaveLength(1);
    expect(overflows[0].prefix.length).toBeLessThanOrEqual(200);
    reader.push(buf('\nafter\n'));
    expect(lines).toEqual(['after']);
  });

  it('handles an oversized line that is complete within a chunk and continues in that chunk', () => {
    const { reader, lines, overflows } = harness(10);
    reader.push(buf(`${'x'.repeat(50)}\nsmall\n`));
    expect(overflows).toHaveLength(1);
    expect(lines).toEqual(['small']);
  });

  it('accepts a line exactly at the cap', () => {
    const { reader, lines, overflows } = harness(10);
    reader.push(buf('1234567890\n'));
    expect(overflows).toHaveLength(0);
    expect(lines).toEqual(['1234567890']);
  });

  it('does not retain bytes past the cap while discarding', () => {
    const { reader, overflows } = harness(1024);
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    for (let i = 0; i < 100; i++) reader.push(chunk);
    expect(overflows).toHaveLength(1);
    expect((reader as any).parts).toHaveLength(0);
    expect((reader as any).size).toBe(0);
  });
});

describe('JsonLineReader scale', () => {
  it('reads a ~40 MB single line in 64 KB chunks quickly without building strings early', () => {
    const { reader, lines } = harness();
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const count = 640;
    const start = Date.now();
    for (let i = 0; i < count; i++) {
      reader.push(chunk);
      // Nothing is decoded until the newline arrives.
      expect(lines).toHaveLength(0);
    }
    expect((reader as any).parts).toHaveLength(count);
    reader.push(buf('\n'));
    expect(Date.now() - start).toBeLessThan(3000);
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBe(count * chunk.length);
  });
});
