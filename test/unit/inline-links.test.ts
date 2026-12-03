/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { parseInlineLinks, renderInlineLinks } from '../../src/inlineLinks';

describe('parseInlineLinks', () => {
  it('returns plain text untouched when there are no links', () => {
    expect(parseInlineLinks('Ship v2 now?')).toEqual([{ kind: 'text', text: 'Ship v2 now?' }]);
  });

  it('parses bare http(s) URLs and trims trailing punctuation', () => {
    expect(parseInlineLinks('Check https://example.com/pr/42, and (https://en.wikipedia.org/wiki/Foo_(bar)).')).toEqual([
      { kind: 'text', text: 'Check ' },
      { kind: 'external', label: 'https://example.com/pr/42', href: 'https://example.com/pr/42', isAutoUrl: true },
      { kind: 'text', text: ', and (' },
      { kind: 'external', label: 'https://en.wikipedia.org/wiki/Foo_(bar)', href: 'https://en.wikipedia.org/wiki/Foo_(bar)', isAutoUrl: true },
      { kind: 'text', text: ').' },
    ]);
  });

  it('parses markdown links for external URLs (including balanced parens) and vault paths', () => {
    expect(parseInlineLinks('See [PR #42](https://github.com/org/repo/pull/42), [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)), and [Spec](Products/My Doc.md#Overview)')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'external', label: 'PR #42', href: 'https://github.com/org/repo/pull/42' },
      { kind: 'text', text: ', ' },
      { kind: 'external', label: 'Wiki', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { kind: 'text', text: ', and ' },
      { kind: 'vault', label: 'Spec', target: 'Products/My Doc.md#Overview' },
    ]);
  });

  it('supports CommonMark angle-bracket destinations and safe schemes', () => {
    expect(parseInlineLinks('[Doc](<Notes/A B.md>) or [Email](mailto:a@b.com) or [App](obsidian://open?vault=v)')).toEqual([
      { kind: 'vault', label: 'Doc', target: 'Notes/A B.md' },
      { kind: 'text', text: ' or ' },
      { kind: 'external', label: 'Email', href: 'mailto:a@b.com' },
      { kind: 'text', text: ' or ' },
      { kind: 'external', label: 'App', href: 'obsidian://open?vault=v' },
    ]);
  });

  it('rejects unsafe schemes like javascript: and data: and preserves literal text', () => {
    expect(parseInlineLinks('No [xss](javascript:alert(1)) or [img](data:text/html,hi)')).toEqual([
      { kind: 'text', text: 'No [xss](javascript:alert(1)) or [img](data:text/html,hi)' },
    ]);
  });

  it('parses vault wikilinks with and without aliases', () => {
    expect(parseInlineLinks('Open [[Products/Design Doc|Design Doc]] or [[Daily/2026-12-03]]')).toEqual([
      { kind: 'text', text: 'Open ' },
      { kind: 'vault', label: 'Design Doc', target: 'Products/Design Doc', isWikilink: true },
      { kind: 'text', text: ' or ' },
      { kind: 'vault', label: '2026-12-03', target: 'Daily/2026-12-03', isWikilink: true },
    ]);
  });

  it('parses [[thread:id|Title]] and [[thread:id]] links', () => {
    expect(parseInlineLinks('Blocked on [[thread:t-123|Auth Worker]] and [[thread:t-456]]')).toEqual([
      { kind: 'text', text: 'Blocked on ' },
      { kind: 'thread', label: 'Auth Worker', threadId: 't-123' },
      { kind: 'text', text: ' and ' },
      { kind: 'thread', label: 't-456', threadId: 't-456' },
    ]);
  });

  it('leaves unclosed brackets as plain text', () => {
    expect(parseInlineLinks('Wait [unclosed or [[also unclosed')).toEqual([
      { kind: 'text', text: 'Wait [unclosed or [[also unclosed' },
    ]);
  });
});

describe('renderInlineLinks', () => {
  it('renders anchors and routes clicks to the appropriate handler without bubbling', () => {
    const parentClick = vi.fn();
    const wrapper = document.createElement('div');
    wrapper.addEventListener('click', parentClick);
    const el = document.createElement('p');
    wrapper.appendChild(el);

    const openExternal = vi.fn();
    const openVaultLink = vi.fn();
    const openThread = vi.fn();

    renderInlineLinks(
      el,
      'Review [PR](https://github.com/a/b/pull/1), [[Docs/Plan|the plan]], [[thread:t-9|Worker]], and https://example.com',
      { openExternal, openVaultLink, openThread },
    );

    const links = Array.from(el.querySelectorAll('a'));
    expect(links.map((a) => a.textContent)).toEqual(['PR', 'the plan', 'Worker', 'https://example.com']);

    links[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/a/b/pull/1', false);

    links[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/a/b/pull/1', true);

    links[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openVaultLink).toHaveBeenCalledWith('Docs/Plan');

    links[2].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openThread).toHaveBeenCalledWith('t-9');
    expect(links[2].getAttribute('data-thread-id')).toBe('t-9');

    links[3].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openExternal).toHaveBeenCalledWith('https://example.com', false);

    expect(parentClick).not.toHaveBeenCalled();
  });

  it('forces external open for mailto: and obsidian: links', () => {
    const el = document.createElement('p');
    const openExternal = vi.fn();
    renderInlineLinks(el, '[Mail](mailto:hi@example.com)', { openExternal });
    el.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openExternal).toHaveBeenCalledWith('mailto:hi@example.com', true);
  });
});
