import { sanitizeHTMLToDom } from 'obsidian';
import { marked } from 'marked';
import { extractMessageContent } from '../MessageContent';
import { extractVisualizeMarkers, VISUALIZE_SLOT_CLASS } from '../visualizeMarker';
import { classifyRenderedMarkdownLink, isOsAbsoluteHref, resolveAbsoluteVaultHref } from '../linkUtils';
import { mapThreadLinks, threadIdOfHref } from '../orchestratorDockModel';
import { hydrateRemoteImages } from '../remote/remoteImages';
import { linkifyBridgePaths, linkifyUrls } from './links';
import type { MessageRenderHost, MessageRenderOptions } from './types';

interface TranscriptIndex { length: number; indexById: Map<string, number> }
const transcriptIndexes = new WeakMap<object, TranscriptIndex>();

/**
 * The persisted assistant message with this id whose content is exactly `markdown`.
 * Equivalent to `messages.find(id match && role === 'assistant' && content === markdown)`,
 * but resolved through a per-array id index so rendering n rows is O(n), not O(n^2).
 * The index is rebuilt whenever the array length changes (messages are appended or
 * dropped), and every hit is re-verified against the live array.
 */
function findTranscriptAssistantMessage<T extends { id: string; role: string; content: string }>(
  messages: T[] | undefined,
  id: string,
  markdown: string,
): T | undefined {
  if (!messages || messages.length === 0) return undefined;
  let index = transcriptIndexes.get(messages);
  if (!index || index.length !== messages.length) {
    const indexById = new Map<string, number>();
    // First occurrence wins, matching Array.prototype.find.
    messages.forEach((message, i) => { if (!indexById.has(message.id)) indexById.set(message.id, i); });
    index = { length: messages.length, indexById };
    transcriptIndexes.set(messages, index);
  }
  const at = index.indexById.get(id);
  // Unknown id in an index built for this exact length: not in the transcript (e.g. a streaming row).
  if (at === undefined) return undefined;
  const candidate = messages[at];
  if (candidate && candidate.id === id) {
    if (candidate.role === 'assistant' && candidate.content === markdown) return candidate;
    // Duplicate ids: fall back to the exact scan.
    return messages.find(m => m.id === id && m.role === 'assistant' && m.content === markdown);
  }
  // An entry was replaced in place under an unchanged length: drop the index and use the exact scan.
  transcriptIndexes.delete(messages);
  return messages.find(m => m.id === id && m.role === 'assistant' && m.content === markdown);
}

/**
 * Render assistant markdown into `el`. This is the single pipeline shared by
 * the main panel, the mobile view and the dock sheet; anything surface-specific goes through
 * `host`. Order of operations matters (extraction before marked, hydration
 * after sanitizing, link wiring last) and is preserved from the original
 * ThreadsView implementation.
 */
export async function renderMarkdown(
  markdown: string,
  el: HTMLElement,
  host: MessageRenderHost,
  options: MessageRenderOptions = {},
): Promise<void> {
  const threadId = host.threadId();
  const signal = host.signal;
  const transcriptMessage = options.messageId && threadId
    ? findTranscriptAssistantMessage(host.getThread(threadId)?.messages, options.messageId, markdown)
    : undefined;
  const inline = transcriptMessage || options.streaming || host.alwaysExtractMessageContent
    ? extractMessageContent(markdown, options)
    : { text: markdown, markers: [] };
  // Codex's `visualize` skill puts a wrapped content reference on its own line
  // where an inline visual belongs. Rewrite those lines into anchor
  // placeholders here, before marked runs, so the markdown is parsed exactly
  // once — splitting into segments and parsing each would break ordered-list
  // numbering, reference links, and footnotes that span a marker.
  const visualize = host.visualize.enabled
    ? extractVisualizeMarkers(inline.text, host.visualize.streamingAware ? { streaming: options.streaming } : undefined)
    : { text: inline.text, markers: [] };

  // Pre-process [[wikilinks]] and [[target|alias]] into inline HTML anchors
  // before handing off to marked. marked passes inline HTML through unchanged,
  // so GFM table parsing (and all other markdown features) work correctly.
  // This replaces the previous MarkdownRenderer.render() approach which did not
  // render GFM pipe tables in this non-document context.
  //
  // `[[thread:...]]` markers are handled first, by the host's own thread lookup, so they never fall into the generic
  // pass (whose anchors a vault-note opener would be asked to open).
  const withThreads = mapThreadLinks(visualize.text, (ref, alias) => {
    const hit = host.resolveThread?.(ref, alias) ?? null;
    if (!hit) return escapeInlineText(alias || ref);
    // Anchor shape matches the generic wikilink anchor so existing selectors (`a.internal-link[data-href^="thread:"]`) hold.
    return `<a class="internal-link" data-href="thread:${hit.threadId.replace(/"/g, '&quot;')}" href="#">${escapeInlineText(alias || hit.title)}</a>`;
  });
  const processed = withThreads.replace(
    /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,
    (_match, target: string, alias?: string) => {
      // A `thread:` target that survived the thread pass (e.g. a marker spanning a newline) is not a vault note: plain text, never an anchor.
      if (target.startsWith('thread:')) return escapeInlineText(alias ?? target.slice('thread:'.length));
      const label = (alias ?? target.split('/').pop() ?? target).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c] ?? c));
      const escapedTarget = target.replace(/"/g, '&quot;');
      return `<a class="internal-link" data-href="${escapedTarget}" href="#">${label}</a>`;
    },
  );
  el.appendChild(sanitizeHTMLToDom(await marked.parse(processed)));
  // Swap the placeholders for live cards. Iframes mount only on settled
  // messages — during streaming the marker renders as inert card chrome, so
  // a frame is never rebuilt on every token.
  host.visualize.hydrate(el, visualize.markers, { interactive: !options.streaming });
  host.hydrateMessageContent?.(el, inline.markers, { threadId, messageId: transcriptMessage?.id ?? 'streaming', signal }, options);
  // `![alt](/abs/path)` in a remote thread names a file on the daemon's machine: the host's loader fetches it.
  const load = host.remoteImageLoader?.();
  if (load) hydrateRemoteImages(el, { load, signal });
  // Wrap tables in a scrollable container so wide tables don't overflow.
  el.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'ct-table-scroll';
    table.parentNode?.insertBefore(wrapper, table);
    wrapper.appendChild(table);
  });
  // Wire up click handlers for [[wikilink]] anchors. Both placements resolve
  // against the thread's own note, so a wikilink lands on the same target
  // regardless of where the conversation is docked.
  el.querySelectorAll<HTMLAnchorElement>('a.internal-link').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const href = a.getAttribute('data-href') ?? a.getAttribute('href') ?? '';
      // A thread link is the host's to open; it must never be offered to the vault-note opener.
      const linkedThreadId = threadIdOfHref(href);
      if (linkedThreadId) { host.openThread?.(linkedThreadId); return; }
      if (href.startsWith('thread:')) return;
      host.openLinkText(href, host.sourcePath());
    });
  });
  // marked renders ordinary `[label](path.md#heading)` links without the
  // custom wikilink class. Intercept only relative/vault-shaped hrefs;
  // protocols and same-page anchors retain the browser/host's standard
  // behavior. Some hrefs are OS-absolute paths that happen to fall under the
  // vault root (e.g. a fragment written from outside Obsidian) — resolve
  // those to a vault-relative path before handing them to the open calls,
  // which expect vault linktext, not filesystem paths.
  el.querySelectorAll<HTMLAnchorElement>(`a:not(.internal-link):not(.${VISUALIZE_SLOT_CLASS})`).forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    if (classifyRenderedMarkdownLink(href) !== 'vault') return;
    const absolute = isOsAbsoluteHref(href);
    a.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Resolved on click, not at render: an agent frequently writes a file
      // and links to it in the same turn, so the vault copy may only appear
      // (or finish syncing) after this message was rendered. Probing here
      // means the link starts working as soon as the target exists.
      //
      // Only absolute paths need rewriting; marked percent-encodes the hrefs
      // it emits, which resolveAbsoluteVaultHref accounts for when probing.
      // An ordinary relative href is forwarded untouched — the open calls
      // parse the `#subpath` and do their own decoding, so decoding it here
      // would both double-decode and strip that responsibility from its
      // rightful owner.
      const resolved = resolveAbsoluteVaultHref(href, (p) => host.vaultHas(p));
      // An absolute filesystem path we could not map into the vault is NOT
      // vault linktext. Forwarding it would ask the host to open an
      // unresolved link, which can create a stray note named after the
      // path — the same hazard linkifyBridgePaths guards against.
      if (absolute && !resolved) {
        host.confirmOutsideVault(href);
        return;
      }
      host.openLinkText(resolved ?? href, host.sourcePath());
    });
  });
  // http(s) links get no listener above (classifyRenderedMarkdownLink calls
  // them 'external'), so they would fall through to the host's default anchor
  // click behavior, which does not know about conversation-first placement and
  // can open the page in the wrong tab. Wire them through the host's opener,
  // which already branches correctly. Only http(s) is intercepted — mailto:,
  // obsidian:, and other custom-protocol links keep the host/OS's own handler.
  const openExternal = host.openExternal?.bind(host);
  if (openExternal) {
    el.querySelectorAll<HTMLAnchorElement>('a:not(.internal-link):not(.ct-visualize-slot)').forEach((a) => {
      const href = a.getAttribute('href') ?? '';
      if (classifyRenderedMarkdownLink(href) !== 'external') return;
      if (!/^https?:\/\//i.test(href.trim())) return;
      a.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        // Cmd-click (Mac) / Ctrl-click (other) forces the system browser even
        // when the Web Viewer is enabled — matching the footer pill and
        // Obsidian's own "open in default app" modifier convention.
        openExternal(href, event.metaKey || event.ctrlKey);
      });
    });
  }
  linkifyBridgePaths(el, host);
  if (openExternal) linkifyUrls(el, openExternal);
}

/**
 * Model-supplied text placed into markdown/HTML: numeric entities for everything that would be read as HTML or
 * markdown syntax, so the label always shows verbatim (`marked` decodes entities in text and the sanitizer sees only text).
 */
function escapeInlineText(text: string): string {
  return text.replace(/[&<>"'*_`~#\[\]\\|]/g, c => `&#${c.charCodeAt(0)};`);
}
