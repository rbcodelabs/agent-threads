/**
 * Bounded newline-delimited line reader for child-process stdout.
 *
 * Works on raw Buffers so a line is decoded exactly once, after its newline
 * arrives: no per-chunk `toString()` (which corrupts multi-byte characters
 * split across chunks) and no ever-growing string that is re-scanned and
 * flattened for every chunk (quadratic CPU, ~20x heap amplification on a
 * single very large JSON-RPC line). Plain Node only; no host imports.
 */

/** Largest single app-server line accepted before the stream is considered hostile or broken. */
export const MAX_APP_SERVER_LINE_BYTES = 128 * 1024 * 1024;

/** Bytes of an oversized line kept for diagnostics (identify JSON-RPC id/method). */
export const OVERFLOW_PREFIX_BYTES = 200;

export interface LineOverflow {
  /** Line bytes seen up to the point the cap was exceeded. */
  bytesSeen: number;
  /** The cap that was exceeded. */
  maxLineBytes: number;
  /** First bytes of the line decoded as UTF-8, for diagnostics only. */
  prefix: string;
}

export interface JsonLineReaderOptions {
  maxLineBytes?: number;
  onLine: (line: string) => void;
  onOverflow: (overflow: LineOverflow) => void;
}

const NEWLINE = 0x0a;

export class JsonLineReader {
  private parts: Buffer[] = [];
  private size = 0;
  private discarding = false;
  private readonly maxLineBytes: number;

  constructor(private readonly options: JsonLineReaderOptions) {
    this.maxLineBytes = options.maxLineBytes ?? MAX_APP_SERVER_LINE_BYTES;
  }

  /** Drop any partial line and resume normal framing (new child process). */
  reset(): void {
    this.parts = [];
    this.size = 0;
    this.discarding = false;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset <= chunk.length) {
      const newline = chunk.indexOf(NEWLINE, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (this.discarding) {
        if (newline < 0) return;
        this.discarding = false;
        offset = newline + 1;
        continue;
      }
      const segment = chunk.subarray(offset, end);
      if (this.size + segment.length > this.maxLineBytes) {
        this.overflow(segment, newline >= 0);
        if (newline < 0) return;
        offset = newline + 1;
        continue;
      }
      if (segment.length > 0) { this.parts.push(segment); this.size += segment.length; }
      if (newline < 0) return;
      this.emit();
      offset = newline + 1;
    }
  }

  private emit(): void {
    const parts = this.parts;
    this.parts = [];
    this.size = 0;
    if (parts.length === 0) return;
    const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf8');
    this.options.onLine(line);
  }

  private overflow(segment: Buffer, lineComplete: boolean): void {
    const head = Buffer.concat([...this.parts, segment.subarray(0, OVERFLOW_PREFIX_BYTES)]).subarray(0, OVERFLOW_PREFIX_BYTES);
    const bytesSeen = this.size + segment.length;
    this.parts = [];
    this.size = 0;
    this.discarding = !lineComplete;
    this.options.onOverflow({ bytesSeen, maxLineBytes: this.maxLineBytes, prefix: head.toString('utf8') });
  }
}
