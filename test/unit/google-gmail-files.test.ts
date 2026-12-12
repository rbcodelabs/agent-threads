import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { downloadGmailAttachment, handleGmailFilesRpc } from '../../src/GoogleGmailFiles';
import type { DriveHttp, TransferContext } from '../../src/GoogleDriveFiles';

const PDF = Buffer.from('%PDF-1.4 fake attachment bytes \u0000\u0001ÿ');
const reply = (status: number, body: string) => ({
  status, headers: { get: () => null },
  body: (async function* () { yield Buffer.from(body); })(),
});
function gmail(options: { attachmentId?: string; filename?: string; data?: Buffer } = {}) {
  const attachmentId = options.attachmentId ?? 'ATT1';
  const requests: string[] = [];
  const http: DriveHttp = async (url) => {
    requests.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith(`/attachments/${attachmentId}`)) {
      return reply(200, JSON.stringify({ size: PDF.length, data: (options.data ?? PDF).toString('base64url') })) as never;
    }
    if (u.pathname.includes('/attachments/')) return reply(404, JSON.stringify({ error: { message: 'Invalid attachment token' } })) as never;
    return reply(200, JSON.stringify({ payload: { parts: [{ partId: '0', filename: '' }, { partId: '1', filename: options.filename ?? 'Newsletter 12.11.26.pdf', body: { attachmentId } }] } })) as never;
  };
  return { http, requests };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'gmail-files-root-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const ctxFor = (http: DriveHttp): TransferContext => ({ http, getToken: async () => 'TOKEN', roots: [root] });

describe('downloadGmailAttachment', () => {
  it('writes decoded bytes to an explicit file path', async () => {
    const g = gmail();
    const result = await downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'out/a.pdf' });
    expect(readFileSync(result.path).equals(PDF)).toBe(true);
    expect(result.bytes).toBe(PDF.length);
    expect(g.requests).toHaveLength(1); // no filename lookup needed for a file path
  });
  it('looks up the filename from the message when destPath is a directory', async () => {
    const g = gmail();
    const result = await downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'inbox/' });
    expect(result.path.endsWith(join('inbox', 'Newsletter 12.11.26.pdf'))).toBe(true);
    expect(readFileSync(result.path).equals(PDF)).toBe(true);
  });
  it('neutralises hostile attachment filenames', async () => {
    const g = gmail({ filename: '../../.git' });
    const result = await downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'inbox/' });
    expect(result.path.startsWith(require('fs').realpathSync(root))).toBe(true);
    expect(dirname(result.path)).toBe(join(require('fs').realpathSync(root), 'inbox')); // one flat file, no traversal
  });
  it('refuses existing files unless overwrite, and leaves no .part files behind', async () => {
    writeFileSync(join(root, 'a.pdf'), 'old');
    const g = gmail();
    await expect(downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'a.pdf' })).rejects.toThrow(/already exists/);
    expect(readFileSync(join(root, 'a.pdf'), 'utf8')).toBe('old');
    await downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'a.pdf', overwrite: true });
    expect(readFileSync(join(root, 'a.pdf')).equals(PDF)).toBe(true);
    expect(readdirSync(root).filter(n => n.endsWith('.part'))).toEqual([]);
  });
  it('rejects paths outside the roots and credential locations', async () => {
    const g = gmail();
    await expect(downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: '../escape.pdf' })).rejects.toThrow(/outside the allowed/);
    await expect(downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: '.ssh/x' })).rejects.toThrow(/not allowed/);
    expect(g.requests).toEqual([]);
  });
  it('surfaces Gmail errors without creating the destination', async () => {
    const g = gmail();
    await expect(downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'BAD', destPath: 'new/dir/a.pdf' })).rejects.toThrow(/Invalid attachment token/);
    expect(existsSync(join(root, 'new'))).toBe(false);
  });
  it('requires filename discovery to succeed when destPath is a directory', async () => {
    const g = gmail({ attachmentId: 'OTHER' });
    await expect(downloadGmailAttachment(ctxFor(g.http), { messageId: 'M1', attachmentId: 'ATT1', destPath: 'inbox/' })).rejects.toThrow(/filename/);
  });
});

describe('handleGmailFilesRpc', () => {
  it('lists download_attachment and reports tool errors as isError results', async () => {
    const ctx = ctxFor(gmail().http);
    expect(await handleGmailFilesRpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, ctx))
      .toMatchObject({ result: { serverInfo: { name: 'google-gmail-files' } } });
    expect(await handleGmailFilesRpc({ id: 2, method: 'tools/list' }, ctx)).toMatchObject({ result: { tools: [{ name: 'download_attachment' }] } });
    expect(await handleGmailFilesRpc({ id: 3, method: 'tools/call', params: { name: 'download_attachment', arguments: {} } }, ctx))
      .toMatchObject({ result: { isError: true } });
    expect(await handleGmailFilesRpc({ method: 'notifications/initialized' }, ctx)).toBeNull();
  });
});
