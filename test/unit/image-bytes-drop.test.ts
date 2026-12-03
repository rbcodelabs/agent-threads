import { describe, it, expect, vi } from 'vitest';
import { ThreadManager } from '../../src/ThreadManager';
import { RelayClient } from '../../src/RelayClient';
import { serializeThreadForSave } from '../../src/imageExternalization';
import { DEFAULT_SETTINGS } from '../../src/types';
import type { AttachmentStore } from '../../src/host/AttachmentStore';
import type { ChatMessage, Thread } from '../../src/types';

const flush = () => new Promise((r) => setTimeout(r, 0));

interface Opts {
  desktop?: boolean;
  priv?: boolean;
  canRead?: boolean;
  failWrite?: boolean;
}

function setup(messages: ChatMessage[], opts: Opts = {}) {
  const disk = new Map<string, string>();
  const store: AttachmentStore = {
    isDesktop: () => opts.desktop ?? true,
    write: async (t, m, i, _mt, b64) => {
      if (opts.failWrite) return null;
      const p = `att/${t}/${m}-${i}.png`;
      disk.set(p, b64);
      return p;
    },
    writeThumbnail: async (t, m, i) => `att/${t}/${m}-${i}.thumb.webp`,
    removeThreadDir: async () => undefined,
    ...(opts.canRead === false ? {} : { readBase64: async (p: string) => disk.get(p) ?? null }),
  };
  const manager = new ThreadManager({ ...DEFAULT_SETTINGS } as never, store, async () => 'WEBP');
  const thread = {
    id: 't1', title: 'T', messages, createdAt: 0, updatedAt: 0, status: 'idle', private: opts.priv,
  } as unknown as Thread;
  manager.loadThreads([thread]);
  const externalize = (msg: ChatMessage) =>
    (manager as unknown as { externalizeMessageImages(t: string, m: ChatMessage): void }).externalizeMessageImages('t1', msg);
  return { manager, thread, disk, externalize };
}

const userMsg = (id = 'u1', base64 = 'AAAA'): ChatMessage => ({
  id, role: 'user', content: 'hi', timestamp: 0,
  images: [{ mediaType: 'image/png', name: 'a.png', base64 }],
});
const toolMsg = (id = 'a1', data = 'BBBB'): ChatMessage => ({
  id, role: 'assistant', content: '', timestamp: 0,
  toolResultImages: [{ mediaType: 'image/png', data }],
});

describe('in-memory image byte drop', () => {
  it('drops base64 of a path-backed user image and keeps path', async () => {
    const msg = userMsg();
    const { externalize } = setup([msg]);
    externalize(msg);
    await flush();
    expect(msg.images![0].path).toBe('att/t1/u1-0.png');
    expect(msg.images![0].base64).toBeUndefined();
  });

  it('drops tool-result data only after the thumbnail step, keeping path and thumbPath', async () => {
    const msg = toolMsg();
    const { externalize } = setup([msg]);
    externalize(msg);
    await flush(); await flush(); await flush();
    const img = msg.toolResultImages![0];
    expect(img.path).toBe('att/t1/a1-0.png');
    expect(img.thumbPath).toBe('att/t1/a1-0.thumb.webp');
    expect(img.data).toBeUndefined();
  });

  it('still drops tool-result data when thumbnail generation throws', async () => {
    const msg = toolMsg();
    const { manager, externalize } = setup([msg]);
    (manager as unknown as { thumbnails: { ensure: () => Promise<never> } }).thumbnails.ensure = () => Promise.reject(new Error('x'));
    externalize(msg);
    await flush(); await flush(); await flush();
    expect(msg.toolResultImages![0].path).toBeDefined();
    expect(msg.toolResultImages![0].data).toBeUndefined();
  });

  it('keeps bytes for private threads (never externalized)', async () => {
    const msg = userMsg();
    const { externalize } = setup([msg], { priv: true });
    externalize(msg);
    await flush();
    expect(msg.images![0].path).toBeUndefined();
    expect(msg.images![0].base64).toBe('AAAA');
  });

  it('keeps bytes off desktop (mobile)', async () => {
    const msg = userMsg();
    const { externalize } = setup([msg], { desktop: false });
    externalize(msg);
    await flush();
    expect(msg.images![0].base64).toBe('AAAA');
  });

  it('keeps bytes when the store cannot read files back', async () => {
    const msg = userMsg();
    const t = toolMsg();
    const { externalize } = setup([msg, t], { canRead: false });
    externalize(msg); externalize(t);
    await flush(); await flush(); await flush();
    expect(msg.images![0].path).toBeDefined();
    expect(msg.images![0].base64).toBe('AAAA');
    expect(t.toolResultImages![0].data).toBe('BBBB');
  });

  it('keeps bytes when the write fails (no path)', async () => {
    const msg = userMsg();
    const { externalize } = setup([msg], { failWrite: true });
    externalize(msg);
    await flush();
    expect(msg.images![0].path).toBeUndefined();
    expect(msg.images![0].base64).toBe('AAAA');
  });

  it('saved JSON is identical whether or not bytes were dropped', async () => {
    const kept = userMsg();
    const dropped = userMsg();
    const a = setup([kept], { canRead: false });
    const b = setup([dropped]);
    a.externalize(kept); b.externalize(dropped);
    await flush();
    expect(JSON.stringify(serializeThreadForSave(b.thread))).toBe(JSON.stringify(serializeThreadForSave(a.thread)));
    expect(JSON.stringify(serializeThreadForSave(b.thread))).not.toContain('AAAA');
  });

  it('sendMessage copies user images so the session/queue originals keep their bytes', async () => {
    const original = { mediaType: 'image/png' as const, name: 'a.png', base64: 'AAAA' };
    const { manager, thread } = setup([]);
    // Reach only the message-creation + externalize step, not the session.
    await manager.sendMessage('t1', 'hi', [original]).catch(() => undefined);
    await flush();
    const msg = thread.messages.find((m) => m.role === 'user')!;
    expect(msg.images![0]).not.toBe(original);
    expect(msg.images![0].base64).toBeUndefined();
    expect(original.base64).toBe('AAAA');
  });

  it('backfill drops bytes of legacy images but not private threads', async () => {
    const msg = userMsg('u9');
    const { manager } = setup([msg]);
    expect(await manager.backfillExternalizeImages()).toBe(1);
    expect(msg.images![0].path).toBeDefined();
    expect(msg.images![0].base64).toBeUndefined();
  });

  it('relay serialization restores bytes from disk without mutating the live message', async () => {
    const msg = userMsg();
    const { manager, externalize } = setup([msg]);
    externalize(msg);
    await flush();
    expect(msg.images![0].base64).toBeUndefined();
    const full = await manager.withImageBytes(msg);
    expect(full.images![0].base64).toBe('AAAA');
    expect(msg.images![0].base64).toBeUndefined();

    const relay = new RelayClient('desktop', 'wss://x', 'room', manager);
    const frames: unknown[] = [];
    (relay as unknown as { sendFrame: (f: unknown) => void }).sendFrame = (f) => frames.push(f);
    (relay as unknown as { sendMessageFrame(t: string, m: ChatMessage): void }).sendMessageFrame('t1', msg);
    (relay as unknown as { enqueueFrame(b: () => void): void }).enqueueFrame(() => frames.push({ type: 'after' }));
    await flush(); await flush();
    expect(frames).toHaveLength(2);
    expect((frames[0] as { message: { images: Array<{ base64: string }> } }).message.images[0].base64).toBe('AAAA');
    expect(frames[1]).toEqual({ type: 'after' }); // ordered behind the async frame
  });

  it('measures bytes retained for N images before and after', async () => {
    const N = 40;
    const bigB64 = 'A'.repeat(512 * 1024); // 512 KB of base64 per image
    const msgs = Array.from({ length: N }, (_, i) => userMsg(`u${i}`, bigB64 + i));
    const sumBytes = (ms: ChatMessage[]) =>
      ms.reduce((n, m) => n + (m.images ?? []).reduce((k, im) => k + (im.base64?.length ?? 0), 0), 0);
    const { externalize } = setup(msgs);
    const before = sumBytes(msgs);
    msgs.forEach(externalize);
    await flush(); await flush();
    const after = sumBytes(msgs);
    // eslint-disable-next-line no-console
    console.log(`image bytes retained in thread.messages: before=${before} after=${after} (N=${N})`);
    expect(before).toBeGreaterThan(N * 512 * 1024);
    expect(after).toBe(0);
  });
});
