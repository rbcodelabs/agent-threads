/**
 * Pure synchronous inline-link parser and DOM renderer for short plain-text UI
 * surfaces (decision boxes, AskUserQuestion headers/prompts/options).
 *
 * Supports:
 * - Markdown links `[label](href)` (http(s), mailto, obsidian, or vault paths)
 * - Wikilinks `[[target]]` and `[[target|alias]]`
 * - Thread wikilinks `[[thread:<id>]]` and `[[thread:<id>|Title]]`
 * - Bare `http(s)://` URLs (reusing `splitTextWithUrls`)
 *
 * Builds DOM nodes directly (`createTextNode` + `createElement('a')`) with zero
 * `innerHTML`, and rejects unsafe URI schemes (`javascript:`, `data:`, etc.).
 */
import { classifyRenderedMarkdownLink } from './linkUtils';
import { splitTextWithUrls } from './urlLinks';

export type InlineLinkToken =
  | { kind: 'text'; text: string }
  | { kind: 'external'; label: string; href: string; isAutoUrl?: boolean }
  | { kind: 'vault'; label: string; target: string; isWikilink?: boolean }
  | { kind: 'thread'; label: string; threadId: string };

export interface InlineLinkHandlers {
  openExternal?: (url: string, forceExternal: boolean) => void;
  openVaultLink?: (target: string) => void;
  openThread?: (threadId: string) => void;
}

const SAFE_EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|obsidian:)/i;
const THREAD_TARGET_RE = /^thread:(.+)$/i;

function pushText(out: InlineLinkToken[], text: string): void {
  if (!text) return;
  for (const seg of splitTextWithUrls(text)) {
    if (seg.url) {
      out.push({ kind: 'external', label: seg.url, href: seg.url, isAutoUrl: true });
    } else if (seg.text) {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'text') prev.text += seg.text;
      else out.push({ kind: 'text', text: seg.text });
    }
  }
}

function tryParseWikilink(text: string, start: number): { token: InlineLinkToken; end: number } | null {
  if (!text.startsWith('[[', start)) return null;
  let i = start + 2;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '[' && text[i + 1] === '[') return null;
    if (ch === ']' && text[i + 1] === ']') {
      const inner = text.slice(start + 2, i);
      const pipe = inner.indexOf('|');
      const rawTarget = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
      const rawAlias = pipe === -1 ? undefined : inner.slice(pipe + 1).trim();
      if (!rawTarget) return null;
      const threadMatch = THREAD_TARGET_RE.exec(rawTarget);
      if (threadMatch) {
        const threadId = threadMatch[1].trim();
        if (!threadId) return null;
        return {
          token: { kind: 'thread', label: rawAlias || threadId, threadId },
          end: i + 2,
        };
      }
      const fallbackLabel = rawTarget.split('/').pop() || rawTarget;
      return {
        token: { kind: 'vault', label: rawAlias || fallbackLabel, target: rawTarget, isWikilink: true },
        end: i + 2,
      };
    }
    i++;
  }
  return null;
}

function tryParseMarkdownLink(text: string, start: number): { token: InlineLinkToken; end: number } | null {
  if (text[start] !== '[') return null;
  let closeBracket = start + 1;
  while (closeBracket < text.length) {
    const ch = text[closeBracket];
    if (ch === '\n' || ch === '\r' || ch === '[') return null;
    if (ch === ']') break;
    closeBracket++;
  }
  if (closeBracket >= text.length || text[closeBracket] !== ']' || text[closeBracket + 1] !== '(') return null;
  const label = text.slice(start + 1, closeBracket);
  if (!label) return null;

  let i = closeBracket + 2;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth > 0) i++;
  }
  if (depth !== 0) return null;

  let href = text.slice(closeBracket + 2, i).trim();
  if (href.startsWith('<') && href.endsWith('>') && href.length > 2) {
    href = href.slice(1, -1).trim();
  }
  if (!href) return null;

  const kind = classifyRenderedMarkdownLink(href);
  if (kind === 'vault') {
    return { token: { kind: 'vault', label, target: href }, end: i + 1 };
  }
  if (!SAFE_EXTERNAL_SCHEME_RE.test(href)) return null;
  return { token: { kind: 'external', label, href }, end: i + 1 };
}

/** Parse plain inline text into text and link tokens without mutating the input. */
export function parseInlineLinks(text: string): InlineLinkToken[] {
  const out: InlineLinkToken[] = [];
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] === '[') {
      const parsed = tryParseWikilink(text, i) ?? tryParseMarkdownLink(text, i);
      if (parsed) {
        if (i > plainStart) pushText(out, text.slice(plainStart, i));
        out.push(parsed.token);
        i = parsed.end;
        plainStart = i;
        continue;
      }
    }
    i++;
  }

  if (plainStart < text.length) pushText(out, text.slice(plainStart));
  return out;
}

/**
 * Append `text` into `container` with clickable `<a>` elements for bare URLs,
 * markdown links, vault wikilinks, and `[[thread:id|Title]]` links.
 */
export function renderInlineLinks(
  container: HTMLElement,
  text: string,
  handlers?: InlineLinkHandlers,
): void {
  const tokens = parseInlineLinks(text);
  for (const token of tokens) {
    if (token.kind === 'text') {
      container.appendChild(document.createTextNode(token.text));
      continue;
    }

    const a = document.createElement('a');
    a.textContent = token.label;

    if (token.kind === 'external') {
      a.className = token.isAutoUrl ? 'ct-inline-link ct-auto-link external-link' : 'ct-inline-link external-link';
      a.setAttribute('href', token.href);
      a.setAttribute('rel', 'noopener noreferrer');
      a.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const forceExternal = event.metaKey || event.ctrlKey || !/^https?:\/\//i.test(token.href);
        if (handlers?.openExternal) {
          handlers.openExternal(token.href, forceExternal);
        } else {
          window.open(token.href, '_blank', 'noopener,noreferrer');
        }
      });
    } else if (token.kind === 'vault') {
      a.className = 'ct-inline-link internal-link';
      a.setAttribute('data-href', token.target);
      a.setAttribute('href', '#');
      a.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        handlers?.openVaultLink?.(token.target);
      });
    } else {
      a.className = 'ct-inline-link internal-link ct-thread-link';
      a.setAttribute('data-thread-id', token.threadId);
      a.setAttribute('href', '#');
      a.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        handlers?.openThread?.(token.threadId);
      });
    }

    container.appendChild(a);
  }
}
