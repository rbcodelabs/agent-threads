/**
 * DispatchInput.test.ts
 * @vitest-environment jsdom
 *
 * Regression guard for the PTT wiring bug (PR #126 dropped, PR #136 restored):
 * when `getPttKey` is provided to DispatchInput, mount() must call
 * attachPttToTextarea() on the SttController instance. If that call is ever
 * dropped again, this test will fail immediately.
 */

import '../setup/obsidian-dom'; // Polyfill Obsidian's HTMLElement extensions for jsdom

// vi.mock calls must be hoisted above the imports they affect.
import { vi, describe, it, expect, beforeEach } from 'vitest';

// Mock fs so DispatchInput.loadSkills() doesn't try to read the real filesystem.
vi.mock('fs', () => ({
  default: {
    readdirSync: () => [],
    statSync: () => ({ isDirectory: () => false }),
    existsSync: () => false,
    readFileSync: () => '',
  },
  readdirSync: () => [],
  statSync: () => ({ isDirectory: () => false }),
  existsSync: () => false,
  readFileSync: () => '',
}));

// Mock SttController so we can spy on attachPttToTextarea without needing a
// real browser microphone or MediaRecorder. createMicButton must return a
// real HTMLButtonElement so DispatchInput can insert it into the DOM.
//
// The factory keeps a module-level `lastInstance` reference that each test
// reads after calling mount(). Using a proper `function` constructor ensures
// `new SttController()` works correctly.
vi.mock('../../src/stt', () => {
  let lastInstance: MockSttInstance | null = null;

  interface MockSttInstance {
    attachPttToTextarea: ReturnType<typeof vi.fn>;
    createMicButton: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }

  function SttController() {
    lastInstance = {
      attachPttToTextarea: vi.fn(() => () => {}),
      createMicButton: vi.fn(() => document.createElement('button')),
      destroy: vi.fn(),
    };
    return lastInstance;
  }

  // Expose a getter so tests can read the most-recently-created instance.
  (SttController as unknown as { getLastInstance: () => MockSttInstance | null }).getLastInstance =
    () => lastInstance;

  return { SttController };
});

import { DispatchInput } from '../../src/DispatchInput';
import { SttController } from '../../src/stt';
import { App } from 'obsidian';
import { SlashCommandRegistry } from '../../src/SlashCommandContributions';

describe('live contributed command discovery', () => {
  it('refreshes an open dropdown, restores shadowed skills and revokes a selected pill', () => {
    const registry = new SlashCommandRegistry();
    const unsubscribe = vi.fn();
    const input = new DispatchInput({ app: new App(), onSend: vi.fn(),
      builtinCommands: () => registry.list('dispatch'),
      subscribeCommands: listener => { const off = registry.subscribe(listener); return () => { off(); unsubscribe(); }; },
    });
    const root = input.mount(document.createElement('div'));
    input.setAvailableCommands([{ name: 'board', description: 'Underlying skill' }]);
    const textarea = root.querySelector('textarea')!;
    input.setValue('/');
    textarea.dispatchEvent(new Event('input'));
    expect(root.textContent).toContain('Underlying skill');
    const registration = registry.register({ pluginId: 'peer' }, { name: 'board', dispatch: {
      description: 'Peer command', invoke: async () => ({ status: 'ok' }),
    } });
    expect(root.textContent).toContain('Peer command');
    expect(root.textContent).not.toContain('Underlying skill');
    input.setValue('/board draft');
    expect(root.querySelector('.ct-command-pill')).not.toBeNull();
    registration.dispose();
    expect(input.getValue()).toBe('/board draft');
    expect(root.querySelector('.ct-command-pill')).toBeNull();
    input.setValue('/');
    textarea.dispatchEvent(new Event('input'));
    expect(root.textContent).toContain('Underlying skill');
    input.destroy();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

// Type helper: the mock factory attaches getLastInstance() to SttController.
type MockSttConstructor = typeof SttController & {
  getLastInstance: () => {
    attachPttToTextarea: ReturnType<typeof vi.fn>;
    createMicButton: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  } | null;
};

const MockSttController = SttController as unknown as MockSttConstructor;

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeApp(): App {
  return new App();
}

function makeContainer(): HTMLElement {
  return document.createElement('div');
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('DispatchInput — PTT wiring', () => {
  it('calls attachPttToTextarea when getPttKey is provided', () => {
    const getPttKey = () => 'ctrl+shift+space';
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      getPttKey,
    });

    di.mount(makeContainer());

    const stt = MockSttController.getLastInstance()!;
    expect(stt.attachPttToTextarea).toHaveBeenCalledOnce();
    // First arg must be the textarea, second must be the exact getter passed in.
    const [textarea, keyGetter] = stt.attachPttToTextarea.mock.calls[0];
    expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
    expect(keyGetter).toBe(getPttKey);
  });

  it('does NOT call attachPttToTextarea when getPttKey is omitted', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      // no getPttKey — mic button still created, PTT not wired
    });

    di.mount(makeContainer());

    const stt = MockSttController.getLastInstance()!;
    expect(stt.attachPttToTextarea).not.toHaveBeenCalled();
  });

  it('still creates a mic button regardless of getPttKey', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
    });

    di.mount(makeContainer());

    const stt = MockSttController.getLastInstance()!;
    expect(stt.createMicButton).toHaveBeenCalledOnce();
  });
});

// Regression guard for the /escalate popup-registration fix: builtinCommands
// must also accept a resolver function so a settings-derived list (e.g. the
// escalation command, which can be renamed/disabled at runtime) is re-read
// on every keystroke instead of being frozen at construction time.
describe('DispatchInput — dynamic builtinCommands', () => {
  function typeAndTriggerInput(root: HTMLElement, value: string): void {
    const textarea = root.querySelector('textarea')!;
    textarea.value = value;
    textarea.dispatchEvent(new Event('input'));
  }

  it('still converts a static builtinCommands array into a pill (existing behavior)', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: [{ name: 'goal', description: 'set a goal' }],
    });
    const root = di.mount(makeContainer());

    typeAndTriggerInput(root, '/goal ');

    expect(root.querySelector('.ct-command-pill')).toBeTruthy();
    expect(di.getValue()).toBe('/goal ');
  });

  it('accepts a resolver function for builtinCommands', () => {
    const commands = [{ name: 'escalate', description: 'escalate this turn' }];
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: () => commands,
    });
    const root = di.mount(makeContainer());

    typeAndTriggerInput(root, '/escalate ');

    expect(root.querySelector('.ct-command-pill')).toBeTruthy();
    expect(di.getValue()).toBe('/escalate ');
  });

  it('re-invokes the resolver on every keystroke, reflecting a list that changes at runtime', () => {
    let commands: { name: string; description: string }[] = [
      { name: 'escalate', description: 'escalate this turn' },
    ];
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: () => commands,
    });
    const root = di.mount(makeContainer());

    // Simulate the user disabling escalation in Settings between keystrokes —
    // no re-mount, no event bus, just a plain list mutation.
    commands = [];
    typeAndTriggerInput(root, '/escalate ');

    // No matching builtin command anymore, so no pill is created and the
    // raw text stays in the textarea as a plain (non-intercepted) prompt.
    expect(root.querySelector('.ct-command-pill')).toBeFalsy();
    expect(di.getValue()).toBe('/escalate ');
  });
});

// Regression guard for peer-registered slash commands supplying their own
// argument completions: getArgQuery() must fall back to peerArgCompletions
// only when the static built-in argCompletions record has no entry for that
// command name — built-ins always win, no merging.
describe('DispatchInput — peer argument completions', () => {
  function typeAndTriggerInput(root: HTMLElement, value: string): void {
    const textarea = root.querySelector('textarea')!;
    textarea.value = value;
    textarea.dispatchEvent(new Event('input'));
  }

  it('offers a peer command\'s argCompletions once its name is typed', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: [{ name: 'board', description: 'Open a board' }],
      peerArgCompletions: name => name === 'board'
        ? [{ name: 'sprint', description: 'Current sprint board' }, { name: 'backlog', description: 'Full backlog board' }]
        : undefined,
    });
    const root = di.mount(makeContainer());

    typeAndTriggerInput(root, '/board sp');

    expect(root.textContent).toContain('Current sprint board');
    expect(root.textContent).not.toContain('Full backlog board');
  });

  it('never consults peerArgCompletions for a command name with a built-in entry', () => {
    const peerArgCompletions = vi.fn(() => [{ name: 'ignored', description: 'should never appear' }]);
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: [{ name: 'model', description: 'Set the model' }],
      argCompletions: { model: [{ name: 'opus', description: 'Claude Opus' }] },
      peerArgCompletions,
    });
    const root = di.mount(makeContainer());

    typeAndTriggerInput(root, '/model o');

    expect(root.textContent).toContain('Claude Opus');
    expect(peerArgCompletions).not.toHaveBeenCalled();
  });

  it('returns no dropdown when peerArgCompletions has nothing for the typed command', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      builtinCommands: [{ name: 'board', description: 'Open a board' }],
      peerArgCompletions: () => undefined,
    });
    const root = di.mount(makeContainer());

    typeAndTriggerInput(root, '/board sp');

    expect(root.querySelector('.ct-skill-dropdown')).toBeNull();
  });
});

describe('DispatchInput — interactive wait controls', () => {
  it('keeps both Send and Stop visible when sending is allowed during a stream', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      showStopBtn: true,
    });
    const root = di.mount(makeContainer());

    di.setStreaming(true, true);

    expect(root.querySelector('.ct-send-btn')?.classList.contains('ct-hidden')).toBe(false);
    expect(root.querySelector('.ct-stop-btn')?.classList.contains('ct-hidden')).toBe(false);
  });
});

describe('DispatchInput — placeholder', () => {
  it('updates the mounted textarea placeholder', () => {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      placeholder: 'Message Claude',
    });
    const root = di.mount(makeContainer());

    di.setPlaceholder('Message Codex');

    expect(root.querySelector('textarea')?.placeholder).toBe('Message Codex');
  });
});

describe('DispatchInput — failed dispatch recovery', () => {
  it('restores prompt and attachments when onSend rejects', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('Project not found: deleted'));
    const di = new DispatchInput({ app: makeApp(), onSend });
    const root = di.mount(makeContainer());
    di.setValue('Keep this prompt');
    di.setPendingAttachment('notes.txt\nimportant context');
    di.setPendingImages([{ name: 'mock.png', base64: 'abc', mediaType: 'image/png' }]);

    di.triggerSend();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    expect(di.getValue()).toBe('Keep this prompt');
    expect(di.getPendingAttachment()).toBe('notes.txt\nimportant context');
    expect(di.getPendingImages()).toEqual([{ name: 'mock.png', base64: 'abc', mediaType: 'image/png' }]);
    expect(root.querySelectorAll('.ct-paste-chip')).toHaveLength(2);
  });

  it('merges the failed payload with newer draft edits made while dispatch is pending', async () => {
    let rejectDispatch!: (error: Error) => void;
    const onSend = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectDispatch = reject;
    }));
    const di = new DispatchInput({ app: makeApp(), onSend });
    di.mount(makeContainer());
    di.setValue('Original prompt');
    di.setPendingAttachment('original.txt\noriginal context');
    di.setPendingImages([{ name: 'original.png', base64: 'old', mediaType: 'image/png' }]);

    di.triggerSend();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    di.setValue('New prompt typed while waiting');
    di.setPendingAttachment('new.txt\nnew context');
    di.setPendingImages([{ name: 'new.png', base64: 'new', mediaType: 'image/png' }]);
    rejectDispatch(new Error('Project not found: deleted'));

    await vi.waitFor(() => expect(di.getValue()).toContain('Original prompt'));
    expect(di.getValue()).toContain('New prompt typed while waiting');
    expect(di.getPendingAttachment()).toContain('original.txt\noriginal context');
    expect(di.getPendingAttachment()).toContain('new.txt\nnew context');
    expect(di.getPendingImages().map((image) => image.name)).toEqual(['original.png', 'new.png']);
  });
});


// jsdom has no CSS.escape (the popover uses it to restore focus after a re-render).
if (!(globalThis as any).CSS) (globalThis as any).CSS = { escape: (v: string) => v.replace(/([^\w-])/g, '\\$1') };

// ── Settings popover helpers (drill-down: root rows, then one level of options) ──
const popoverKey = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
/** Go to the named level (root first if already inside another one). */
function level(root: Element, id: string): void {
  root.querySelector<HTMLButtonElement>('.ct-sp-back')?.click();
  root.querySelector<HTMLButtonElement>(`[data-ct-key="row:${id}"]`)!.click();
}
/** An option of the current level, matched by the start of its label. */
const optionIn = (root: Element, label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('.ct-sp-option')).find((o) => o.querySelector('.ct-sp-label')!.textContent!.startsWith(label))!;

describe('DispatchInput — harness picker', () => {
  function mountPicker(onSend = vi.fn()) {
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: { initialHarness: 'claude' },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    const textarea = root.querySelector('textarea')!;
    const sendButton = root.querySelector<HTMLButtonElement>('.ct-send-btn')!;
    return { di, root, textarea, sendButton, onSend };
  }

  it('scopes the picker positioning class away from ordinary dispatch inputs', () => {
    const ordinary = new DispatchInput({ app: makeApp(), onSend: vi.fn() });
    const ordinaryRoot = ordinary.mount(makeContainer());
    const { root: pickerRoot } = mountPicker();

    expect(ordinaryRoot.classList.contains('ct-harness-picker-root')).toBe(false);
    expect(pickerRoot.classList.contains('ct-harness-picker-root')).toBe(true);
  });

  it('shows the initial harness and submits it with the payload', async () => {
    const { textarea, sendButton, onSend } = mountPicker();

    const { root } = { root: sendButton.closest('.ct-dispatch-root')! };
    expect(root.querySelector('.ct-settings-indicator')?.getAttribute('aria-label')).toContain('Claude');
    expect(root.querySelector('.ct-si-provider')?.getAttribute('data-glyph')).toBe('claude');
    expect(sendButton.textContent).not.toBe('');
    textarea.value = 'Do the task';
    sendButton.click();
    await Promise.resolve();

    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Do the task',
      agentHarness: 'claude',
    }));
  });

  it('the settings indicator opens a selector; choosing Codex changes selection without dispatching', async () => {
    const { root, textarea, sendButton, onSend } = mountPicker();

    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();

    level(root, 'harness');
    const codexOption = optionIn(root, 'Codex');
    expect(codexOption.getAttribute('role')).toBe('menuitemradio');
    expect(codexOption.querySelector('.ct-sp-icon')?.getAttribute('data-icon')).toBe('openai-blossom');
    codexOption.click();
    expect(root.querySelector('.ct-settings-popover')).toBeNull(); // picking a harness closes, as before
    expect(onSend).not.toHaveBeenCalled();
    expect(root.querySelector('.ct-settings-indicator')?.getAttribute('aria-label')).toContain('Codex');
    expect(root.querySelector('.ct-si-provider')?.getAttribute('data-glyph')).toBe('codex');

    textarea.value = 'Use Codex';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ agentHarness: 'codex' }));
  });

  it('opens from the indicator and closes on Escape', () => {
    const { root } = mountPicker();
    const btn = root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!;

    btn.click();
    expect(root.querySelector('[role="menu"]')).toBeTruthy();
    expect(btn.getAttribute('aria-expanded')).toBe('true');

    popoverKey(document.activeElement!, 'Escape');
    expect(root.querySelector('[role="menu"]')).toBeFalsy();
    expect(document.activeElement).toBe(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
  });

  it('lists Model, Permissions and Harness; no Run on without daemons or a set-up offer', () => {
    const { root } = mountPicker();
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    const rows = Array.from(root.querySelectorAll('.ct-sp-row')).map((r) => r.querySelector('.ct-sp-label')!.textContent);
    expect(rows).toEqual(['Permissions', 'Harness']); // no model source in this fixture
  });

  it('offers Model when a model source is given, and sends the chosen model and permission mode', async () => {
    const onSend = vi.fn();
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: { initialHarness: 'claude', getModelOptions: () => [{ label: 'Default', value: undefined }, { label: 'Opus', value: 'opus' }] },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    expect(root.querySelector('[data-ct-key="row:model"] .ct-sp-value')!.textContent).toBe('Default');
    level(root, 'model');
    optionIn(root, 'Opus').click();
    expect(root.querySelector('[data-ct-key="row:model"] .ct-sp-value')!.textContent).toBe('Opus');
    level(root, 'permissions');
    optionIn(root, 'Plan only').click();
    const textarea = root.querySelector('textarea')!;
    textarea.value = 'go';
    root.querySelector<HTMLButtonElement>('.ct-send-btn')!.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ model: 'opus', permissionMode: 'plan' }));
  });

  it('forgets the chosen model when the harness changes (models are per harness)', async () => {
    const onSend = vi.fn();
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: { initialHarness: 'claude', getModelOptions: () => [{ label: 'Default', value: undefined }, { label: 'Opus', value: 'opus' }] },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    const btn = root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!;
    btn.click();
    level(root, 'model');
    optionIn(root, 'Opus').click();
    level(root, 'harness');
    optionIn(root, 'Codex').click();
    root.querySelector('textarea')!.value = 'go';
    root.querySelector<HTMLButtonElement>('.ct-send-btn')!.click();
    await Promise.resolve();
    expect(onSend.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('keeps the send button a plain send: no right-click menu, no long-press', () => {
    const { root, sendButton } = mountPicker();
    sendButton.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(root.querySelector('[role="menu"]')).toBeFalsy();
  });
});

describe('DispatchInput — no local container run mode', () => {
  it('offers no "Run in" section and never sends harnessVmMode', async () => {
    const onSend = vi.fn();
    const di = new DispatchInput({ app: makeApp(), onSend, harnessPicker: { initialHarness: 'claude' } });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    const textarea = root.querySelector('textarea')!;
    const sendButton = root.querySelector<HTMLButtonElement>('.ct-send-btn')!;
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    expect(root.textContent).not.toContain('Run in');
    expect(root.querySelector('[data-ct-key="row:runon"]')).toBeNull();
    textarea.value = 'hello';
    sendButton.click();
    await Promise.resolve();
    expect(onSend.mock.calls[0][0]).not.toHaveProperty('harnessVmMode');
  });
});

describe('DispatchInput — set up the local daemon from the picker', () => {
  function mountOffer(available: boolean) {
    const onSetUp = vi.fn();
    const di = new DispatchInput({ app: makeApp(), onSend: vi.fn(), harnessPicker: { initialHarness: 'claude', localDaemonOffer: { available: () => available, onSetUp } } });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    const sendButton = root.querySelector<HTMLButtonElement>('.ct-send-btn')!;
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    return { root, onSetUp };
  }

  it('offers "This Mac (container) - set up" when the daemon can run here but is not set up, and opens its settings', () => {
    const { root, onSetUp } = mountOffer(true);
    level(root, 'runon');
    const item = optionIn(root, 'This Mac (container)');
    expect(item.textContent).toContain('set up');
    expect(item.getAttribute('role')).toBe('menuitem'); // an action, not a location
    item.click();
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.ct-settings-popover')).toBeNull();
  });

  it('shows nothing extra when it is already set up or cannot run on this machine', () => {
    const { root } = mountOffer(false);
    expect(root.querySelector('[data-ct-key="row:runon"]')).toBeNull();
    expect(root.textContent).not.toContain('Run on');
  });
});

describe('DispatchInput — Run on a remote daemon: vault folder suggestion', () => {
  const VAULT = '/Users/me/Documents/My Vault';
  const box = { id: 'box', name: 'my-server', url: 'wss://x', tokenSecretName: 'T', defaultCwdRoot: '/home/user/projects', vaultMapping: { remoteRoot: '/home/user/vault' } };
  const plain = { id: 'plain', name: 'plain-box', url: 'wss://y', tokenSecretName: 'U', defaultCwdRoot: '/srv/workspaces' };

  function mountRemote(state: { localCwd: string | undefined }, onSend = vi.fn()) {
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: {
        initialHarness: 'claude',
        getRemoteDaemons: () => [box, plain],
        getLocalCwd: () => state.localCwd,
        getVaultRoot: () => VAULT,
      },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    const textarea = root.querySelector('textarea')!;
    const sendButton = root.querySelector<HTMLButtonElement>('.ct-send-btn')!;
    return { root, textarea, sendButton, onSend };
  }
  const openMenu = (btn: HTMLElement) => btn.closest('.ct-dispatch-root')!.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
  const NAMES: Record<string, string> = { box: 'my-server', plain: 'plain-box' };
  const pick = (root: HTMLElement, id: string) => { level(root, 'runon'); optionIn(root, NAMES[id]).click(); };
  const folder = (root: HTMLElement) => root.querySelector<HTMLInputElement>('.ct-run-on-folder-input')!;
  const hint = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-testid="run-on-folder-hint"]')!;

  it('pre-fills the mapped vault folder (iCloud path with spaces) and says why', () => {
    const { root, sendButton } = mountRemote({ localCwd: `${VAULT}/Products/Agent Threads` });
    openMenu(sendButton);
    pick(root, 'box');
    expect(folder(root).value).toBe('/home/user/vault/Products/Agent Threads');
    expect(hint(root).classList.contains('is-hidden')).toBe(false);
    expect(hint(root).textContent).toContain('Same folder as in your vault');
  });

  it('shows the folder control below the daemon list inside Run on, and the row value follows the choice', () => {
    const { root, sendButton } = mountRemote({ localCwd: VAULT });
    openMenu(sendButton);
    expect(root.querySelector('[data-ct-key="row:runon"] .ct-sp-value')!.textContent).toBe('This computer');
    pick(root, 'box');
    const lastOption = Array.from(root.querySelectorAll('.ct-sp-option')).pop()!;
    const custom = root.querySelector('.ct-sp-custom')!;
    expect(lastOption.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(custom.querySelector('.ct-run-on-folder')).not.toBeNull();
    expect(optionIn(root, 'my-server').getAttribute('aria-checked')).toBe('true');
    root.querySelector<HTMLButtonElement>('.ct-sp-back')!.click();
    expect(root.querySelector('[data-ct-key="row:runon"] .ct-sp-value')!.textContent).toBe('my-server');
    // Back on "This computer": the popover closes and there is no folder control any more.
    level(root, 'runon');
    optionIn(root, 'This computer').click();
    expect(root.querySelector('.ct-settings-popover')).toBeNull();
  });

  it('Enter in the folder text field closes the popover; arrow keys there do not navigate the menu', () => {
    const { root, sendButton } = mountRemote({ localCwd: VAULT });
    openMenu(sendButton);
    pick(root, 'box');
    const input = folder(root);
    const before = document.activeElement;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    expect(root.querySelector('.ct-sp-back')).not.toBeNull(); // still in the Run on level
    expect(document.activeElement).toBe(before);
    // Escape in the field goes back a level (it must reach the popover), and a second one closes it.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(root.querySelector('.ct-sp-back')).toBeNull();
    expect(root.querySelector('.ct-settings-popover')).not.toBeNull();
    level(root, 'runon');
    folder(root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(root.querySelector('.ct-settings-popover')).toBeNull();
  });

  it('keeps the daemon default folder for a non-vault cwd, with no hint', () => {
    const { root, sendButton } = mountRemote({ localCwd: '/Users/me/projects/app' });
    openMenu(sendButton);
    pick(root, 'box');
    expect(folder(root).value).toBe('/home/user/projects');
    expect(hint(root).classList.contains('is-hidden')).toBe(true);
  });

  it('a daemon with no mapping keeps its default even for a vault cwd', () => {
    const { root, sendButton } = mountRemote({ localCwd: VAULT });
    openMenu(sendButton);
    pick(root, 'plain');
    expect(folder(root).value).toBe('/srv/workspaces');
  });

  it('typing replaces the suggestion, hides the hint, and is what gets sent', async () => {
    const { root, textarea, sendButton, onSend } = mountRemote({ localCwd: VAULT });
    openMenu(sendButton);
    pick(root, 'box');
    expect(folder(root).value).toBe('/home/user/vault');
    folder(root).value = '/home/user/vault/Elsewhere';
    folder(root).dispatchEvent(new Event('input', { bubbles: true }));
    expect(hint(root).classList.contains('is-hidden')).toBe(true);
    textarea.value = 'go';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ remote: { daemonId: 'box', cwd: '/home/user/vault/Elsewhere' } }));
  });

  it('re-suggests when the Project (local cwd) changed since the menu was last open, unless the user typed', () => {
    const state = { localCwd: `${VAULT}/Daily` as string | undefined };
    const { root, sendButton } = mountRemote(state);
    openMenu(sendButton);
    pick(root, 'box');
    expect(folder(root).value).toBe('/home/user/vault/Daily');
    sendButton.closest('.ct-dispatch-root')!.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click(); // dismiss the popover
    expect(root.querySelector('.ct-settings-popover')).toBeNull();
    state.localCwd = `${VAULT}/Products`;
    openMenu(sendButton);
    level(root, 'runon');
    expect(folder(root).value).toBe('/home/user/vault/Products');
  });
});


describe('DispatchInput — Run on a remote daemon: the daemon offers its own folders', () => {
  const VAULT = '/Users/me/Documents/My Vault';
  const projects = { path: '/home/user/projects', name: 'projects', readOnly: false, kind: 'folder' as const, isDefault: true };
  const notes = { path: '/home/user/notes', name: 'notes', readOnly: false, kind: 'vault' as const, isDefault: false };
  const tree: Record<string, string[]> = {
    '/home/user/projects': ['app', 'site'],
    '/home/user/projects/app': ['packages'],
    '/home/user/notes': ['Daily', 'Products'],
  };
  const box = { id: 'box', name: 'my-server', url: 'wss://x', tokenSecretName: 'T', vaultMapping: { remoteRoot: '/home/user/notes' } };
  const old = { id: 'old', name: 'old-server', url: 'wss://y', tokenSecretName: 'U', defaultCwdRoot: '/srv/workspaces' };

  function source(failFor: Record<string, 'unsupported' | 'error'> = {}) {
    return {
      workspaces: vi.fn(async (id: string) => {
        const fail = failFor[id];
        if (fail) return { ok: false as const, reason: fail, detail: fail === 'unsupported' ? 'This daemon is too old to list its folders.' : 'boom' };
        return { ok: true as const, value: [projects, notes] };
      }),
      subfolders: vi.fn(async (_id: string, path: string) => ({
        ok: true as const,
        value: { allowed: path in tree, entries: (tree[path] ?? []).map((name) => ({ name, path: `${path}/${name}` })), truncated: false },
      })),
    };
  }
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

  function mount(state: { localCwd: string | undefined }, src = source(), onSend = vi.fn()) {
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: {
        initialHarness: 'claude',
        getRemoteDaemons: () => [box, old],
        getLocalCwd: () => state.localCwd,
        getVaultRoot: () => VAULT,
        getFolderSource: () => src,
      },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    return { root, textarea: root.querySelector('textarea')!, sendButton: root.querySelector<HTMLButtonElement>('.ct-send-btn')!, onSend, src };
  }
  const openMenu = (btn: HTMLElement) => btn.closest('.ct-dispatch-root')!.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
  const NAMES: Record<string, string> = { box: 'my-server', old: 'old-server' };
  const pick = (root: HTMLElement, id: string) => { level(root, 'runon'); optionIn(root, NAMES[id]).click(); };
  const select = (root: HTMLElement) => root.querySelector<HTMLSelectElement>('.ct-run-on-folder-select')!;
  const hint = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-testid="run-on-folder-hint"]')!;

  it('shows the daemon\'s workspaces and preselects the mapped vault folder for a vault thread, no typing', async () => {
    const { root, sendButton } = mount({ localCwd: `${VAULT}/Products` });
    openMenu(sendButton);
    pick(root, 'box');
    await flush();
    const opts = Array.from(select(root).options).map((o) => o.value);
    expect(opts).toEqual(['/home/user/projects', '/home/user/notes', '/home/user/notes/Products', '__other__']);
    expect(select(root).value).toBe('/home/user/notes/Products');
    expect(root.querySelector('.ct-run-on-folder-input')).toBeNull();
    expect(hint(root).classList.contains('is-hidden')).toBe(false);
  });

  it('defaults to the daemon\'s advertised default workspace when nothing else applies, and sends it', async () => {
    const { root, textarea, sendButton, onSend } = mount({ localCwd: '/Users/me/projects/app' });
    openMenu(sendButton);
    pick(root, 'box');
    await flush();
    expect(select(root).value).toBe('/home/user/projects');
    expect(hint(root).classList.contains('is-hidden')).toBe(true);
    textarea.value = 'go';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ remote: { daemonId: 'box', cwd: '/home/user/projects' } }));
  });

  it('choosing another workspace from the dropdown is what gets sent', async () => {
    const { root, textarea, sendButton, onSend } = mount({ localCwd: undefined });
    openMenu(sendButton);
    pick(root, 'box');
    await flush();
    select(root).value = '/home/user/notes';
    select(root).dispatchEvent(new Event('change', { bubbles: true }));
    expect(select(root).value).toBe('/home/user/notes');
    textarea.value = 'go';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ remote: { daemonId: 'box', cwd: '/home/user/notes' } }));
  });

  it('Browse lists subfolders via the daemon, descends, goes up only inside a workspace, and uses the chosen folder', async () => {
    const { root, textarea, sendButton, onSend, src } = mount({ localCwd: undefined });
    openMenu(sendButton);
    pick(root, 'box');
    await flush();
    const panel = () => root.querySelector<HTMLElement>('[data-testid="run-on-browser"]')!;
    expect(panel().classList.contains('is-hidden')).toBe(true);
    root.querySelector<HTMLButtonElement>('.ct-run-on-browse-btn')!.click();
    await flush();
    expect(src.subfolders).toHaveBeenCalledWith('box', '/home/user/projects');
    const names = () => Array.from(root.querySelectorAll('.ct-run-on-browse-item')).map((e) => e.textContent);
    expect(names()).toEqual(['app', 'site']);
    expect(root.querySelector<HTMLButtonElement>('.ct-run-on-browse-up')!.disabled).toBe(true);
    root.querySelector<HTMLButtonElement>('.ct-run-on-browse-item[data-path="/home/user/projects/app"]')!.click();
    await flush();
    expect(names()).toEqual(['packages']);
    expect(root.querySelector<HTMLButtonElement>('.ct-run-on-browse-up')!.disabled).toBe(false);
    root.querySelector<HTMLButtonElement>('.ct-run-on-browse-item[data-path="/home/user/projects/app/packages"]')!.click();
    await flush();
    root.querySelector<HTMLButtonElement>('.ct-run-on-browse-use')!.click();
    await flush();
    expect(select(root).value).toBe('/home/user/projects/app/packages');
    textarea.value = 'go';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ remote: { daemonId: 'box', cwd: '/home/user/projects/app/packages' } }));
  });

  it('a daemon too old to list folders falls back to the text field with its default and a reason', async () => {
    const { root, sendButton } = mount({ localCwd: undefined }, source({ old: 'unsupported' }));
    openMenu(sendButton);
    pick(root, 'old');
    await flush();
    expect(select(root)).toBeNull();
    expect(root.querySelector<HTMLInputElement>('.ct-run-on-folder-input')!.value).toBe('/srv/workspaces');
    expect(root.querySelector('[data-testid="run-on-folder-note"]')!.textContent).toContain('too old');
  });

  it('"Other folder…" switches to typing', async () => {
    const { root, sendButton } = mount({ localCwd: undefined });
    openMenu(sendButton);
    pick(root, 'box');
    await flush();
    select(root).value = '__other__';
    select(root).dispatchEvent(new Event('change', { bubbles: true }));
    expect(root.querySelector('.ct-run-on-folder-input')).not.toBeNull();
    expect(select(root)).toBeNull();
  });
});

describe('DispatchInput — remote threads with any harness, gated on the daemon\'s capabilities', () => {
  const VAULT = '/Users/me/Vault';
  const modern = { id: 'modern', name: 'modern-box', url: 'wss://a', tokenSecretName: 'T', defaultCwdRoot: '/srv/workspaces' };
  const claudeOnly = { id: 'claude-only', name: 'lite-box', url: 'wss://b', tokenSecretName: 'U', defaultCwdRoot: '/srv/workspaces' };
  const old = { id: 'old', name: 'old-box', url: 'wss://c', tokenSecretName: 'V', defaultCwdRoot: '/srv/workspaces' };
  const fresh = { id: 'fresh', name: 'fresh-box', url: 'wss://d', tokenSecretName: 'W', defaultCwdRoot: '/srv/workspaces' };
  const CAPS: Record<string, string[] | undefined> = {
    modern: ['host.tools', 'harness.claude', 'harness.codex', 'harness.opencode', 'harness.codex.set_model'],
    'claude-only': ['host.tools', 'harness.claude', 'harness.claude.set_model'],
    old: ['host.tools', 'creds.push'], // advertises no harness.*: an older daemon
    fresh: undefined, // never reached
  };

  function mount(initialHarness: 'claude' | 'codex' | 'opencode', extra: { warm?: (id: string) => Promise<void>; caps?: typeof CAPS } = {}) {
    const onSend = vi.fn();
    const caps = extra.caps ?? CAPS;
    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: {
        initialHarness,
        getRemoteDaemons: () => [modern, claudeOnly, old, fresh],
        getLocalCwd: () => `${VAULT}/x`,
        getVaultRoot: () => VAULT,
        getDaemonCapabilities: (id) => caps[id],
        ...(extra.warm ? { warmDaemon: extra.warm } : {}),
      },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    return { root, onSend, textarea: root.querySelector('textarea')!, sendButton: root.querySelector<HTMLButtonElement>('.ct-send-btn')! };
  }
  const openMenu = (btn: HTMLElement) => btn.closest('.ct-dispatch-root')!.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
  const DAEMON_NAMES: Record<string, string> = { modern: 'modern-box', 'claude-only': 'lite-box', old: 'old-box', fresh: 'fresh-box' };
  const runOn = (root: HTMLElement, id: string) => { level(root, 'runon'); return optionIn(root, DAEMON_NAMES[id]); };
  const harness = (root: HTMLElement, h: string) => { level(root, 'harness'); return optionIn(root, h === 'opencode' ? 'OpenCode' : h[0].toUpperCase() + h.slice(1)); };

  it('offers Run on for Codex and OpenCode, not only Claude', () => {
    for (const h of ['claude', 'codex', 'opencode'] as const) {
      const { root, sendButton } = mount(h);
      openMenu(sendButton);
      expect(runOn(root, 'modern'), h).toBeTruthy();
    }
  });

  it('a Codex task on a daemon that offers Codex is sent as remote with the Codex harness', async () => {
    const { root, sendButton, textarea, onSend } = mount('codex');
    openMenu(sendButton);
    runOn(root, 'modern').click();
    textarea.value = 'go';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ agentHarness: 'codex', remote: { daemonId: 'modern', cwd: '/srv/workspaces' } }));
  });

  it('disables, with the reason, a daemon that does not offer the selected harness', () => {
    const { root, sendButton } = mount('codex');
    openMenu(sendButton);
    expect(runOn(root, 'modern').disabled).toBe(false);
    const co = runOn(root, 'claude-only');
    expect(co.disabled).toBe(true);
    expect(co.title).toContain('not set up for Codex');
    expect(co.title).toContain('offers: Claude');
    expect(co.textContent).toContain('\u2014 lite-box is not set up for Codex');
    co.click();
    expect(root.querySelector('.ct-run-on-folder')).toBeNull(); // nothing got selected
    root.querySelector<HTMLButtonElement>('.ct-sp-back')!.click();
    expect(root.querySelector('[data-ct-key="row:runon"] .ct-sp-value')!.textContent).toBe('This computer');
  });

  it('treats a daemon that advertises no harness.* as Claude only (older daemon)', () => {
    const codex = mount('codex');
    openMenu(codex.sendButton);
    expect(runOn(codex.root, 'old').disabled).toBe(true);
    expect(runOn(codex.root, 'old').title).toContain('older daemon that only runs Claude');
    const claude = mount('claude');
    openMenu(claude.sendButton);
    expect(runOn(claude.root, 'old').disabled).toBe(false);
  });

  it('does not block a daemon whose capabilities are not known yet, and learns them once it is reached', async () => {
    const caps: typeof CAPS = { ...CAPS };
    let release!: () => void;
    const warm = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const { root, sendButton } = mount('opencode', { caps, warm });
    openMenu(sendButton);
    expect(warm).toHaveBeenCalledWith('fresh');
    expect(warm).not.toHaveBeenCalledWith('modern'); // known already
    expect(runOn(root, 'fresh').disabled).toBe(false);
    caps.fresh = ['harness.claude'];
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(runOn(root, 'fresh').disabled).toBe(true);
    expect(runOn(root, 'fresh').title).toContain('not set up for OpenCode');
  });

  it('with a daemon selected, the harnesses it does not offer are disabled in the harness list', () => {
    const { root, sendButton } = mount('claude');
    openMenu(sendButton);
    runOn(root, 'claude-only').click();
    expect(harness(root, 'claude').disabled).toBe(false);
    expect(harness(root, 'codex').disabled).toBe(true);
    expect(harness(root, 'opencode').disabled).toBe(true);
    expect(harness(root, 'codex').title).toContain('lite-box is not set up for Codex');
    runOn(root, 'modern').click();
    expect(harness(root, 'codex').disabled).toBe(false);
    expect(harness(root, 'opencode').disabled).toBe(false);
  });

  it('refuses to send when the daemon stopped offering the harness after it was chosen, keeping the draft', async () => {
    const caps: typeof CAPS = { ...CAPS };
    const { root, sendButton, textarea, onSend } = mount('codex', { caps });
    openMenu(sendButton);
    runOn(root, 'modern').click();
    caps.modern = ['harness.claude']; // e.g. the daemon was replaced by one that only runs Claude
    textarea.value = 'keep me';
    sendButton.click();
    await Promise.resolve();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe('keep me');
  });
});


describe('DispatchInput — Run on the local daemon: Projects and mounted folders', () => {
  const local = { id: 'this-mac-container', name: 'This Mac (container)', url: 'ws://127.0.0.1:7433', tokenSecretName: 'T', managed: 'local-container' as const };
  const mounts = [
    { host: '/Users/me/Vault', guest: '/vault', readOnly: false },
    { host: '/Users/me/code/app', guest: '/work/app', readOnly: false },
  ];
  const workspaces = [
    { path: '/srv/workspaces', name: 'workspaces', readOnly: false, kind: 'folder' as const, isDefault: true },
    { path: '/vault', name: 'vault', readOnly: false, kind: 'vault' as const, isDefault: false },
    { path: '/work/app', name: 'app', readOnly: false, kind: 'folder' as const, isDefault: false },
  ];
  const projects = [{ name: 'App', cwd: '/Users/me/code/app' }, { name: 'Far', cwd: '/Users/me/far' }];
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

  function mountLocal(localCwd: string, shareFolder = vi.fn(async () => {})) {
    const di = new DispatchInput({
      app: makeApp(),
      onSend: vi.fn(),
      harnessPicker: {
        initialHarness: 'claude',
        getRemoteDaemons: () => [local],
        getLocalCwd: () => localCwd,
        getVaultRoot: () => '/Users/me/Vault',
        getFolderSource: () => ({ workspaces: async () => ({ ok: true as const, value: workspaces }), subfolders: vi.fn() }) as never,
        getMounts: (id) => (id === local.id ? mounts : undefined),
        getProjects: () => projects,
        shareFolder,
      },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    level(root, 'runon');
    optionIn(root, 'This Mac (container)').click();
    return { root, shareFolder };
  }

  it('lists folders by host name and pre-selects the selected Project\'s translated folder', async () => {
    const { root } = mountLocal('/Users/me/code/app');
    await flush();
    const select = root.querySelector<HTMLSelectElement>('.ct-run-on-folder-select')!;
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain('App - /work/app');
    expect(labels).toContain('vault - /vault');
    expect(select.value).toBe('/work/app');
    expect(root.querySelector('[data-testid="run-on-unshared"]')).toBeNull();
  });

  it('flags an unshared Project and shares it through the callback', async () => {
    const { root, shareFolder } = mountLocal('/Users/me/far');
    await flush();
    const note = root.querySelector<HTMLElement>('[data-testid="run-on-unshared"]')!;
    expect(note.textContent).toContain('Far is not shared');
    root.querySelector<HTMLButtonElement>('.ct-run-on-share-btn')!.click();
    await flush();
    expect(shareFolder).toHaveBeenCalledWith('/Users/me/far');
    expect(root.querySelector('.ct-run-on-share-btn')).toBeNull();
    expect(root.querySelector('[data-testid="run-on-unshared"]')!.textContent).toContain('is shared');
  });
});

describe('DispatchInput — Default Run on priority', () => {
  const boxA = { id: 'box-a', name: 'Homelab', url: 'wss://box-a.ts.net', tokenSecretName: 'tok-a', defaultCwdRoot: '/srv/a' };
  const boxB = { id: 'box-b', name: 'Cloud', url: 'wss://box-b.ts.net', tokenSecretName: 'tok-b', defaultCwdRoot: '/srv/b' };

  function mountPriority(opts: {
    priority?: string[];
    statuses?: Record<string, 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unreachable'>;
    localCwd?: () => string | undefined;
    mounts?: (id: string) => Array<{ host: string; guest: string; readOnly: boolean }> | undefined;
  }) {
    const statuses: Record<string, 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unreachable' | undefined> = {
      ...(opts.statuses ?? {}),
    };
    const listeners = new Set<(daemonId: string, state: { status: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unreachable' }) => void>();
    const warmDaemon = vi.fn(async () => {});
    const onSend = vi.fn();

    const di = new DispatchInput({
      app: makeApp(),
      onSend,
      harnessPicker: {
        initialHarness: 'claude',
        getRemoteDaemons: () => [boxA, boxB],
        getRunOnPriority: () => opts.priority,
        getDaemonStatus: (id) => statuses[id],
        subscribeDaemonState: (l) => {
          listeners.add(l as never);
          return () => listeners.delete(l as never);
        },
        warmDaemon,
        getLocalCwd: opts.localCwd,
        getMounts: opts.mounts,
      },
    });
    const container = makeContainer();
    document.body.appendChild(container);
    const root = di.mount(container);

    const setStatus = (id: string, status: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unreachable') => {
      statuses[id] = status;
      for (const l of [...listeners]) l(id, { status });
    };

    const send = (text: string) => {
      const textarea = root.querySelector<HTMLTextAreaElement>('textarea')!;
      textarea.value = text;
      root.querySelector<HTMLButtonElement>('.ct-send-btn')!.click();
    };

    return { di, root, onSend, warmDaemon, setStatus, send };
  }

  it('auto-selects highest-priority connected daemon and sends immediately with suggested cwd', () => {
    const { root, onSend, send } = mountPriority({
      priority: ['box-a', ':local'],
      statuses: { 'box-a': 'connected' },
    });
    expect(root.querySelector('.ct-si-location')?.getAttribute('data-glyph')).toBe('cloud');
    expect(root.querySelector('.ct-si-marker--connected')).not.toBeNull();
    send('hello remote');
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      text: 'hello remote',
      remote: { daemonId: 'box-a', cwd: '/srv/a' },
    }));
  });

  it('warms an unseen top-priority daemon, falls back live when unreachable, and promotes back when connected', () => {
    const { root, warmDaemon, setStatus, onSend, send } = mountPriority({
      priority: ['box-a', ':local'],
      statuses: {},
    });
    expect(warmDaemon).toHaveBeenCalledWith('box-a');
    expect(root.querySelector('.ct-si-location')?.getAttribute('data-glyph')).toBe('cloud');

    // Top daemon becomes unreachable -> falls back live to This computer
    setStatus('box-a', 'unreachable');
    expect(root.querySelector('.ct-si-location')?.getAttribute('data-glyph')).toBe('laptop');

    // Top daemon recovers -> promotes live back to Homelab
    setStatus('box-a', 'connected');
    expect(root.querySelector('.ct-si-location')?.getAttribute('data-glyph')).toBe('cloud');
    send('after promote');
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      remote: { daemonId: 'box-a', cwd: '/srv/a' },
    }));
  });

  it('keeps a manual override sticky across daemon reachability changes until resetRunOn()', async () => {
    const { di, root, setStatus, onSend, send } = mountPriority({
      priority: ['box-a', ':local'],
      statuses: { 'box-a': 'connected', 'box-b': 'connected' },
    });
    // Manually choose Cloud (box-b)
    root.querySelector<HTMLButtonElement>('.ct-settings-indicator')!.click();
    level(root, 'runon');
    optionIn(root, 'Cloud').click();

    // Daemon state changes should NOT override the manual pick
    setStatus('box-a', 'unreachable');
    setStatus('box-a', 'connected');
    send('pinned to cloud');
    await Promise.resolve();
    expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({
      remote: { daemonId: 'box-b', cwd: '/srv/b' },
    }));

    // resetRunOn() restores automatic priority selection
    di.resetRunOn();
    send('back to priority');
    await Promise.resolve();
    expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({
      remote: { daemonId: 'box-a', cwd: '/srv/a' },
    }));
  });

  it('updates suggested remote cwd via refreshRunOnCwd() when the project changes', () => {
    let cwd = '/Users/me/code/app1';
    const { di, onSend, send } = mountPriority({
      priority: ['box-a', ':local'],
      statuses: { 'box-a': 'connected' },
      localCwd: () => cwd,
      mounts: (id) => (id === 'box-a'
        ? [
            { host: '/Users/me/code/app1', guest: '/work/app1', readOnly: false },
            { host: '/Users/me/code/app2', guest: '/work/app2', readOnly: false },
          ]
        : undefined),
    });

    cwd = '/Users/me/code/app2';
    di.refreshRunOnCwd();
    send('in app2');
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      remote: { daemonId: 'box-a', cwd: '/work/app2' },
    }));
  });
});
