/**
 * @vitest-environment jsdom
 */
import '../setup/obsidian-dom';
import { describe, expect, it, vi } from 'vitest';
import { MOBILE_QUESTION_CLASSES, renderQuestionFields, type QuestionDraft } from '../../src/QuestionForm';
import type { AskQuestion } from '../../src/types';

const single: AskQuestion = { question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'first' }, { label: 'B', description: '' }], multiSelect: false };

describe('renderQuestionFields', () => {
  it('collects a radio selection keyed by question text', () => {
    const body = document.createElement('div');
    const collect = renderQuestionFields(body, [single]);
    body.querySelectorAll<HTMLInputElement>('input[type=radio]')[1].checked = true;
    expect(collect()).toEqual({ 'Which?': 'B' });
  });

  it('joins multi-select values and appends the Other text; keys by id when present', () => {
    const body = document.createElement('div');
    const collect = renderQuestionFields(body, [{ ...single, id: 'q1', multiSelect: true }]);
    const boxes = body.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    boxes[0].checked = true;
    const text = body.querySelector<HTMLInputElement>('input.ct-question-other-text')!;
    text.value = ' custom ';
    text.dispatchEvent(new Event('input'));
    expect(collect()).toEqual({ q1: 'A,custom' });
  });

  it('omits Other when allowOther is false and masks secret input', () => {
    const body = document.createElement('div');
    renderQuestionFields(body, [{ ...single, allowOther: false }]);
    expect(body.querySelector('.ct-question-other-text')).toBeNull();
    const secret = document.createElement('div');
    renderQuestionFields(secret, [{ ...single, options: [], isSecret: true }]);
    expect(secret.querySelector<HTMLInputElement>('.ct-question-other-text')!.type).toBe('password');
  });

  it('gives each form its own radio groups so identical questions on one page do not collide', () => {
    const a = document.createElement('div');
    const b = document.createElement('div');
    renderQuestionFields(a, [single]);
    renderQuestionFields(b, [single]);
    const nameA = a.querySelector<HTMLInputElement>('input[type=radio]')!.name;
    const nameB = b.querySelector<HTMLInputElement>('input[type=radio]')!.name;
    expect(nameA).not.toBe(nameB);
  });

  it('supports the mobile class set', () => {
    const body = document.createElement('div');
    renderQuestionFields(body, [single], MOBILE_QUESTION_CLASSES);
    expect(body.querySelector('.ct-mobile-question-title')?.textContent).toBe('Pick');
    expect(body.querySelector('.ct-mobile-question-other-text')).not.toBeNull();
  });

  it('restores selections and typed text from a draft after the form is rebuilt', () => {
    const draft: QuestionDraft = { fields: {} };
    const first = document.createElement('div');
    renderQuestionFields(first, [single], undefined, draft);
    first.querySelectorAll<HTMLInputElement>('input[type=radio]')[1].click();
    first.querySelector<HTMLInputElement>('.ct-question-row, .ct-question-option')!.click();
    const text = first.querySelector<HTMLInputElement>('input.ct-question-other-text')!;
    text.value = 'my own';
    text.dispatchEvent(new Event('input', { bubbles: true }));

    const rebuilt = document.createElement('div');
    const collect = renderQuestionFields(rebuilt, [single], undefined, draft);
    expect(rebuilt.querySelector<HTMLInputElement>('input.ct-question-other-text')!.value).toBe('my own');
    expect(collect()['Which?']).toBeTruthy();
  });

  it('never captures secret text into a draft', () => {
    const draft: QuestionDraft = { fields: {} };
    const body = document.createElement('div');
    renderQuestionFields(body, [{ ...single, options: [], isSecret: true }], undefined, draft);
    const text = body.querySelector<HTMLInputElement>('input.ct-question-other-text')!;
    text.value = 'hunter2';
    text.dispatchEvent(new Event('input', { bubbles: true }));
    expect(JSON.stringify(draft)).not.toContain('hunter2');
  });

  it('renders links in header, question, option labels, and descriptions without toggling the option on link click', () => {
    const body = document.createElement('div');
    const openExternal = vi.fn();
    const openVaultLink = vi.fn();
    const openThread = vi.fn();
    const q: AskQuestion = {
      header: 'See [[Docs/Release|Release Plan]]',
      question: 'Approve [PR #7](https://github.com/org/repo/pull/7) from [[thread:t-42|Worker]]?',
      options: [
        {
          label: 'Merge https://github.com/org/repo/pull/7',
          description: 'Matches [[Specs/Auth|Auth Spec]]',
        },
        { label: 'Hold', description: '' },
      ],
      multiSelect: false,
    };

    const collect = renderQuestionFields(body, [q], undefined, undefined, { openExternal, openVaultLink, openThread });

    const headerLink = body.querySelector<HTMLAnchorElement>('.ct-question-header a.internal-link')!;
    const questionLinks = body.querySelectorAll<HTMLAnchorElement>('.ct-question-text a');
    const optLabelLink = body.querySelector<HTMLAnchorElement>('.ct-question-opt-name a')!;
    const optDescLink = body.querySelector<HTMLAnchorElement>('.ct-question-opt-desc a')!;
    const firstRadio = body.querySelectorAll<HTMLInputElement>('input[type=radio]')[0];

    expect(headerLink.textContent).toBe('Release Plan');
    expect(questionLinks[0].textContent).toBe('PR #7');
    expect(questionLinks[1].textContent).toBe('Worker');
    expect(optLabelLink.textContent).toBe('https://github.com/org/repo/pull/7');
    expect(optDescLink.textContent).toBe('Auth Spec');

    // Clicking links inside option label/description must fire handlers and NOT select the radio
    optLabelLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    optDescLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/org/repo/pull/7', false);
    expect(openVaultLink).toHaveBeenCalledWith('Specs/Auth');
    expect(firstRadio.checked).toBe(false);

    // Header and question links also route properly
    headerLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    questionLinks[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openVaultLink).toHaveBeenCalledWith('Docs/Release');
    expect(openThread).toHaveBeenCalledWith('t-42');

    // Clicking the option row outside the link still selects it and collects the raw label
    body.querySelector<HTMLElement>('.ct-question-option')!.click();
    expect(firstRadio.checked).toBe(true);
    expect(collect()[q.question]).toBe('Merge https://github.com/org/repo/pull/7');
  });
});
