import { gateHarness, type HarnessGate } from './remote/harnessSupport';
import { AGENT_HARNESSES, agentHarnessLabel, type AgentHarness, type PluginSettings, type RemoteDaemonConfig } from './types';
import { connectionStatusToRemoteConnection, resolveDefaultRunOn, resolveRunOn, runOnSuffix, type RunOnRemote, type RunOnSelection } from './remote/runOn';
import type { ConnectionState, ConnectionStatus } from './remote/DaemonClient';
import { suggestRemoteCwd } from './remote/vaultMapping';
import type { RemoteFolderSource, FolderLoad } from './remote/folderSource';
import { buildLocalDaemonChoices, parentPath, pickDefaultWorkspace, workspaceContaining, workspaceForPath, workspaceLabel } from './remote/workspaceChoice';
import { hostToGuestPath, type PathMount } from './remote/mountPaths';
import type { WorkspaceInfo } from './protocol';
import { App, setIcon, setTooltip, Notice } from 'obsidian';
import type { ImageAttachment, ImageMediaType } from './types';
import { MAX_ATTACHMENT_BYTES } from './attachmentUtils';
import { SttController } from './stt';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { HARNESS_BRAND_ICONS } from './harnessBrandIcons';
import { describeComposerSettings, PERMISSION_MODE_OPTIONS } from './composerSettings';
import { ComposerSettingsPopover, type SettingsPopoverModel, type PopoverSetting } from './composerPopovers';
import { createGlyph } from './composerGlyphs';
import { ALL_DISABLED_MESSAGE, evaluateLaunch, isEverythingDisabled, type PolicyTarget, type ThreadExecutionPolicy } from './managedPolicy';

/** Appended to a menu item the administrator's policy removed. */
export const MANAGED_SUFFIX = 'managed by your administrator';

export interface DispatchPayload {
  text: string;
  images: ImageAttachment[];
  attachment: string | null;
  /** Harness selected by a kickoff picker, when that picker is enabled. */
  agentHarness?: AgentHarness;
  /** Model chosen in the settings popover (omitted = the default). */
  model?: string;
  /** Permission mode chosen in the settings popover (omitted = the global default). */
  permissionMode?: PluginSettings['permissionMode'];
  /** Run the thread on this remote daemon, in this folder on its machine (picked under "Run on"). */
  remote?: RunOnRemote;
}

export interface DispatchInputOptions {
  app: App;
  placeholder?: string;
  /**
   * Built-in slash commands to show before skill completions. Accepts a
   * static array or a resolver function — pass a function when the list can
   * change at runtime (e.g. it's derived from plugin settings) so the popup
   * reflects the latest value on every keystroke without re-mounting.
   */
  builtinCommands?: { name: string; description: string }[] | (() => { name: string; description: string }[]);
  subscribeCommands?: (listener: () => void) => () => void;
  /**
   * Argument completions per command name. When the input starts with
   * "/<command> " and the cursor is in the first argument word, the matching
   * options are offered in the same dropdown (e.g. /model → fable|opus|...).
   */
  argCompletions?: Record<string, { name: string; description: string }[]>;
  /**
   * Fallback resolver for argument completions of a peer-registered command
   * (one not present in the static argCompletions record above). Consulted
   * only when that record has no entry for the command name — a built-in
   * entry always wins, and a peer command name can never collide with a
   * built-in one per the registry's own reserved-name check.
   */
  peerArgCompletions?: (commandName: string) => readonly { name: string; description: string }[] | undefined;
  /** Called with the raw payload after the user submits */
  onSend: (payload: DispatchPayload) => Promise<void> | void;

  // ── New optional features ──────────────────────────────────────────────────
  /** Show a stop (■) button alongside send; toggle via setStreaming() */
  showStopBtn?: boolean;
  /** Called when the stop button is clicked or Escape is pressed while streaming */
  onStop?: () => void;
  /** Include "@this (currently open file)" as the first option in the file dropdown */
  showThisMention?: boolean;
  /** Show the thread context pill in the footer row; updated via setContext() */
  showContextChip?: boolean;
  /** Called when the thread context pill is clicked */
  onContextClick?: (e: MouseEvent) => void;
  /** Intercept pastes ≥500 chars as an attachment chip instead of inline text */
  captureLongPaste?: boolean;
  /** Called on every textarea keystroke */
  onInput?: () => void;
  /** Called when a chip is added or removed */
  onChipChange?: () => void;
  /** Slot for the caller to inject extra buttons into the footer actions area */
  appendFooterActions?: (container: HTMLElement) => void;
  /**
   * Slot for read-mostly status chips that sit between the CWD chip and the
   * footer action buttons. Kept separate from appendFooterActions so metadata
   * reads as part of the left-hand context group rather than the button cluster.
   */
  appendFooterMetadata?: (container: HTMLElement) => void;
  /**
   * When true, renders a compact single-row layout suitable for wider panels:
   *   [attach · mic]  [textarea (auto-grow)]  [send/stop]
   * No footer row is rendered in this mode.
   */
  inlineLayout?: boolean;
  /** Override the textarea CSS class (default: 'ct-agents-dispatch-input') */
  inputCls?: string;
  /** Minimum text length to allow sending when no attachment/images (default: 0) */
  minTextLength?: number;
  /** Text/symbol for the send button (default: '▶') */
  sendBtnText?: string;
  /** Title tooltip for the send button (default: 'Start task') */
  sendBtnTitle?: string;
  /** Turn the send button into a locally sticky kickoff harness picker. */
  harnessPicker?: {
    initialHarness: AgentHarness;
    /** Models offered for a harness; `value: undefined` is the default. Omit to hide the Model row. */
    getModelOptions?: (harness: AgentHarness) => Array<{ label: string; value: string | undefined }>;
    /** Configured default model for `harness` when no per-thread model is selected. */
    getDefaultModel?: (harness: AgentHarness) => string | undefined;
    /** Configured remote daemons; when non-empty the popover offers a "Run on" row. */
    getRemoteDaemons?: () => RemoteDaemonConfig[];
    /**
     * `welcome.capabilities` of a daemon as last seen, or undefined while it has not been reached. The menu uses them
     * to disable a harness a selected daemon does not offer (no `harness.*` capability at all = an older daemon = Claude only).
     */
    getDaemonCapabilities?: (daemonId: string) => string[] | undefined;
    /** Why `harness` cannot run on THIS computer (its CLI is not installed), or undefined. Only consulted when running locally. */
    getLocalUnavailable?: (harness: AgentHarness) => string | undefined;
    /** Connect to a daemon so its capabilities become known; resolves when they are, or when it gives up. */
    warmDaemon?: (daemonId: string) => Promise<void>;
    /**
     * The managed local daemon ("This Mac (container)") can run here but is not set up: the "Run on" section then
     * offers a set-up entry that opens its settings.
     */
    localDaemonOffer?: { available: () => boolean; onSetUp: () => void };
    /**
     * Where a thread started now would run on this computer (the selected Project's folder, else
     * the default folder), and this vault's root. With a daemon's vault mapping they pre-fill the
     * remote folder: a vault folder maps to the same folder in the daemon's vault mirror.
     */
    getLocalCwd?: () => string | undefined;
    getVaultRoot?: () => string | undefined;
    /**
     * Where to ask a daemon which folders it offers (and what is inside them). With it the "Run on"
     * folder is a dropdown plus Browse instead of a text field; without it, or when a daemon is too
     * old to answer, the text field is used.
     */
    getFolderSource?: () => RemoteFolderSource | undefined;
    /**
     * Managed `threadExecution` policy (docs/managed-policy.md), ADVISORY: used to disable targets and harnesses the
     * administrator removed and to say so. `get` returns the last snapshot; `targetOf` classifies a daemon (undefined =
     * this computer). The real enforcement is in ThreadManager.sendMessage and dispatchNewThread.
     */
    managedPolicy?: { get: () => ThreadExecutionPolicy | undefined; targetOf: (daemonId: string | undefined) => PolicyTarget };
    /**
     * The bind mounts (Mac folder -> path inside the daemon) of the managed local daemon, or undefined for any other
     * daemon. When it returns mounts the folder list is named for the Mac's folders and the selected Project's
     * folder is pre-selected, translated to the daemon's path.
     */
    getMounts?: (daemonId: string) => PathMount[] | undefined;
    /** Projects with their Mac working folder, to list them for the local daemon and flag the ones it cannot see. */
    getProjects?: () => Array<{ name: string; cwd: string }>;
    /** Share a Mac folder with the local daemon (adds it to the shared folders). Applies when the daemon is next updated. */
    shareFolder?: (hostPath: string) => Promise<void>;
    /** Ordered priority list of default Run-on targets (`':local'` or daemon IDs); `undefined` = legacy default. */
    getRunOnPriority?: () => readonly string[] | undefined;
    /** Current connection status of a daemon, or `undefined` if not yet connected. */
    getDaemonStatus?: (daemonId: string) => ConnectionStatus | undefined;
    /** Subscribe to daemon connection state changes; returns an unsubscribe function. */
    subscribeDaemonState?: (listener: (daemonId: string, state: ConnectionState) => void) => () => void;
    /** Whether running on mobile (excludes `':local'` from automatic fallback). */
    isMobile?: boolean;
  };
  /**
   * Called on every keydown/keyup to retrieve the current push-to-talk hotkey
   * string (e.g. "Alt+Space"). When provided, hold-to-record PTT is enabled.
   * Reading from settings on each event means hotkey changes take effect
   * immediately without re-mounting the component.
   */
  getPttKey?: () => string;
  /**
   * Extra directories to scan for skills in addition to ~/.claude/skills/.
   * Pass the skills directories from configured plugin sources and the vault
   * skills root so they appear in the /command autocomplete immediately
   * (before the session fires commands_changed).
   */
  extraSkillDirs?: ExtraSkillDir[];
}

/** A directory of skill subdirectories, plus how its skills are namespaced as slash commands. */
export interface ExtraSkillDir {
  /** Directory containing one subdirectory per skill. */
  dir: string;
  /**
   * Shared namespace prefix for every skill in `dir`, e.g. `vault` → `/vault:foo`.
   * Omit for directories whose skills are registered as one local plugin each,
   * which the SDK names after the skill itself → `/foo:foo`.
   *
   * Getting this right matters: the names shown before the first session must
   * match the ones `commands_changed` reports afterwards, or autocomplete
   * offers a command string that does not resolve.
   */
  prefix?: string;
}

const OTHER_FOLDER = '__other__';

export class DispatchInput {
  private app: App;
  private options: DispatchInputOptions;

  private rootEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private inputRow!: HTMLElement;
  private pasteChipsEl!: HTMLElement;
  private hiddenFileInput!: HTMLInputElement;

  private sendBtn!: HTMLButtonElement;
  /** Quiet-Rail settings indicator (harness picker mode); opens the harness / Run-on menu. */
  private settingsBtn: HTMLButtonElement | null = null;
  private stopBtn: HTMLButtonElement | null = null;
  private contextChipNameEl: HTMLElement | null = null;
  private contextChipEl: HTMLElement | null = null;

  private pendingImages: ImageAttachment[] = [];
  private pendingAttachment: string | null = null;

  // @mention dropdown
  private fileDropdown: HTMLElement | null = null;
  private fileDropdownItems: { path: string; basename: string; isThis?: boolean }[] = [];
  private fileDropdownIndex = 0;

  // /slash dropdown
  private skills: { name: string; description: string }[] = [];
  private skillDropdown: HTMLElement | null = null;
  private unsubscribeCommands?: () => void;
  private skillDropdownItems: { name: string; description: string }[] = [];
  private skillDropdownIndex = 0;
  // 'command' completes the /command word itself; 'arg' completes its first argument
  private skillDropdownMode: 'command' | 'arg' = 'command';

  // Active built-in command rendered as a pill before the textarea (e.g. /goal).
  // The command text is removed from the textarea and re-assembled on send.
  private pendingCommand: string | null = null;
  private commandPillEl: HTMLElement | null = null;

  private sttController: SttController | null = null;
  private dispatching = false;
  private managedNoteEl: HTMLElement | null = null;
  private selectedHarness: AgentHarness | null = null;
  /** Sticky "Run on" choice: this computer (undefined) or a remote daemon plus a folder on it. */
  private selectedRunOn: RunOnSelection = {};
  /** The user typed in the remote folder field, so the suggestion no longer overwrites it. */
  private runOnCwdEdited = false;
  /** The user explicitly picked a Run-on target, pinning it against automatic priority updates. */
  private runOnUserOverride = false;
  private unsubscribeDaemonState?: () => void;
  private destroyed = false;
  /** Workspaces each daemon advertised, loaded when the menu opens (cleared on every open). */
  private runOnFolders = new Map<string, FolderLoad<WorkspaceInfo[]>>();
  private runOnLoadToken = 0;
  private selectedModel: string | undefined;
  private selectedPermission: PluginSettings['permissionMode'] | undefined;
  private settingsPopover: ComposerSettingsPopover | null = null;
  /** Where the Run-on folder control is rendered while the popover shows it. */
  private runOnFolderHost: HTMLElement | null = null;

  constructor(options: DispatchInputOptions) {
    this.app = options.app;
    this.options = options;
    this.loadSkills();
  }

  /**
   * Build the dispatch UI inside `parent` and return the root element.
   * The root element has class `ct-dispatch-root`.
   */
  mount(parent: HTMLElement): HTMLElement {
    this.rootEl = parent.createDiv('ct-dispatch-root');

    // Paste chips strip — hidden until attachments are added
    this.pasteChipsEl = this.rootEl.createDiv('ct-paste-chips ct-dispatch-chips ct-hidden');

    // Input row: textarea + action buttons
    const isInline = !!this.options.inlineLayout;
    this.inputRow = this.rootEl.createDiv(isInline ? 'ct-dispatch-inline-row' : 'ct-agents-dispatch-row');

    // In inline mode, action buttons sit to the LEFT of the textarea (created first so they appear left)
    const leftActionsEl = isInline ? this.inputRow.createDiv('ct-dispatch-left-actions') : null;

    this.inputEl = this.inputRow.createEl('textarea', {
      cls: this.options.inputCls ?? 'ct-agents-dispatch-input',
      attr: {
        placeholder: this.options.placeholder ?? 'Dispatch a task',
        rows: '1',
      },
    });

    const inputActions = this.inputRow.createDiv('ct-input-actions');

    const sendBtn = inputActions.createEl('button', {
      cls: 'ct-send-btn ct-agents-dispatch-btn',
      text: this.options.sendBtnText ?? '▶',
      attr: { title: this.options.sendBtnTitle ?? 'Start task' },
    });
    this.sendBtn = sendBtn;
    this.selectedHarness = this.options.harnessPicker?.initialHarness ?? null;
        sendBtn.addEventListener('click', () => {
      this.send();
    });

    // Optional stop button (shown/hidden via setStreaming())
    if (this.options.showStopBtn) {
      this.stopBtn = inputActions.createEl('button', {
        cls: 'ct-stop-btn ct-hidden',
        text: '■',
        attr: { title: 'Stop' },
      });
      this.stopBtn.addEventListener('click', () => this.options.onStop?.());
    }

    // Build attach button (appended into footer or inputActions below)
    const attachBtn = document.createElement('button');
    attachBtn.className = 'ct-more-btn ct-agents-dispatch-attach-btn';
    attachBtn.title = 'Attach file';
    setIcon(attachBtn, 'paperclip');

    // Hidden file picker triggered by attachBtn
    this.hiddenFileInput = document.createElement('input');
    this.hiddenFileInput.type = 'file';
    this.hiddenFileInput.accept = '*';
    this.hiddenFileInput.multiple = true;
    this.hiddenFileInput.style.display = 'none';
    this.hiddenFileInput.addEventListener('change', () => {
      for (const f of Array.from(this.hiddenFileInput.files ?? [])) {
        if (f.type.startsWith('image/')) {
          this.addImageAttachment(f);
        } else {
          this.addFileAsTextAttachment(f);
        }
      }
      this.hiddenFileInput.value = '';
    });
    this.inputRow.appendChild(this.hiddenFileInput);
    attachBtn.addEventListener('click', () => this.hiddenFileInput.click());

    // Mic button for speech-to-text
    this.sttController = new SttController(this.app);
    const micBtn = this.sttController.createMicButton(this.inputEl);
    if (this.options.getPttKey) {
      this.sttController.attachPttToTextarea(this.inputEl, this.options.getPttKey);
    }

    if (isInline) {
      // ── Inline layout: attach + mic sit LEFT of the textarea ─────────────
      this.contextChipNameEl = null;
      this.contextChipEl = null;
      leftActionsEl!.appendChild(attachBtn);
      leftActionsEl!.appendChild(micBtn);
    } else {
      // ── Column layout: footer row or fallback to input-actions column ────
      const needsFooter = !!(this.options.showContextChip || this.options.harnessPicker || this.options.appendFooterActions || this.options.appendFooterMetadata);
      if (needsFooter) {
        const inputFooter = this.rootEl.createDiv('ct-input-footer');

        if (this.options.showContextChip) {
          const contextChipEl = inputFooter.createEl('button', {
            cls: 'ct-footer-context',
            attr: { type: 'button', 'aria-haspopup': 'menu' },
          });
          const contextIcon = contextChipEl.createSpan('ct-footer-context-icon');
          setIcon(contextIcon, 'folder');
          this.contextChipNameEl = contextChipEl.createSpan({ cls: 'ct-footer-context-name' });
          const contextChevron = contextChipEl.createSpan('ct-footer-context-chevron');
          setIcon(contextChevron, 'chevron-up');
          this.contextChipEl = contextChipEl;
          if (this.options.onContextClick) {
            contextChipEl.addEventListener('click', (e) => this.options.onContextClick!(e));
          }
        } else {
          this.contextChipNameEl = null;
          this.contextChipEl = null;
        }

        if (this.options.appendFooterMetadata) {
          const footerMetaEl = inputFooter.createDiv('ct-input-footer-meta');
          this.options.appendFooterMetadata(footerMetaEl);
        }

        const footerActionsEl = inputFooter.createDiv('ct-input-footer-actions');
        this.options.appendFooterActions?.(footerActionsEl);
        // Same order as an existing thread: settings indicator, then attach, then mic.
        if (this.selectedHarness) {
          this.configureHarnessPicker(footerActionsEl);
          this.alignHarnessWithPolicy();
          this.renderManagedNote();
        }
        // Attach + mic live in the footer bottom row (keeps input area compact)
        footerActionsEl.appendChild(attachBtn);
        footerActionsEl.appendChild(micBtn);
      } else {
        this.contextChipNameEl = null;
        this.contextChipEl = null;
        // No footer — fall back to putting attach + mic in the input actions column
        inputActions.appendChild(attachBtn);
        inputActions.appendChild(micBtn);
      }
    }

    // Keyboard handlers
    this.inputEl.addEventListener('keydown', (e) => this.onKeyDown(e));
    this.inputEl.addEventListener('input', () => this.onInput());
    this.inputEl.addEventListener('blur', () => {
      // Delay so mousedown on a dropdown item fires before blur hides it
      setTimeout(() => {
        this.hideFileDropdown();
        this.hideSkillDropdown();
      }, 150);
    });

    // Paste: capture image files and (optionally) long text from clipboard
    this.inputEl.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      const imageFiles = files.filter(f => f.type.startsWith('image/'));
      if (imageFiles.length > 0) {
        e.preventDefault();
        imageFiles.forEach(f => this.addImageAttachment(f));
        return;
      }
      if (this.options.captureLongPaste) {
        const plainText = e.clipboardData?.getData('text/plain') ?? '';
        if (plainText.length >= 500) {
          e.preventDefault();
          this.setPendingAttachment(plainText);
          this.options.onChipChange?.();
          return;
        }
      }
    });

    // Drag-and-drop onto the root element
    this.rootEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.rootEl.addClass('ct-drag-over');
    });
    this.rootEl.addEventListener('dragleave', (e) => {
      if (!this.rootEl.contains(e.relatedTarget as Node | null)) {
        this.rootEl.removeClass('ct-drag-over');
      }
    });
    this.rootEl.addEventListener('drop', (e) => {
      e.preventDefault();
      this.rootEl.removeClass('ct-drag-over');
      const files = Array.from(e.dataTransfer?.files ?? []);
      for (const file of files) {
        if (file.type.startsWith('image/')) {
          this.addImageAttachment(file);
        } else {
          this.addFileAsTextAttachment(file);
        }
      }
    });

    this.unsubscribeCommands = this.options.subscribeCommands?.(() => this.refreshCommands());
    return this.rootEl;
  }

  /** Resolves the current builtin command list, whether static or a function. */
  private getBuiltinCommands(): { name: string; description: string }[] {
    const bc = this.options.builtinCommands;
    if (!bc) return [];
    return typeof bc === 'function' ? bc() : bc;
  }

  focus(): void { this.inputEl?.focus(); }

  /** Resize the textarea to fit its content (used in inline layout). */
  private autoGrow(): void {
    if (!this.inputEl) return;
    this.inputEl.style.height = 'auto';
    this.inputEl.style.height = `${this.inputEl.scrollHeight}px`;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeCommands?.();
    this.unsubscribeCommands = undefined;
    this.unsubscribeDaemonState?.();
    this.unsubscribeDaemonState = undefined;
    this.settingsPopover?.close();
    this.sttController?.destroy();
    this.hideFileDropdown();
    this.hideSkillDropdown();
  }

  // ── Public getters / setters ──────────────────────────────────────────────

  /** Full logical value, including any active command pill. */
  getValue(): string {
    const raw = this.inputEl?.value ?? '';
    return this.pendingCommand ? `/${this.pendingCommand} ${raw}` : raw;
  }

  setValue(v: string): void {
    if (!this.inputEl) return;
    this.removeCommandPill();
    this.inputEl.value = v;
    // Re-pill a restored draft that starts with a built-in command
    this.maybeConvertCommandPill();
  }

  /**
   * Set the draft, then focus with the caret parked at the end.
   *
   * Plain `focus()` on a textarea restores the previous selection (usually
   * offset 0), which would drop the caret *before* a seeded `@[[doc]]` mention.
   * Used by "Chat about this document" so the user types straight after it.
   */
  setValueAndFocus(v: string): void {
    if (!this.inputEl) return;
    this.setValue(v);
    this.autoGrow();
    this.inputEl.focus();
    const end = this.inputEl.value.length;
    this.inputEl.setSelectionRange(end, end);
  }

  setPlaceholder(placeholder: string): void {
    if (!this.inputEl) return;
    this.inputEl.placeholder = placeholder;
  }

  setStreaming(v: boolean, allowSend = false): void {
    if (!this.options.showStopBtn) return;
    if (v) {
      this.sendBtn.toggleClass('ct-hidden', !allowSend);
      this.stopBtn?.removeClass('ct-hidden');
    } else {
      this.sendBtn.removeClass('ct-hidden');
      this.stopBtn?.addClass('ct-hidden');
      this.inputEl?.focus();
    }
  }

  setContext(displayText: string, tooltip: string): void {
    if (!this.contextChipNameEl || !this.contextChipEl) return;
    this.contextChipNameEl.textContent = displayText;
    setTooltip(this.contextChipEl, tooltip);
  }

  getPendingAttachment(): string | null { return this.pendingAttachment; }

  setPendingAttachment(v: string | null): void {
    this.pendingAttachment = v;
    this.renderChips();
  }

  getPendingImages(): ImageAttachment[] { return this.pendingImages.slice(); }

  setPendingImages(imgs: ImageAttachment[]): void {
    this.pendingImages = [...imgs];
    this.renderChips();
  }

  clearAttachments(): void {
    this.pendingAttachment = null;
    this.pendingImages = [];
    this.renderChips();
  }

  triggerSend(): void { this.send(); }

  // ── Send ─────────────────────────────────────────────────────────────────

  private async send(): Promise<void> {
    if (this.dispatching) return;
    const raw = this.inputEl.value.trim();
    const text = this.pendingCommand ? `/${this.pendingCommand}${raw ? ' ' + raw : ''}` : raw;
    const attachment = this.pendingAttachment;
    const images = this.pendingImages.slice();
    if (!text && !attachment && images.length === 0) return;

    // Resolved before anything is cleared: a bad remote folder must leave the draft where it is.
    const runOn = resolveRunOn(this.effectiveRunOn(), this.remoteDaemons());
    if (!runOn.ok) {
      new Notice(runOn.reason);
      return;
    }
    // Managed policy (advisory here; ThreadManager re-checks fresh): refuse with the administrator's wording and keep the draft.
    if (this.selectedHarness) {
      const picker = this.options.harnessPicker?.managedPolicy;
      const decision = picker ? evaluateLaunch(picker.get(), picker.targetOf(runOn.remote?.daemonId), this.selectedHarness) : undefined;
      if (decision && !decision.allowed) {
        new Notice(decision.message);
        return;
      }
    }
    // The menu already disables a harness the daemon does not offer; this catches a daemon that changed since
    // (an older daemon after a reconnect) so the failure is a clear message here, not a refusal at session.open.
    if (runOn.remote && this.selectedHarness) {
      const daemon = this.remoteDaemons().find((d) => d.id === runOn.remote!.daemonId);
      const gate = daemon ? this.gateHarnessOn(this.selectedHarness, daemon) : { ok: true as const };
      if (!gate.ok) {
        new Notice(gate.reason);
        return;
      }
    }

    this.dispatching = true;
    this.inputEl.value = '';
    this.removeCommandPill();
    this.autoGrow();
    this.pendingAttachment = null;
    this.pendingImages = [];
    this.renderChips();

    try {
      await this.options.onSend({
        text,
        images,
        attachment,
        ...(this.selectedHarness ? { agentHarness: this.selectedHarness } : {}),
        ...(this.selectedModel ? { model: this.selectedModel } : {}),
        ...(this.selectedPermission ? { permissionMode: this.selectedPermission } : {}),
        ...(runOn.remote ? { remote: runOn.remote } : {}),
      });
    } catch (err) {
      // Dispatch can fail after selection state changes (for example, a
      // Project is deleted in another view). Merge the failed payload back
      // into anything the user typed or attached while the async dispatch was
      // pending so neither version of the draft is lost.
      this.restoreFailedDraft(text, images, attachment);
      const message = err instanceof Error ? err.message : String(err);
      new Notice(`Could not dispatch: ${message}`);
    } finally {
      this.dispatching = false;
    }
  }

  // ── Kickoff harness picker ───────────────────────────────────────────────

  /** Restore a failed submission without overwriting a draft typed while it ran. */
  restoreFailedDraft(text: string, images: ImageAttachment[], attachment: string | null): void {
    const newerText = this.getValue().trim();
    this.setValue([text, newerText].filter(Boolean).join('\n\n'));
    const parts = [attachment, this.pendingAttachment].filter((part): part is string => !!part);
    this.pendingAttachment = parts.length ? parts.join('\n\n') : null;
    this.pendingImages = [...images, ...this.pendingImages];
    this.autoGrow();
    this.renderChips();
  }

  private configureHarnessPicker(footerActionsEl: HTMLElement): void {
    this.rootEl.addClass('ct-harness-picker-root');
    // Same indicator button as an existing thread's composer; the send button stays a plain send button.
    this.settingsBtn = footerActionsEl.createEl('button', {
      cls: 'ct-more-btn ct-settings-indicator',
      attr: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    });
    this.settingsBtn.addEventListener('click', () => {
      if (this.settingsPopover?.isOpen) this.settingsPopover.close(true);
      else this.openSettingsPopover();
    });
    this.applyDefaultRunOn();
    this.unsubscribeDaemonState?.();
    this.unsubscribeDaemonState = this.options.harnessPicker?.subscribeDaemonState?.((daemonId) => {
      if (this.destroyed) return;
      if (!this.runOnUserOverride) {
        this.applyDefaultRunOn();
      }
      if (this.selectedRunOn.daemonId === daemonId) {
        this.renderHarnessIdentity();
        if (this.settingsPopover?.isOpen) this.settingsPopover.refresh();
      }
    });
    this.renderHarnessIdentity();
  }

  /** Recompute the automatic Run-on default from priority + reachability unless the user overrode it. */
  private applyDefaultRunOn(): void {
    if (this.runOnUserOverride) return;
    const picker = this.options.harnessPicker;
    if (!picker) return;
    const daemons = this.remoteDaemons();
    const resolution = resolveDefaultRunOn({
      priority: picker.getRunOnPriority?.(),
      daemons,
      getStatus: (id) => picker.getDaemonStatus?.(id),
      isAllowed: (daemonId) => {
        if (this.selectedHarness) {
          if (this.managedReason(daemonId, this.selectedHarness)) return false;
          if (daemonId) {
            const daemon = daemons.find((d) => d.id === daemonId);
            if (daemon && !this.gateHarnessOn(this.selectedHarness, daemon).ok) return false;
          }
        }
        return true;
      },
      isMobile: picker.isMobile,
    });

    for (const id of resolution.pendingDaemonIds) {
      const status = picker.getDaemonStatus?.(id);
      if (status === undefined || status === 'idle') {
        void picker.warmDaemon?.(id).then(() => {
          if (!this.destroyed) this.applyDefaultRunOn();
        });
      }
    }

    if (resolution.daemonId !== this.selectedRunOn.daemonId) {
      if (resolution.daemonId) {
        const daemon = daemons.find((d) => d.id === resolution.daemonId);
        const cwd = this.runOnCwdEdited && this.selectedRunOn.cwd !== undefined
          ? this.selectedRunOn.cwd
          : (daemon ? this.suggestedRemoteCwd(daemon).cwd : '');
        this.selectedRunOn = { daemonId: resolution.daemonId, cwd };
      } else {
        this.selectedRunOn = {};
      }
      this.alignHarnessWithPolicy();
      this.renderHarnessIdentity();
      if (this.settingsPopover?.isOpen) this.settingsPopover.refresh();
    }
  }

  /** Clear any manual Run-on override and re-apply the configured priority default. */
  public resetRunOn(): void {
    this.runOnUserOverride = false;
    this.runOnCwdEdited = false;
    this.applyDefaultRunOn();
    this.refreshRunOnCwd();
  }

  /** Recompute the suggested remote folder for the active daemon when the user has not edited it. */
  public refreshRunOnCwd(): void {
    if (this.runOnCwdEdited) return;
    const selected = this.activeDaemon();
    if (!selected) return;
    this.selectedRunOn = { daemonId: selected.id, cwd: this.suggestedRemoteCwd(selected).cwd };
  }

  private renderHarnessIdentity(): void {
    const btn = this.settingsBtn;
    if (!btn || !this.selectedHarness) return;
    const runOn = this.effectiveRunOn();
    const active = runOn.daemonId ? this.remoteDaemons().find((d) => d.id === runOn.daemonId) : undefined;
    const d = describeComposerSettings({
      harness: this.selectedHarness,
      model: this.selectedModel ?? this.options.harnessPicker?.getDefaultModel?.(this.selectedHarness),
      activeModel: undefined,
      remote: runOn.daemonId
        ? {
            daemonName: active?.name ?? runOn.daemonId,
            connection: connectionStatusToRemoteConnection(this.options.harnessPicker?.getDaemonStatus?.(runOn.daemonId)),
          }
        : undefined,
    });
    btn.empty();
    const body = btn.createSpan('ct-si-body');
    const model = body.createSpan({ cls: 'ct-si-glyph ct-si-model', attr: { 'data-tier': d.model.tier, 'data-glyph': d.model.glyph } });
    model.appendChild(createGlyph(d.model.glyph));
    const provider = body.createSpan({ cls: 'ct-si-glyph ct-si-provider', attr: { 'data-glyph': d.provider.glyph } });
    provider.appendChild(createGlyph(d.provider.glyph));
    const location = body.createSpan({ cls: 'ct-si-glyph ct-si-location', attr: { 'data-glyph': d.location.glyph } });
    location.appendChild(createGlyph(d.location.glyph));
    if (d.location.marker) {
      location.createSpan({
        cls: `ct-si-marker ct-si-marker--${d.location.marker}`,
        text: d.location.marker === 'unreachable' ? '!' : '',
      });
    }
    const chevron = body.createSpan('ct-si-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    setIcon(chevron, 'chevron-up');
    const label = `New conversation settings: ${agentHarnessLabel(this.selectedHarness)}${runOnSuffix(runOn, this.remoteDaemons())}. Click to change agent or where it runs`;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', this.settingsPopover?.isOpen ? 'true' : 'false');
    btn.title = label;
  }

  /** Default remote folder for `daemon`: its mapped vault folder when we are in the vault, else its default folder. */
  private suggestedRemoteCwd(daemon: RemoteDaemonConfig): { cwd: string; fromVault: boolean } {
    const picker = this.options.harnessPicker;
    const localCwd = picker?.getLocalCwd?.();
    // The managed local daemon: the folder is the same one, seen through the bind mounts.
    const mounts = picker?.getMounts?.(daemon.id);
    if (mounts && localCwd) {
      const guest = hostToGuestPath(mounts, localCwd);
      if (guest !== undefined) return { cwd: guest, fromVault: false };
    }
    return suggestRemoteCwd(daemon, localCwd, picker?.getVaultRoot?.());
  }

  private remoteDaemons(): RemoteDaemonConfig[] {
    return this.options.harnessPicker?.getRemoteDaemons?.() ?? [];
  }

  /** The Run-on choice that applies. Any harness can run remotely; whether the daemon offers it is checked by {@link gateHarnessOn}. */
  private effectiveRunOn(): RunOnSelection {
    if (!this.selectedRunOn.daemonId) return {};
    if (!this.runOnCwdEdited && !this.selectedRunOn.cwd) {
      const daemon = this.activeDaemon();
      if (daemon) return { daemonId: daemon.id, cwd: this.suggestedRemoteCwd(daemon).cwd };
    }
    return this.selectedRunOn;
  }

  /** Can `daemon` host `harness`, going by what it advertised? Unknown capabilities do not block. */
  private gateHarnessOn(harness: AgentHarness, daemon: RemoteDaemonConfig): HarnessGate {
    return gateHarness(harness, this.options.harnessPicker?.getDaemonCapabilities?.(daemon.id), daemon.name);
  }

  private activeDaemon(): RemoteDaemonConfig | undefined {
    return this.remoteDaemons().find((d) => d.id === this.selectedRunOn.daemonId);
  }

  /** Why `harness` cannot run on the selected daemon, if it cannot. */
  private harnessGateReason(harness: AgentHarness): string | undefined {
    const managed = this.managedReason(this.selectedRunOn.daemonId, harness);
    if (managed) return managed;
    const selected = this.activeDaemon();
    if (!selected) return this.options.harnessPicker?.getLocalUnavailable?.(harness);
    const gate = this.gateHarnessOn(harness, selected);
    return gate.ok ? undefined : gate.reason;
  }

  private managedPolicy(): ThreadExecutionPolicy | undefined {
    return this.options.harnessPicker?.managedPolicy?.get();
  }

  /** Why the administrator's policy forbids `harness` on the daemon (undefined = this computer), or undefined. */
  private managedReason(daemonId: string | undefined, harness: AgentHarness): string | undefined {
    const picker = this.options.harnessPicker?.managedPolicy;
    if (!picker) return undefined;
    const decision = evaluateLaunch(picker.get(), picker.targetOf(daemonId), harness);
    if (decision.allowed) return undefined;
    return decision.code === 'all-disabled' ? ALL_DISABLED_MESSAGE : MANAGED_SUFFIX;
  }

  /** When nothing at all may run, say so next to the composer (and send refuses with the same words). */
  private renderManagedNote(): void {
    this.managedNoteEl?.remove();
    this.managedNoteEl = null;
    if (!isEverythingDisabled(this.managedPolicy())) return;
    this.managedNoteEl = this.rootEl.createDiv({ cls: 'ct-managed-note is-visible', text: ALL_DISABLED_MESSAGE, attr: { role: 'status' } });
    this.rootEl.prepend(this.managedNoteEl);
  }

  /** If the chosen harness is not allowed where it would run, move to one that is (a choice the user can still change). */
  private alignHarnessWithPolicy(): void {
    if (!this.selectedHarness || !this.options.harnessPicker?.managedPolicy) return;
    if (!this.managedReason(this.selectedRunOn.daemonId, this.selectedHarness)) return;
    const next = AGENT_HARNESSES.find((h) => !this.managedReason(this.selectedRunOn.daemonId, h));
    if (next) { this.selectedHarness = next; this.selectedModel = undefined; this.renderHarnessIdentity(); }
  }

  private chooseHarness(harness: AgentHarness): void {
    if (harness !== this.selectedHarness) this.selectedModel = undefined; // models are per harness
    this.selectedHarness = harness;
    this.renderHarnessIdentity();
    this.settingsBtn?.focus();
  }

  private chooseRunOn(daemon: RemoteDaemonConfig | undefined): void {
    this.runOnUserOverride = true;
    if (!daemon) this.runOnCwdEdited = false;
    const cwd = this.runOnCwdEdited && this.selectedRunOn.cwd !== undefined
      ? this.selectedRunOn.cwd
      : (daemon ? this.suggestedRemoteCwd(daemon).cwd : '');
    this.selectedRunOn = daemon ? { daemonId: daemon.id, cwd } : {};
    this.renderHarnessIdentity();
    if (!daemon) this.settingsBtn?.focus();
  }

  /**
   * The settings popover's content for a new conversation: Model, Permissions, Harness and (when daemons or the
   * local-daemon set-up offer exist) Run on. Harnesses a selected daemon does not offer, and daemons that do not
   * offer the selected harness, are disabled with the reason beside them. Rebuilt on every render.
   */
  private buildSettingsModel(): SettingsPopoverModel {
    const picker = this.options.harnessPicker;
    const harness = this.selectedHarness ?? 'claude';
    const daemons = this.remoteDaemons();
    const offerSetUp = picker?.localDaemonOffer?.available() === true;
    const settings: PopoverSetting[] = [];

    const modelOptions = picker?.getModelOptions?.(harness) ?? [];
    if (modelOptions.length) {
      settings.push({
        id: 'model', label: 'Model', icon: 'cpu',
        value: modelOptions.find((o) => o.value === this.selectedModel)?.label ?? 'Default',
        groups: [{
          options: modelOptions.map((o) => ({
            label: o.label,
            checked: o.value === this.selectedModel,
            onSelect: () => { this.selectedModel = o.value; },
          })),
        }],
      });
    }
    settings.push({
      id: 'permissions', label: 'Permissions', icon: 'shield',
      value: PERMISSION_MODE_OPTIONS.find((o) => o.value === this.selectedPermission)?.label ?? 'Global default',
      groups: [{
        options: PERMISSION_MODE_OPTIONS.map((o) => ({
          label: o.label,
          checked: o.value === this.selectedPermission,
          onSelect: () => { this.selectedPermission = o.value; },
        })),
      }],
    });
    settings.push({
      id: 'harness', label: 'Harness', icon: 'bot', value: agentHarnessLabel(harness),
      groups: [{
        options: AGENT_HARNESSES.map((value) => {
          const reason = this.harnessGateReason(value);
          return {
            label: reason ? `${agentHarnessLabel(value)} \u2014 ${reason}` : agentHarnessLabel(value),
            checked: this.selectedHarness === value,
            disabled: !!reason,
            title: reason,
            icon: HARNESS_BRAND_ICONS[value],
            closeOnSelect: true,
            onSelect: () => this.chooseHarness(value),
          };
        }),
      }],
    });

    if (daemons.length > 0 || offerSetUp) {
      const selected = this.activeDaemon();
      const machineManaged = this.selectedHarness ? this.managedReason(undefined, this.selectedHarness) : undefined;
      const options: PopoverSetting['groups'][number]['options'] = [{
        label: machineManaged ? `This computer \u2014 ${machineManaged}` : 'This computer',
        checked: !selected,
        icon: 'laptop',
        disabled: !!machineManaged,
        title: machineManaged,
        closeOnSelect: true,
        onSelect: () => this.chooseRunOn(undefined),
      }];
      for (const d of daemons) {
        const gate = this.selectedHarness ? this.gateHarnessOn(this.selectedHarness, d) : { ok: true as const };
        const reason = (this.selectedHarness ? this.managedReason(d.id, this.selectedHarness) : undefined) ?? (gate.ok ? undefined : gate.reason);
        options.push({
          label: reason ? `${d.name} \u2014 ${reason}` : d.name,
          checked: this.selectedRunOn.daemonId === d.id,
          disabled: !!reason,
          title: reason,
          icon: 'server',
          stayOnLevel: true,
          onSelect: () => this.chooseRunOn(d),
        });
      }
      if (offerSetUp) {
        options.push({
          label: 'This Mac (container) \u2014 set up\u2026',
          icon: 'box',
          action: true,
          dividerBefore: true,
          title: 'Runs the agent-threads daemon in a container on this Mac. Opens Settings, Remote, Local daemon.',
          closeOnSelect: true,
          onSelect: () => { this.settingsBtn?.focus(); picker?.localDaemonOffer?.onSetUp(); },
        });
      }
      settings.push({
        id: 'runon', label: 'Run on', icon: 'server',
        value: selected?.name ?? 'This computer',
        groups: [{
          options,
          render: selected ? (container) => {
            this.runOnFolderHost = container;
            this.refreshRunOnFolderRow(container, daemons);
          } : undefined,
        }],
      });
    }
    return { settings, actions: [] };
  }

  private openSettingsPopover(): void {
    const btn = this.settingsBtn;
    if (!btn || this.settingsPopover?.isOpen) return;
    this.runOnFolders.clear();
    this.alignHarnessWithPolicy();
    this.renderManagedNote();
    // The Project selection may have changed since the popover was last open.
    const selected = this.activeDaemon();
    if (selected && !this.runOnCwdEdited) this.selectedRunOn = { daemonId: selected.id, cwd: this.suggestedRemoteCwd(selected).cwd };
    const popover = new ComposerSettingsPopover(
      { host: this.rootEl, anchor: btn, onClose: () => { this.runOnFolderHost = null; this.runOnLoadToken++; } },
      () => this.buildSettingsModel(),
    );
    this.settingsPopover = popover;
    popover.open();
    // A daemon not reached yet has no capabilities: connect so the gating can say what it offers.
    const picker = this.options.harnessPicker;
    if (picker?.warmDaemon) {
      for (const d of this.remoteDaemons()) {
        if (picker.getDaemonCapabilities?.(d.id)) continue;
        void picker.warmDaemon(d.id).then(() => { if (this.settingsPopover === popover && popover.isOpen) popover.refresh(); });
      }
    }
  }

  /**
   * The folder control under "Run on", present only while a daemon is selected.
   * With a folder source it is a dropdown of the daemon's own workspaces plus a
   * Browse panel (no typing); without one, or when the daemon cannot list its
   * folders, it is the plain text field.
   */
  private refreshRunOnFolderRow(host: HTMLElement, daemons: RemoteDaemonConfig[]): void {
    host.querySelector('.ct-run-on-folder')?.remove();
    const daemon = daemons.find((d) => d.id === this.selectedRunOn.daemonId);
    if (!daemon) return;
    const row = host.createDiv({ cls: 'ct-run-on-folder' });
    const source = this.options.harnessPicker?.getFolderSource?.();
    if (!source) { this.renderRunOnFolderText(row, daemon); return; }
    const loaded = this.runOnFolders.get(daemon.id);
    if (!loaded) {
      row.createEl('label', { text: `Folder on ${daemon.name}` });
      row.createDiv({ cls: 'ct-run-on-folder-hint', attr: { 'data-testid': 'run-on-folder-loading' }, text: 'Loading folders…' });
      const token = ++this.runOnLoadToken;
      void source.workspaces(daemon.id).then((result) => {
        this.runOnFolders.set(daemon.id, result);
        const host = this.runOnFolderHost;
        if (token !== this.runOnLoadToken || !host?.isConnected || this.selectedRunOn.daemonId !== daemon.id) return;
        this.refreshRunOnFolderRow(host, this.remoteDaemons());
      });
      return;
    }
    if (!loaded.ok || loaded.value.length === 0) {
      const why = !loaded.ok ? loaded.detail : `${daemon.name} has no folders configured. Start it with --workspace <folder>.`;
      this.renderRunOnFolderText(row, daemon, `${why} Type a folder instead.`);
      return;
    }
    this.renderRunOnFolderChooser(row, daemon, loaded.value, source);
  }

  /** Free-text folder field: the fallback for a daemon that cannot list its folders. */
  private renderRunOnFolderText(row: HTMLElement, daemon: RemoteDaemonConfig, note?: string): void {
    row.createEl('label', { text: `Folder on ${daemon.name}`, attr: { for: 'ct-run-on-folder-input' } });
    const input = row.createEl('input', {
      cls: 'ct-run-on-folder-input',
      attr: { id: 'ct-run-on-folder-input', type: 'text', placeholder: '/srv/workspaces/project', spellcheck: 'false', 'aria-label': `Folder on ${daemon.name}` },
    });
    input.value = this.selectedRunOn.cwd ?? '';
    const suggestion = this.suggestedRemoteCwd(daemon);
    const hint = row.createDiv({ cls: 'ct-run-on-folder-hint', attr: { 'data-testid': 'run-on-folder-hint' } });
    const refreshHint = (): void => {
      const show = suggestion.fromVault && input.value === suggestion.cwd;
      hint.toggleClass('is-hidden', !show);
      hint.setText(show ? `Same folder as in your vault, in ${daemon.name}'s copy of it.` : '');
    };
    refreshHint();
    if (note) row.createDiv({ cls: 'ct-run-on-folder-hint', attr: { 'data-testid': 'run-on-folder-note' }, text: note });
    input.addEventListener('input', () => {
      this.runOnCwdEdited = true;
      this.selectedRunOn = { daemonId: daemon.id, cwd: input.value };
      refreshHint();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') event.stopPropagation(); // Escape goes back in the popover
      if (event.key === 'Enter') { event.preventDefault(); this.settingsPopover?.close(true); }
    });
    input.focus();
  }

  /** The selected Project's folder is not visible to the local daemon: say so and offer to share it. */
  private renderShareFolderPrompt(row: HTMLElement, project: { name: string; hostPath: string }, share: (hostPath: string) => Promise<void>): void {
    const box = row.createDiv({ cls: 'ct-run-on-folder-hint ct-run-on-unshared', attr: { 'data-testid': 'run-on-unshared' } });
    const text = box.createSpan({ text: `${project.name} is not shared with the daemon.` });
    const btn = box.createEl('button', { cls: 'ct-run-on-share-btn', text: 'Share this folder', attr: { type: 'button' } });
    btn.addEventListener('click', () => {
      btn.disabled = true;
      void share(project.hostPath).then(
        () => { text.setText(`${project.name} is shared. Update the local daemon in Settings to apply it.`); btn.remove(); },
        (err: unknown) => { text.setText(`Could not share: ${err instanceof Error ? err.message : String(err)}`); btn.disabled = false; },
      );
    });
  }

  private renderRunOnFolderChooser(row: HTMLElement, daemon: RemoteDaemonConfig, workspaces: WorkspaceInfo[], source: RemoteFolderSource): void {
    // Nothing chosen yet (no mapping, no default folder): start in the daemon's own default workspace.
    if (!this.selectedRunOn.cwd?.trim()) {
      const fallback = pickDefaultWorkspace(workspaces);
      if (fallback) this.selectedRunOn = { daemonId: daemon.id, cwd: fallback.path };
    }
    const cwd = this.selectedRunOn.cwd ?? '';
    const picker = this.options.harnessPicker;
    const mounts = picker?.getMounts?.(daemon.id);
    const local = mounts
      ? buildLocalDaemonChoices({ workspaces, mounts, projects: picker?.getProjects?.() ?? [], selectedProjectCwd: picker?.getLocalCwd?.() })
      : undefined;
    row.createEl('label', { text: `Folder on ${daemon.name}`, attr: { for: 'ct-run-on-folder-select' } });
    const controls = row.createDiv({ cls: 'ct-run-on-folder-controls' });
    const select = controls.createEl('select', {
      cls: 'ct-run-on-folder-select dropdown',
      attr: { id: 'ct-run-on-folder-select', 'aria-label': `Folder on ${daemon.name}` },
    });
    if (local) {
      for (const c of local.choices) select.createEl('option', { value: c.value, text: `${c.label} - ${c.value}` });
      if (cwd && !local.choices.some((c) => c.value === cwd)) select.createEl('option', { value: cwd, text: cwd });
    } else {
      for (const w of workspaces) select.createEl('option', { value: w.path, text: workspaceLabel(w) });
      if (cwd && !workspaceForPath(workspaces, cwd)) select.createEl('option', { value: cwd, text: cwd });
    }
    select.createEl('option', { value: OTHER_FOLDER, text: 'Other folder…' });
    select.value = cwd;
    const browseBtn = controls.createEl('button', { cls: 'ct-run-on-browse-btn', text: 'Browse…', attr: { type: 'button', 'aria-expanded': 'false' } });

    const suggestion = this.suggestedRemoteCwd(daemon);
    const hint = row.createDiv({ cls: 'ct-run-on-folder-hint', attr: { 'data-testid': 'run-on-folder-hint' } });
    const refreshHint = (): void => {
      const show = suggestion.fromVault && (this.selectedRunOn.cwd ?? '') === suggestion.cwd;
      hint.toggleClass('is-hidden', !show);
      hint.setText(show ? `Same folder as in your vault, in ${daemon.name}'s copy of it.` : '');
    };
    refreshHint();
    if (local?.selectedUnshared && picker?.shareFolder) this.renderShareFolderPrompt(row, local.selectedUnshared, picker.shareFolder);
    const choose = (path: string): void => {
      this.runOnCwdEdited = true;
      this.selectedRunOn = { daemonId: daemon.id, cwd: path };
      this.refreshRunOnFolderRow(this.runOnFolderHost ?? row.parentElement as HTMLElement, this.remoteDaemons());
    };
    select.addEventListener('keydown', (event) => { if (event.key !== 'Escape') event.stopPropagation(); });
    select.addEventListener('change', () => {
      if (select.value !== OTHER_FOLDER) { choose(select.value); return; }
      // "Other folder…": fall back to typing for this daemon.
      row.empty();
      this.renderRunOnFolderText(row, daemon);
    });

    const panel = row.createDiv({ cls: 'ct-run-on-browser is-hidden', attr: { 'data-testid': 'run-on-browser' } });
    const renderBrowser = async (path: string): Promise<void> => {
      panel.empty();
      panel.createDiv({ cls: 'ct-run-on-browser-path', text: path });
      const listing = panel.createDiv({ cls: 'ct-run-on-browser-list', attr: { role: 'listbox', 'aria-label': 'Subfolders' } });
      listing.createDiv({ cls: 'ct-run-on-folder-hint', text: 'Loading…' });
      const actions = panel.createDiv({ cls: 'ct-run-on-browser-actions' });
      const parent = parentPath(path);
      const up = actions.createEl('button', { text: 'Up', cls: 'ct-run-on-browse-up', attr: { type: 'button' } });
      up.disabled = !parent || !workspaceContaining(workspaces, parent);
      up.addEventListener('click', () => { if (parent) void renderBrowser(parent); });
      const use = actions.createEl('button', { text: 'Use this folder', cls: 'mod-cta ct-run-on-browse-use', attr: { type: 'button' } });
      use.addEventListener('click', () => choose(path));
      const result = await source.subfolders(daemon.id, path);
      if (!panel.isConnected) return;
      listing.empty();
      if (!result.ok) { listing.createDiv({ cls: 'ct-run-on-folder-hint', text: result.detail }); return; }
      if (!result.value.allowed) { listing.createDiv({ cls: 'ct-run-on-folder-hint', text: 'This folder is not available on the daemon.' }); return; }
      if (result.value.entries.length === 0) listing.createDiv({ cls: 'ct-run-on-folder-hint', text: 'No subfolders.' });
      for (const entry of result.value.entries) {
        const item = listing.createEl('button', { cls: 'ct-run-on-browse-item', text: entry.name, attr: { type: 'button', role: 'option', 'data-path': entry.path } });
        item.addEventListener('click', () => { void renderBrowser(entry.path); });
      }
      if (result.value.truncated) listing.createDiv({ cls: 'ct-run-on-folder-hint', text: 'Only the first folders are shown. Use Other folder… to type a deeper path.' });
    };
    browseBtn.addEventListener('click', () => {
      const open = panel.hasClass('is-hidden');
      panel.toggleClass('is-hidden', !open);
      browseBtn.setAttribute('aria-expanded', String(open));
      if (!open) return;
      const start = workspaceContaining(workspaces, cwd) ? cwd : (pickDefaultWorkspace(workspaces)?.path ?? workspaces[0].path);
      void renderBrowser(start);
    });
  }

  // ── Attachment handling ───────────────────────────────────────────────────

  private addImageAttachment(file: File): void {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const base64 = dataUrl.split(',')[1];
      this.pendingImages.push({
        base64,
        mediaType: file.type as ImageMediaType,
        name: file.name || 'image',
      });
      this.renderChips();
      this.options.onChipChange?.();
    };
    reader.readAsDataURL(file);
  }

  private addFileAsTextAttachment(file: File): void {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      new Notice(`"${file.name}" is too large to attach (max 500 KB).`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      this.pendingAttachment = `${file.name}\n${reader.result as string}`;
      this.renderChips();
      this.options.onChipChange?.();
    };
    reader.onerror = () => new Notice(`Could not read "${file.name}".`);
    reader.readAsText(file);
  }

  private renderChips(): void {
    this.pasteChipsEl.empty();
    if (!this.pendingAttachment && this.pendingImages.length === 0) {
      this.pasteChipsEl.addClass('ct-hidden');
      return;
    }
    this.pasteChipsEl.removeClass('ct-hidden');

    if (this.pendingAttachment) {
      const chip = this.pasteChipsEl.createDiv('ct-paste-chip');
      const fileName = this.pendingAttachment.split('\n')[0].trim().slice(0, 40);
      chip.createSpan({ cls: 'ct-paste-chip-icon', text: '📄' });
      chip.createSpan({ cls: 'ct-paste-chip-label', text: fileName || 'attached file' });
      chip.createSpan({ cls: 'ct-paste-chip-meta', text: `${this.pendingAttachment.length.toLocaleString()} chars` });
      const removeBtn = chip.createEl('button', { cls: 'ct-paste-chip-remove', text: '×', attr: { title: 'Remove' } });
      removeBtn.addEventListener('click', () => {
        this.pendingAttachment = null;
        this.renderChips();
        this.options.onChipChange?.();
      });
    }

    this.pendingImages.forEach((img) => {
      const chip = this.pasteChipsEl.createDiv('ct-paste-chip ct-paste-chip-image');
      const thumb = chip.createEl('img', { cls: 'ct-paste-chip-thumb' });
      thumb.src = `data:${img.mediaType};base64,${img.base64}`;
      chip.createSpan({ cls: 'ct-paste-chip-label', text: img.name });
      const removeBtn = chip.createEl('button', { cls: 'ct-paste-chip-remove', text: '×', attr: { title: 'Remove' } });
      removeBtn.addEventListener('click', () => {
        this.pendingImages = this.pendingImages.filter(i => i !== img);
        this.renderChips();
        this.options.onChipChange?.();
      });
    });
  }

  // ── @mention autocomplete ────────────────────────────────────────────────

  private getAtQuery(): string | null {
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    let start = pos - 1;
    while (start >= 0 && val[start] !== ' ' && val[start] !== '\n') start--;
    const word = val.slice(start + 1, pos);
    return word.startsWith('@') ? word.slice(1) : null;
  }

  private showFileDropdown(query: string): void {
    const q = query.toLowerCase();
    const showThis = this.options.showThisMention && 'this'.startsWith(q);
    const files = this.app.vault.getMarkdownFiles()
      .filter(f => q === '' || f.basename.toLowerCase().includes(q))
      .slice(0, showThis ? 19 : 20);
    const allItems: { path: string; basename: string; isThis?: boolean }[] = [
      ...(showThis ? [{ path: '', basename: 'this', isThis: true as const }] : []),
      ...files.map(f => ({ path: f.path, basename: f.basename })),
    ];
    if (allItems.length === 0) { this.hideFileDropdown(); return; }
    this.fileDropdownItems = allItems;
    if (this.fileDropdownIndex >= this.fileDropdownItems.length) this.fileDropdownIndex = 0;
    if (!this.fileDropdown) {
      this.fileDropdown = this.inputRow.createDiv('ct-file-dropdown');
    }
    this.renderFileDropdown();
  }

  private renderFileDropdown(): void {
    if (!this.fileDropdown) return;
    this.fileDropdown.empty();
    this.fileDropdownItems.forEach((file, i) => {
      const item = this.fileDropdown!.createDiv({
        cls: `ct-skill-item${i === this.fileDropdownIndex ? ' ct-skill-item-active' : ''}`,
      });
      const nameRow = item.createDiv({ cls: 'ct-skill-name' });
      nameRow.createSpan({ cls: 'ct-file-at', text: '@' });
      if (file.isThis) {
        nameRow.createSpan({ text: 'this' });
        item.createDiv({ cls: 'ct-skill-desc', text: 'currently open file' });
        item.addEventListener('mousedown', (e) => { e.preventDefault(); this.insertThisMention(); });
      } else {
        nameRow.createSpan({ text: file.basename });
        const pathParts = file.path.split('/');
        if (pathParts.length > 1) {
          const folder = pathParts.slice(0, -1).join('/');
          item.createDiv({ cls: 'ct-skill-desc', text: folder });
        }
        item.addEventListener('mousedown', (e) => { e.preventDefault(); this.insertFileMention(file.basename); });
      }
    });
  }

  private insertFileMention(basename: string): void {
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    let start = pos - 1;
    while (start >= 0 && val[start] !== ' ' && val[start] !== '\n') start--;
    start++;
    const inserted = `@[[${basename}]] `;
    this.inputEl.value = val.slice(0, start) + inserted + val.slice(pos);
    this.inputEl.selectionStart = this.inputEl.selectionEnd = start + inserted.length;
    this.hideFileDropdown();
    this.inputEl.focus();
  }

  private insertThisMention(): void {
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    let start = pos - 1;
    while (start >= 0 && val[start] !== ' ' && val[start] !== '\n') start--;
    start++;
    const inserted = '@this ';
    this.inputEl.value = val.slice(0, start) + inserted + val.slice(pos);
    this.inputEl.selectionStart = this.inputEl.selectionEnd = start + inserted.length;
    this.hideFileDropdown();
    this.inputEl.focus();
  }

  private hideFileDropdown(): void {
    this.fileDropdown?.remove();
    this.fileDropdown = null;
    this.fileDropdownItems = [];
    this.fileDropdownIndex = 0;
  }

  // ── Command pill ─────────────────────────────────────────────────────────

  /**
   * Converts a completed built-in command at the start of the input
   * ("/goal ") into a pill chip and strips it from the textarea. Skills are
   * left as text — pills are only for commands the plugin intercepts.
   */
  private maybeConvertCommandPill(): void {
    if (this.pendingCommand || !this.inputEl) return;
    const val = this.inputEl.value;
    const match = val.match(/^\/(\S+)(\s)/);
    if (!match) return;
    const name = match[1].toLowerCase();
    if (!this.getBuiltinCommands().some(c => c.name === name)) return;
    const pos = this.inputEl.selectionStart ?? val.length;
    this.setCommandPill(name);
    this.inputEl.value = val.slice(match[0].length);
    const newPos = Math.max(0, pos - match[0].length);
    this.inputEl.selectionStart = this.inputEl.selectionEnd = newPos;
  }

  private setCommandPill(name: string): void {
    this.pendingCommand = name;
    if (!this.commandPillEl) {
      this.commandPillEl = document.createElement('span');
      this.commandPillEl.className = 'ct-command-pill';
      this.inputRow.insertBefore(this.commandPillEl, this.inputEl);
    }
    this.commandPillEl.empty();
    this.commandPillEl.createSpan({ cls: 'ct-command-pill-name', text: `/${name}` });
    const removeBtn = this.commandPillEl.createSpan({ cls: 'ct-command-pill-x', text: '×' });
    removeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.removeCommandPill();
      this.inputEl.focus();
    });
  }

  private removeCommandPill(): void {
    this.pendingCommand = null;
    this.commandPillEl?.remove();
    this.commandPillEl = null;
  }

  // ── /slash autocomplete ──────────────────────────────────────────────────

  private loadSkills(): void {
    const allSkills: { name: string; description: string }[] = [];

    // Scan ~/.claude/skills/ (individual skills and non-plugin symlinks)
    const skillsDir = path.join(os.homedir(), '.claude', 'skills');
    try {
      for (const entry of fs.readdirSync(skillsDir)) {
        const name = entry.replace(/\.md$/, '');
        const entryPath = path.join(skillsDir, entry);
        const isDir = fs.statSync(entryPath).isDirectory();
        let filePath = isDir ? '' : entryPath;
        if (isDir) {
          const candidates = ['index.md', 'skill.md', 'SKILL.md', name + '.md'];
          const found = candidates.find(f => fs.existsSync(path.join(entryPath, f)));
          if (found) filePath = path.join(entryPath, found);
          else {
            const first = fs.readdirSync(entryPath).find(f => f.endsWith('.md'));
            if (first) filePath = path.join(entryPath, first);
          }
        }
        allSkills.push({ name, description: filePath ? this.readSkillDescription(filePath) : '' });
      }
    } catch { /* ignore missing dir */ }

    // Also scan extra dirs supplied by the caller (plugin sources, vault skills
    // root). Unlike the ~/.claude/skills scan above — whose skills the CLI
    // loads bare — these are registered as plugins and are only invocable under
    // a namespace, so the name shown here has to carry the prefix.
    for (const { dir: extraDir, prefix } of (this.options.extraSkillDirs ?? [])) {
      try {
        for (const entry of fs.readdirSync(extraDir)) {
          const entryPath = path.join(extraDir, entry);
          try {
            if (!fs.statSync(entryPath).isDirectory()) continue;
            const candidates = ['SKILL.md', 'skill.md', 'index.md', entry + '.md'];
            const skillFile = candidates.find(f => fs.existsSync(path.join(entryPath, f)));
            if (!skillFile) continue;
            const desc = this.readSkillDescription(path.join(entryPath, skillFile));
            allSkills.push({ name: `${prefix ?? entry}:${entry}`, description: desc });
          } catch { continue; }
        }
      } catch { /* ignore missing dir */ }
    }

    this.skills = allSkills;
  }

  private readSkillDescription(filePath: string): string {
    try {
      const content = fs.readFileSync(filePath, 'utf8').slice(0, 2000);
      const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
      if (fmMatch) {
        const fm = fmMatch[1];
        const inline = fm.match(/^description:\s+([^>|\n][^\n]*)/m);
        if (inline) return inline[1].trim();
        const block = fm.match(/^description:\s*>-?\s*\n((?:[ \t]+[^\n]*\n?)+)/m);
        if (block) return block[1].replace(/^[ \t]+/mg, '').replace(/\n/g, ' ').trim();
      }
      const body = content.replace(/^---[\s\S]*?---\n/, '');
      for (const line of body.split('\n')) {
        const clean = line.replace(/^#+\s*/, '').trim();
        if (clean && !clean.startsWith('---')) return clean;
      }
      return '';
    } catch {
      return '';
    }
  }

  /**
   * Replace the cached skill list with the dynamically-discovered command list
   * from an SDKCommandsChangedMessage. Deduplication happens at display time so
   * removing a peer command restores any same-named underlying skill.
   */
  setAvailableCommands(commands: { name: string; description: string }[]): void {
    this.skills = commands.map(c => ({ name: c.name, description: c.description }));
    this.refreshCommands();
  }

  /** Registry changes preserve the draft and the underlying SDK skill catalog. */
  refreshCommands(): void {
    if (!this.inputEl) return;
    if (this.pendingCommand && !this.getBuiltinCommands().some(c => c.name === this.pendingCommand)) {
      this.setValue(this.getValue());
    }
    if (this.skillDropdown) {
      const arg = this.getArgQuery();
      const query = this.getSlashQuery();
      if (arg) this.showArgDropdown(arg.options, arg.partial);
      else if (query !== null) this.showSkillDropdown(query);
      else this.hideSkillDropdown();
    }
  }

  private getSlashQuery(): string | null {
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    let start = pos - 1;
    while (start >= 0 && val[start] !== ' ' && val[start] !== '\n') start--;
    const word = val.slice(start + 1, pos);
    return word.startsWith('/') ? word.slice(1) : null;
  }

  /**
   * Detects "/command <partial-arg>" with the cursor in the first argument
   * word and returns the matching completion options. Only commands listed in
   * options.argCompletions participate.
   */
  private getArgQuery(): { options: { name: string; description: string }[]; partial: string } | null {
    const completions = this.options.argCompletions;
    const peerCompletions = this.options.peerArgCompletions;
    if (!completions && !peerCompletions) return null;
    // Built-in entries always win; a peer command name can never collide
    // with one (the registry rejects reserved names at registration), so no
    // merging is needed — just fall back when the static record has nothing.
    const resolveOptions = (commandName: string): { name: string; description: string }[] | undefined => {
      const builtin = completions?.[commandName];
      if (builtin) return builtin;
      const peer = peerCompletions?.(commandName);
      return peer ? [...peer] : undefined;
    };
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    const before = val.slice(0, pos);
    // With an active command pill, the textarea holds only the arguments —
    // offer completions while the cursor is in the first word.
    if (this.pendingCommand) {
      if (!/^\S*$/.test(before)) return null;
      const options = resolveOptions(this.pendingCommand);
      return options ? { options, partial: before } : null;
    }
    const match = before.match(/^\/(\S+)\s+(\S*)$/);
    if (!match) return null;
    const options = resolveOptions(match[1].toLowerCase());
    if (!options) return null;
    return { options, partial: match[2] };
  }

  private showSkillDropdown(query: string): void {
    const q = query.toLowerCase();
    const catalog = this.getBuiltinCommands();
    const builtinNames = new Set(catalog.map(c => c.name.toLowerCase()));
    const builtins = catalog.filter(c => c.name.toLowerCase().startsWith(q));
    const skills = this.skills.filter(s => !builtinNames.has(s.name.toLowerCase()) && s.name.toLowerCase().startsWith(q));
    this.skillDropdownMode = 'command';
    this.openDropdownWith([...builtins, ...skills]);
  }

  private showArgDropdown(options: { name: string; description: string }[], partial: string): void {
    const q = partial.toLowerCase();
    this.skillDropdownMode = 'arg';
    this.openDropdownWith(options.filter(o => o.name.startsWith(q)));
  }

  private openDropdownWith(matches: { name: string; description: string }[]): void {
    if (matches.length === 0) { this.hideSkillDropdown(); return; }
    this.skillDropdownItems = matches;
    if (this.skillDropdownIndex >= matches.length) this.skillDropdownIndex = 0;
    if (!this.skillDropdown) {
      this.skillDropdown = this.inputRow.createDiv('ct-skill-dropdown');
    }
    this.renderSkillDropdown();
  }

  private renderSkillDropdown(): void {
    if (!this.skillDropdown) return;
    this.skillDropdown.empty();
    this.skillDropdownItems.forEach((skill, i) => {
      const item = this.skillDropdown!.createDiv({
        cls: `ct-skill-item${i === this.skillDropdownIndex ? ' ct-skill-item-active' : ''}`,
      });
      const nameRow = item.createDiv({ cls: 'ct-skill-name' });
      if (this.skillDropdownMode === 'command') {
        nameRow.createSpan({ cls: 'ct-skill-slash', text: '/' });
      }
      nameRow.createSpan({ text: skill.name });
      if (skill.description) {
        item.createDiv({ cls: 'ct-skill-desc', text: skill.description });
      }
      item.addEventListener('mousedown', (e) => { e.preventDefault(); this.insertSkill(skill.name); });
    });
  }

  private insertSkill(skillName: string): void {
    const val = this.inputEl.value;
    const pos = this.inputEl.selectionStart ?? val.length;
    let start = pos - 1;
    while (start >= 0 && val[start] !== ' ' && val[start] !== '\n') start--;
    start++;
    // Selecting a built-in command at the start of the input becomes a pill
    // chip instead of inserted text (skills stay as text in the message).
    const isBuiltin = this.getBuiltinCommands().some(c => c.name === skillName);
    if (this.skillDropdownMode === 'command' && start === 0 && isBuiltin && !this.pendingCommand) {
      this.setCommandPill(skillName);
      this.inputEl.value = val.slice(pos);
      this.inputEl.selectionStart = this.inputEl.selectionEnd = 0;
      this.hideSkillDropdown();
      this.inputEl.focus();
      return;
    }
    // In arg mode, replace just the partial argument word (no leading slash).
    const inserted = this.skillDropdownMode === 'arg' ? skillName + ' ' : '/' + skillName + ' ';
    this.inputEl.value = val.slice(0, start) + inserted + val.slice(pos);
    this.inputEl.selectionStart = this.inputEl.selectionEnd = start + inserted.length;
    this.hideSkillDropdown();
    this.inputEl.focus();
  }

  private hideSkillDropdown(): void {
    this.skillDropdown?.remove();
    this.skillDropdown = null;
    this.skillDropdownItems = [];
    this.skillDropdownIndex = 0;
    this.skillDropdownMode = 'command';
  }

  // ── Event handlers ───────────────────────────────────────────────────────

  private onKeyDown(e: KeyboardEvent): void {
    if (this.fileDropdown) {
      if (e.key === 'ArrowDown') { e.preventDefault(); this.fileDropdownIndex = Math.min(this.fileDropdownIndex + 1, this.fileDropdownItems.length - 1); this.renderFileDropdown(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); this.fileDropdownIndex = Math.max(this.fileDropdownIndex - 1, 0); this.renderFileDropdown(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const selectedItem = this.fileDropdownItems[this.fileDropdownIndex];
        if (selectedItem.isThis) {
          this.insertThisMention();
        } else {
          this.insertFileMention(selectedItem.basename);
        }
        return;
      }
      if (e.key === 'Escape') { this.hideFileDropdown(); return; }
    }
    if (this.skillDropdown) {
      if (e.key === 'ArrowDown') { e.preventDefault(); this.skillDropdownIndex = Math.min(this.skillDropdownIndex + 1, this.skillDropdownItems.length - 1); this.renderSkillDropdown(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); this.skillDropdownIndex = Math.max(this.skillDropdownIndex - 1, 0); this.renderSkillDropdown(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); this.insertSkill(this.skillDropdownItems[this.skillDropdownIndex].name); return; }
      if (e.key === 'Escape') { this.hideSkillDropdown(); return; }
    }
    // A single backspace at the very start of the input deletes the command pill
    if (
      e.key === 'Backspace' &&
      this.pendingCommand &&
      this.inputEl.selectionStart === 0 &&
      this.inputEl.selectionEnd === 0
    ) {
      e.preventDefault();
      this.removeCommandPill();
      return;
    }
    // Escape while streaming triggers stop
    if (e.key === 'Escape' && this.options.showStopBtn && this.stopBtn && !this.stopBtn.hasClass('ct-hidden')) {
      this.options.onStop?.();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      this.send();
    }
  }

  private onInput(): void {
    this.autoGrow();
    const atQuery = this.getAtQuery();
    if (atQuery !== null) {
      this.hideSkillDropdown();
      this.showFileDropdown(atQuery);
      this.options.onInput?.();
      return;
    }
    this.hideFileDropdown();
    this.maybeConvertCommandPill();
    const slashQuery = this.getSlashQuery();
    if (slashQuery !== null) {
      this.showSkillDropdown(slashQuery);
    } else {
      const argQuery = this.getArgQuery();
      if (argQuery) this.showArgDropdown(argQuery.options, argQuery.partial);
      else this.hideSkillDropdown();
    }
    this.options.onInput?.();
  }
}
