/**
 * One agent browser guest: a single Electron `<webview>` plus the state machine,
 * budgets, and timeouts that keep it from outliving its usefulness.
 *
 * The guest owns no policy about *whether* it should exist — `AgentBrowserPool`
 * decides that. It owns everything about what happens once it does: serialising
 * operations, noticing when the page process dies, and making sure no call can
 * hang forever.
 *
 * Timeouts here are not defensive polish. `executeJavaScript` against a hung
 * guest never rejects on its own, so without racing a timer a single hostile
 * page hangs the agent's turn indefinitely.
 */

import {
  BOOTSTRAP_URL,
  CAPTURE_BUDGET,
  CAPTURE_TIMEOUT_MS,
  COMPOSITE_SETTLE_MS,
  DOM_READY_TIMEOUT_MS,
  GUEST_HEIGHT,
  GUEST_WIDTH,
  NAV_BUDGET,
  NAV_TIMEOUT_MS,
  OP_QUEUE_DEPTH,
  QUEUE_WAIT_MS,
  SCRIPT_BUDGET,
  SCRIPT_TIMEOUT_MS,
  UNRESPONSIVE_GRACE_MS,
  evaluateUrl,
  evaluateViewport,
  type UrlPolicyOptions,
} from './agentBrowserPolicy';
import { AgentBrowserError, REFS_INVALIDATED_HINT } from './agentBrowserErrors';
import type { GuestInputEvent } from './agentBrowserInput';
import { buildOverlayScript, type OverlayPointer } from './agentBrowserOverlay';
import { makeRefTableKey } from './agentBrowserScript';
import {
  ConsoleBuffer,
  buildNetworkInstallScript,
  type ConsoleReadOptions,
  type ConsoleReadResult,
} from './agentBrowserDevtools';

/** Best-effort overlay paint must never delay or fail a capture. */
const OVERLAY_TIMEOUT_MS = 500;

/**
 * The subset of Electron's `WebviewTag` this module uses.
 *
 * Declared locally, the way Geode's own `web-view.ts` does, so the plugin does
 * not take a dependency on Electron's DOM typings. Note that Geode's copy
 * deliberately omits `executeJavaScript`/`capturePage`; ours needs them, which is
 * why the Geode e2e test pinning those methods exists.
 */
export interface WebviewLike extends HTMLElement {
  src: string;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  stop(): void;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  capturePage(): Promise<NativeImageLike>;
  insertCSS(css: string): Promise<string>;
  getWebContentsId(): number;
  /** Send a synthetic input event straight to the WebContents (mouse/keyboard). */
  sendInputEvent(event: unknown): void;
  /** Focus the guest's own WebContents. */
  focus(): void;
}

export type ScreenshotFormat = 'jpeg' | 'png';
export const DEFAULT_SCREENSHOT_JPEG_QUALITY = 80;

export interface NativeImageLike {
  toPNG(): Uint8Array;
  toJPEG?(quality: number): Uint8Array;
  resize(options: { width?: number; height?: number }): NativeImageLike;
  getSize(): { width: number; height: number };
}

export type GuestState = 'creating' | 'ready' | 'busy' | 'dead' | 'destroyed';

/** Why a guest stopped existing. Surfaced in logs so leak audits are greppable. */
export type GuestEndReason =
  | 'tool'
  | 'reap'
  | 'ttl'
  | 'budget'
  | 'fd'
  | 'thread-delete'
  | 'archive'
  | 'shutdown'
  | 'unload'
  | 'crash'
  | 'hang'
  | 'detach'
  | 'cap'
  | 'login-complete';

export interface GuestFacts {
  threadId: string;
  state: GuestState;
  url: string | null;
  ageMs: number;
  idleMs: number;
  navCount: number;
  scriptCount: number;
  captureCount: number;
  viewport: { width: number; height: number };
}

export interface AgentBrowserGuestOptions {
  threadId: string;
  container: HTMLElement;
  doc: Document;
  partition: string;
  urlPolicy: UrlPolicyOptions;
  /** Invoked when the guest dies on its own (crash, hang, policy abort). */
  onDied: (reason: GuestEndReason, error: AgentBrowserError) => void;
  now?: () => number;
  /**
   * Brings the guest somewhere the compositor will draw it, for the duration of
   * a screenshot. Optional so a guest can be built without a host in tests.
   */
  captureSurface?: { begin(): void; end(): void };
  /**
   * Record console output and install the network hook. True only for the
   * agent's own (primary) guest: the human login guest is left untouched, since
   * nothing there is ever read back by the agent.
   */
  devtools?: boolean;
}

/**
 * Hardened webPreferences set directly on the tag.
 *
 * This was, for a long time, the *only* enforcement available from the
 * renderer: Geode's `will-attach-webview` forced safe preferences for
 * `persist:webviewer` and the artifact partitions, but any other partition —
 * including ours — attached with whatever the element asked for. That was Gap
 * G3 in the original plan. Geode's ADR-0022 closes it: `will-attach-webview`
 * now forces the same safe-preferences floor on `persist:agent-browser` too,
 * independent of whatever this tag itself requests. This block is kept as the
 * renderer-side declaration regardless — defense in depth, and the only layer
 * that exists at all on a Geode build predating ADR-0022, or on plain Obsidian
 * without Geode's `will-attach-webview` hook.
 *
 * `backgroundThrottling=no` is required, not optional: an off-screen guest is
 * occlusion-throttled and its timers stall, which looks exactly like a hung page.
 *
 * Deliberately absent, all defaulting to the safe value: `nodeintegration`,
 * `disablewebsecurity`, and above all `preload` — a plugin-owned preload would
 * be the one bridge between a hostile page and the host.
 *
 * `allowpopups` is *not* part of this comma-list — it is a separate tag
 * attribute set directly in `start()` (ADR-0014). Setting it does not relax
 * what a guest page can do: Geode's `setWindowOpenHandler` still denies every
 * `window.open()` exactly as before (the native result the page sees is still
 * `null`). What it changes is that Chromium no longer blocks the popup before
 * that handler runs, so the denial becomes an observable
 * `agent-browser-window-open` IPC event instead of being swallowed silently —
 * which is what lets the login-handoff UI exist at all.
 */
const GUEST_WEBPREFERENCES = [
  'contextIsolation=yes',
  'sandbox=yes',
  'nodeIntegration=no',
  'nodeIntegrationInSubFrames=no',
  'webSecurity=yes',
  'allowRunningInsecureContent=no',
  'backgroundThrottling=no',
].join(',');

/** Emitted for cancelled and redirected navigations; not a real failure. */
const ERR_ABORTED = -3;

interface DidFailLoadEventLike {
  errorCode: number;
  errorDescription: string;
  validatedURL: string;
  isMainFrame: boolean;
}

interface DidNavigateEventLike {
  url: string;
  isMainFrame?: boolean;
  /** Same-document navigation (hash change, pushState): the page, and its logs, carry on. */
  isInPlace?: boolean;
}

interface ConsoleMessageEventLike {
  level?: unknown;
  message?: unknown;
  line?: unknown;
  lineNumber?: unknown;
  sourceId?: unknown;
  details?: unknown;
}

export class AgentBrowserGuest {
  readonly threadId: string;
  private readonly doc: Document;
  private readonly container: HTMLElement;
  private readonly partition: string;
  private readonly urlPolicy: UrlPolicyOptions;
  private readonly onDied: (reason: GuestEndReason, error: AgentBrowserError) => void;
  private readonly now: () => number;
  private readonly captureSurface?: { begin(): void; end(): void };
  private readonly devtools: boolean;

  private el: WebviewLike | null = null;
  private state: GuestState = 'creating';
  private readonly createdAt: number;
  private lastUsedAt: number;

  private navCount = 0;
  private scriptCount = 0;
  private captureCount = 0;
  /** Per-guest random name for the in-page overlay's state (see agentBrowserOverlay.ts). */
  private readonly overlayKey = makeRefTableKey();
  /** Where the agent last acted, for the cursor marker. Reset on navigation. */
  private pointer: OverlayPointer | null = null;
  /** Host-side console log; cleared on every top-frame navigation. */
  private readonly consoleBuffer: ConsoleBuffer;
  /** Per-guest random name for the in-page network hook's state (see agentBrowserDevtools.ts). */
  readonly networkKey = makeRefTableKey();
  /** True while a person is driving this guest (login handoff): exempt from reaping. */
  handoffActive = false;
  /**
   * True while a person has taken over this (agent) guest. Every agent-facing
   * operation is refused with `user_in_control` so the two never fight over the
   * page, and the agent cannot read a sign-in screen through a screenshot.
   */
  userDriving = false;
  private width = GUEST_WIDTH;
  private height = GUEST_HEIGHT;

  /**
   * Some Electron/macOS builds emit both `render-process-gone` and the legacy
   * `crashed` alias for one death. Geode's `web-view.ts` de-dupes the same way.
   */
  private crashHandled = false;
  private unresponsiveTimer: ReturnType<typeof setTimeout> | null = null;

  private chain: Promise<unknown> = Promise.resolve();
  private queueDepth = 0;
  private readonly pendingAborts = new Set<(error: AgentBrowserError) => void>();
  private readonly cleanups: Array<() => void> = [];

  constructor(options: AgentBrowserGuestOptions) {
    this.threadId = options.threadId;
    this.doc = options.doc;
    this.container = options.container;
    this.partition = options.partition;
    this.urlPolicy = options.urlPolicy;
    this.onDied = options.onDied;
    this.now = options.now ?? Date.now;
    this.captureSurface = options.captureSurface;
    this.devtools = options.devtools ?? true;
    this.consoleBuffer = new ConsoleBuffer(undefined, this.now);
    this.createdAt = this.now();
    this.lastUsedAt = this.createdAt;
  }

  // ── Introspection ──────────────────────────────────────────────────────────

  get currentState(): GuestState {
    return this.state;
  }

  get element(): WebviewLike | null {
    return this.el;
  }

  get ageMs(): number {
    return this.now() - this.createdAt;
  }

  get idleMs(): number {
    return this.now() - this.lastUsedAt;
  }

  facts(): GuestFacts {
    let url: string | null = null;
    try {
      url = this.el && this.state !== 'destroyed' ? this.el.getURL() : null;
    } catch {
      url = null;
    }
    return {
      threadId: this.threadId,
      state: this.state,
      url,
      ageMs: this.ageMs,
      idleMs: this.idleMs,
      navCount: this.navCount,
      scriptCount: this.scriptCount,
      captureCount: this.captureCount,
      viewport: { width: this.width, height: this.height },
    };
  }

  /** True when a budget or nothing-left-to-give condition means recycle. */
  budgetExhausted(): boolean {
    // A human-driven login handoff streams a frame every 250ms; the agent budgets
    // do not apply while a person is signing in.
    if (this.handoffActive) return false;
    return (
      this.navCount >= NAV_BUDGET ||
      this.scriptCount >= SCRIPT_BUDGET ||
      this.captureCount >= CAPTURE_BUDGET
    );
  }

  /**
   * Whether the element still backs a live WebContents.
   *
   * A `<webview>` that was detached and re-attached is a *different* WebContents,
   * and `getWebContentsId()` throws once the guest is gone — so a throw here is
   * the most direct liveness signal available from the renderer.
   */
  isAlive(): boolean {
    if (this.state === 'dead' || this.state === 'destroyed') return false;
    const el = this.el;
    if (!el || !el.isConnected) return false;
    if (!this.container.isConnected) return false;
    try {
      el.getWebContentsId();
      return true;
    } catch {
      return false;
    }
  }

  // ── Creation ───────────────────────────────────────────────────────────────

  /**
   * Build the element, attach it, and wait for the guest to come up.
   *
   * A guest that never reaches `dom-ready` is usually a file-descriptor casualty
   * (the "exit code 6" death), so failing here is reported as a start timeout
   * rather than retried blindly.
   */
  async start(): Promise<void> {
    const el = this.doc.createElement('webview') as unknown as WebviewLike;
    el.setAttribute('partition', this.partition);
    el.setAttribute('webpreferences', GUEST_WEBPREFERENCES);
    // Activates Geode's popup deny-and-bridge path (ADR-0014/ADR-0022). Without
    // this, Chromium blocks a guest's window.open() before Geode's own
    // setWindowOpenHandler ever runs, so none of the login-handoff primitives
    // can fire. Every window.open() is still denied — this only makes the
    // denial observable, it does not grant the page anything new.
    el.setAttribute('allowpopups', '');
    el.setAttribute('src', BOOTSTRAP_URL);
    el.style.cssText = `width:${GUEST_WIDTH}px;height:${GUEST_HEIGHT}px;border:0;display:flex;`;
    this.el = el;

    // Install every listener before attaching: `did-attach` and `dom-ready` can
    // fire as the element is inserted, and a missed death is a leaked process.
    this.attachListeners(el);
    this.container.appendChild(el);

    try {
      await this.waitForEvent(el, 'dom-ready', DOM_READY_TIMEOUT_MS);
    } catch {
      const error = new AgentBrowserError({
        code: 'guest_start_timeout',
        message: `The browser page process did not start within ${DOM_READY_TIMEOUT_MS}ms.`,
        retryable: true,
      });
      this.die('crash', error);
      throw error;
    }

    if (this.state === 'creating') this.state = 'ready';
  }

  private attachListeners(el: WebviewLike): void {
    const on = (event: string, handler: (e: Event) => void) => {
      el.addEventListener(event, handler as EventListener);
      this.cleanups.push(() => el.removeEventListener(event, handler as EventListener));
    };

    on('render-process-gone', (event) => {
      const details = (event as unknown as { details?: { reason?: string; exitCode?: number } }).details;
      this.handleCrash(details?.reason, details?.exitCode);
    });
    // Legacy alias on some builds; de-duped by `crashHandled`.
    on('crashed', () => this.handleCrash());

    on('did-fail-load', (event) => {
      const detail = event as unknown as DidFailLoadEventLike;
      // Sub-frame failures and aborted/redirected navigations are normal.
      if (!detail.isMainFrame || detail.errorCode === ERR_ABORTED) return;
      // A main-frame failure is not fatal to the guest; the caller's navigate()
      // promise reports it. Nothing to do here beyond leaving the guest usable.
    });

    // A new document starts with no overlay: re-install (idempotent) so the focus
    // ring tracks from the first frame.
    on('dom-ready', () => {
      void this.paintOverlay();
      void this.installNetworkHook();
    });

    // Buffered on the host, outside the page's JS world, so the page cannot
    // rewrite `console` to hide what it logged. Uncaught errors and unhandled
    // rejections are reported through this same event.
    if (this.devtools) {
      on('console-message', (event) => {
        this.consoleBuffer.push(event as unknown as ConsoleMessageEventLike);
      });
    }

    on('unresponsive', () => this.handleUnresponsive());
    on('responsive', () => this.handleResponsive());

    // Best-effort enforcement of URL policy against navigations the page starts
    // itself. `will-navigate` on the tag is not cancelable from the renderer, so
    // this is detect-and-abort and is inherently racy — the real fix is a
    // main-process guard (gap G2).
    // The console resets on COMMIT, not on start: a navigation that is aborted,
    // blocked or fails never replaces the document, so it must not wipe the log.
    // `did-navigate` fires for top-frame commits only (same-document navigations
    // use `did-navigate-in-page`). Messages the new document logs before this
    // event is delivered to the host can be lost; that is the cost of not
    // clearing early.
    on('did-navigate', (event) => {
      if ((event as unknown as { isMainFrame?: boolean }).isMainFrame === false) return;
      this.consoleBuffer.clear();
    });

    on('did-start-navigation', (event) => {
      const detail = event as unknown as DidNavigateEventLike;
      if (detail.isMainFrame === false) return;
      if (!detail.url || detail.url === BOOTSTRAP_URL) return;
      // The old page's coordinates mean nothing on the next one.
      this.pointer = null;
      const decision = evaluateUrl(detail.url, this.urlPolicy);
      if (decision.allowed) return;
      try {
        el.stop();
        void el.loadURL(BOOTSTRAP_URL).catch(() => {});
      } catch {
        /* the guest may already be gone */
      }
      this.die(
        'detach',
        new AgentBrowserError({
          code: 'navigation_blocked',
          message: `The page tried to navigate to a blocked URL (${detail.url}) and was stopped. ${decision.reason}`,
          retryable: false,
          hint: REFS_INVALIDATED_HINT,
        }),
      );
    });
  }

  private waitForEvent(el: WebviewLike, event: string, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        el.removeEventListener(event, handler as EventListener);
        reject(new Error(`Timed out waiting for ${event}`));
      }, timeoutMs);
      const handler = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener(event, handler as EventListener);
        resolve();
      };
      el.addEventListener(event, handler as EventListener);
    });
  }

  // ── Death ──────────────────────────────────────────────────────────────────

  private handleCrash(reason?: string, exitCode?: number): void {
    if (this.crashHandled) return;
    this.crashHandled = true;
    const detail = [reason, exitCode !== undefined ? `exit code ${exitCode}` : null]
      .filter(Boolean)
      .join(', ');
    this.die(
      'crash',
      new AgentBrowserError({
        code: 'guest_crashed',
        message: `The browser page process died${detail ? ` (${detail})` : ''}.`,
        retryable: true,
        hint: REFS_INVALIDATED_HINT,
      }),
    );
  }

  /**
   * A guest that stops responding gets a grace period, then is destroyed.
   *
   * Waiting indefinitely for `responsive` is not an option: a hung guest pins a
   * renderer process and its descriptors, which is a leak regardless of what the
   * bookkeeping says.
   */
  private handleUnresponsive(): void {
    if (this.unresponsiveTimer || this.state === 'dead' || this.state === 'destroyed') return;
    this.unresponsiveTimer = setTimeout(() => {
      this.unresponsiveTimer = null;
      this.die(
        'hang',
        new AgentBrowserError({
          code: 'guest_hung',
          message: `The page stopped responding for ${UNRESPONSIVE_GRACE_MS}ms and was closed.`,
          retryable: true,
          hint: REFS_INVALIDATED_HINT,
        }),
      );
    }, UNRESPONSIVE_GRACE_MS);
  }

  private handleResponsive(): void {
    if (this.unresponsiveTimer) {
      clearTimeout(this.unresponsiveTimer);
      this.unresponsiveTimer = null;
    }
  }

  /**
   * Transition to dead, fail every outstanding call, and tell the pool.
   *
   * Queued operations are rejected immediately rather than left to hit their own
   * timeouts: letting eight queued calls each wait out a 10-30s deadline turns
   * one crash into minutes of apparent hang.
   */
  private die(reason: GuestEndReason, error: AgentBrowserError): void {
    if (this.state === 'destroyed') return;
    const wasAlive = this.state !== 'dead';
    this.state = 'dead';
    this.failPending(error);
    this.teardownElement();
    if (wasAlive) this.onDied(reason, error);
  }

  private failPending(error: AgentBrowserError): void {
    const aborts = [...this.pendingAborts];
    this.pendingAborts.clear();
    for (const abort of aborts) abort(error);
  }

  private teardownElement(): void {
    if (this.unresponsiveTimer) {
      clearTimeout(this.unresponsiveTimer);
      this.unresponsiveTimer = null;
    }
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        /* removing a listener from a dead element can throw; nothing to do */
      }
    }
    if (this.el) {
      try {
        this.el.remove();
      } catch {
        /* already detached */
      }
      this.el = null;
    }
  }

  /**
   * Reclaim the guest.
   *
   * Synchronous and idempotent by contract: this runs from plugin teardown paths
   * that are not awaited, and `el.remove()` destroys the WebContents immediately.
   * The destructive behaviour that bites the Web Viewer is the feature here.
   */
  destroy(reason: GuestEndReason): void {
    if (this.state === 'destroyed') return;
    const error = new AgentBrowserError({
      code: reason === 'crash' || reason === 'hang' ? 'guest_crashed' : 'destroyed_during_call',
      message: `The browser session was closed (${reason}).`,
      retryable: true,
      hint: REFS_INVALIDATED_HINT,
    });
    this.failPending(error);
    this.teardownElement();
    this.state = 'destroyed';
  }

  // ── Operations ─────────────────────────────────────────────────────────────

  /**
   * Run `fn` with exclusive access to the guest.
   *
   * Serialising matters because two tool calls in one turn could otherwise
   * interleave a navigation with a snapshot and produce refs describing a page
   * that is no longer loaded.
   */
  private enqueue<T>(fn: () => Promise<T>, opts: { human?: boolean } = {}): Promise<T> {
    if (this.userDriving && !opts.human) {
      return Promise.reject(
        new AgentBrowserError({
          code: 'user_in_control',
          message: 'A person has taken over this browser (for example to sign in). Wait for them to return control, then re-snapshot the page.',
          retryable: true,
          hint: REFS_INVALIDATED_HINT,
        }),
      );
    }
    if (this.state === 'destroyed' || this.state === 'dead') {
      return Promise.reject(
        new AgentBrowserError({
          code: 'destroyed_during_call',
          message: 'The browser session is no longer available.',
          retryable: true,
          hint: REFS_INVALIDATED_HINT,
        }),
      );
    }
    if (this.queueDepth >= OP_QUEUE_DEPTH) {
      return Promise.reject(
        new AgentBrowserError({
          code: 'queue_depth_exceeded',
          message: `Too many browser operations are already queued (limit ${OP_QUEUE_DEPTH}).`,
          retryable: true,
        }),
      );
    }

    this.queueDepth += 1;
    const enqueuedAt = this.now();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const abort = (error: AgentBrowserError) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      this.pendingAborts.add(abort);

      const run = async (): Promise<void> => {
        try {
          if (settled) return;
          if (this.now() - enqueuedAt > QUEUE_WAIT_MS) {
            throw new AgentBrowserError({
              code: 'queue_timeout',
              message: `The browser operation waited more than ${QUEUE_WAIT_MS}ms behind other work.`,
              retryable: true,
            });
          }
          if (!this.isAlive()) {
            throw new AgentBrowserError({
              code: 'destroyed_during_call',
              message: 'The browser session ended before this operation ran.',
              retryable: true,
              hint: REFS_INVALIDATED_HINT,
            });
          }
          this.state = 'busy';
          const value = await fn();
          if (settled) return;
          settled = true;
          this.lastUsedAt = this.now();
          resolve(value);
        } catch (error) {
          if (settled) return;
          settled = true;
          reject(this.classifyError(error));
        } finally {
          this.pendingAborts.delete(abort);
          this.queueDepth -= 1;
          if (this.state === 'busy') this.state = 'ready';
        }
      };

      // `.then(run, run)` so one failed operation does not stall the queue.
      this.chain = this.chain.then(run, run);
    });
  }

  /** Navigate, enforcing URL policy before the request leaves. */
  navigate(url: string): Promise<{ url: string; title: string }> {
    const decision = evaluateUrl(url, this.urlPolicy);
    if (!decision.allowed) {
      return Promise.reject(
        new AgentBrowserError({
          code: 'navigation_blocked',
          message: decision.reason,
          retryable: false,
        }),
      );
    }
    return this.enqueue(async () => {
      const el = this.requireElement();
      this.navCount += 1;
      await withTimeout(
        el.loadURL(decision.url),
        NAV_TIMEOUT_MS,
        () =>
          new AgentBrowserError({
            code: 'navigation_timeout',
            message: `The page did not finish loading within ${NAV_TIMEOUT_MS}ms.`,
            retryable: true,
          }),
        () => {
          try {
            el.stop();
          } catch {
            /* guest may be gone */
          }
        },
      );
      return { url: safeUrl(el), title: safeTitle(el) };
    });
  }

  /**
   * Resize the guest's viewport, enforcing policy before anything is enqueued.
   *
   * Sets `style.width`/`style.height` individually rather than overwriting
   * `style.cssText`, so the `border`/`display` set once in `start()` survive.
   * Awaits the same settle delay `capture()` uses so a subsequent
   * snapshot/screenshot reflects the new layout rather than racing it.
   */
  resize(width: number, height: number): Promise<{ width: number; height: number }> {
    const decision = evaluateViewport(width, height);
    if (!decision.ok) {
      return Promise.reject(
        new AgentBrowserError({
          code: 'invalid_viewport',
          message: decision.reason,
          retryable: false,
        }),
      );
    }
    return this.enqueue(async () => {
      const el = this.requireElement();
      el.style.width = `${decision.width}px`;
      el.style.height = `${decision.height}px`;
      this.width = decision.width;
      this.height = decision.height;
      await new Promise((resolve) => setTimeout(resolve, COMPOSITE_SETTLE_MS));
      return { width: decision.width, height: decision.height };
    });
  }

  /**
   * Remember where the agent just acted so frames show a cursor marker there.
   * `click` additionally makes the next frames show a short ripple.
   */
  markAgentPointer(x: number, y: number, click: boolean): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this.pointer = { x: Math.round(x), y: Math.round(y), clickAt: click ? this.now() : null };
  }

  /**
   * Paint the agent overlay (cursor, ripple, focus ring) into the page.
   *
   * Goes straight to the element rather than through `runScript`: it must not
   * consume SCRIPT_BUDGET, queue behind agent work, or be refused while a person
   * is driving. Any failure (page navigating, guest gone) is swallowed: a frame
   * without the overlay is far better than no frame.
   */
  private async paintOverlay(): Promise<void> {
    const el = this.el;
    if (!el || !this.isAlive()) return;
    try {
      await withTimeout(
        el.executeJavaScript(buildOverlayScript(this.overlayKey, { pointer: this.pointer, now: this.now() }), false),
        OVERLAY_TIMEOUT_MS,
        () => new AgentBrowserError({ code: 'script_timeout', message: 'overlay paint timed out', retryable: true }),
      );
    } catch {
      /* best effort */
    }
  }

  /**
   * Read the buffered console log. Goes through the operation queue so it obeys
   * the same refusals as any other agent call (a person has taken over, the
   * guest is dead) without touching the page.
   */
  readConsole(options: ConsoleReadOptions = {}): Promise<ConsoleReadResult & { url: string }> {
    return this.enqueue(async () => {
      const el = this.requireElement();
      return { ...this.consoleBuffer.read(options), url: safeUrl(el) };
    });
  }

  /**
   * Install the network hook straight on the element, like the overlay: it must
   * not consume SCRIPT_BUDGET or be refused while a person is driving. Best
   * effort; a page that is mid-navigation simply gets it on its next dom-ready.
   */
  private async installNetworkHook(): Promise<void> {
    const el = this.el;
    if (!this.devtools || !el || !this.isAlive()) return;
    try {
      await withTimeout(
        el.executeJavaScript(buildNetworkInstallScript(this.networkKey), false),
        OVERLAY_TIMEOUT_MS,
        () => new AgentBrowserError({ code: 'script_timeout', message: 'network hook install timed out', retryable: true }),
      );
    } catch {
      /* best effort */
    }
  }

  /** The webview's own current URL (host-read, not page-supplied). Empty when unavailable. */
  currentUrl(): string {
    const el = this.el;
    return el ? safeUrl(el) : '';
  }

  /** Run a script string in the page and return its value. */
  runScript(code: string): Promise<unknown> {
    return this.enqueue(async () => {
      const el = this.requireElement();
      this.scriptCount += 1;
      return withTimeout(
        el.executeJavaScript(code, false),
        SCRIPT_TIMEOUT_MS,
        () =>
          new AgentBrowserError({
            code: 'script_timeout',
            message: `The page did not respond to an injected script within ${SCRIPT_TIMEOUT_MS}ms.`,
            retryable: true,
          }),
      );
    });
  }

  /**
   * Capture the guest viewport as PNG bytes.
   *
   * The guest must be composited for this to work at all — a parked, culled
   * layer has no frame, and `capturePage()` then rejects with `UnknownVizError`
   * or, in a hidden window, never settles. So the container is moved on-screen
   * (behind the app, inert) for the duration, given a moment to actually draw,
   * and parked again in a `finally` so a failure cannot strand it in view.
   */
  capture(
    maxWidth = GUEST_WIDTH,
    opts: { human?: boolean; format?: ScreenshotFormat; quality?: number } = {},
  ): Promise<Uint8Array> {
    return this.enqueue(async () => {
      const el = this.requireElement();
      this.captureCount += 1;
      this.captureSurface?.begin();
      try {
        await this.paintOverlay();
        // A fixed delay rather than requestAnimationFrame: rAF does not fire in
        // a window that is not being drawn, which is one of the states this
        // needs to survive.
        await new Promise((resolve) => setTimeout(resolve, COMPOSITE_SETTLE_MS));
        const image = await withTimeout(
          el.capturePage(),
          CAPTURE_TIMEOUT_MS,
          () =>
            new AgentBrowserError({
              code: 'capture_timeout',
              message: `The page screenshot did not complete within ${CAPTURE_TIMEOUT_MS}ms.`,
              retryable: true,
            }),
        );
        const sized = maxWidth < GUEST_WIDTH ? image.resize({ width: maxWidth }) : image;
        if (opts.format === 'jpeg' && typeof sized.toJPEG === 'function') {
          return sized.toJPEG(opts.quality ?? DEFAULT_SCREENSHOT_JPEG_QUALITY);
        }
        return sized.toPNG();
      } finally {
        this.captureSurface?.end();
      }
    }, opts);
  }

  /**
   * Forward a synthetic input event straight to the guest's WebContents.
   *
   * Deliberately bypasses `enqueue()` — this exists for the login-handoff
   * "take control" UI (ADR-0014), which forwards a human's clicks/keystrokes at
   * interactive latency and never competes with an MCP tool call: MCP tools
   * only ever address the *primary* guest, and this method is only ever called
   * on a dedicated login guest. Best-effort by design: there is no caller
   * awaiting a typed result, so a dead or detached guest simply drops the event
   * rather than raising for a UI action that has nothing to retry.
   */
  sendInputEvent(event: GuestInputEvent): void {
    if (!this.isAlive()) return;
    try {
      this.el?.sendInputEvent(event);
    } catch {
      /* best effort; the guest may have died between the check and the call */
    }
  }

  /**
   * Focus the guest's own WebContents.
   *
   * Called once when a login handoff begins, so the first forwarded keystroke
   * lands in the page rather than nowhere. Best-effort for the same reason as
   * `sendInputEvent`.
   */
  focus(): void {
    if (!this.isAlive()) return;
    try {
      this.el?.focus();
    } catch {
      /* best effort */
    }
  }

  /**
   * Turn an unexpected rejection into an honest error.
   *
   * The distinction is worth the extra check: an operation can fail while the
   * page is perfectly healthy. `capturePage()` on an uncomposited guest rejects
   * with `UnknownVizError` even though the guest is sitting there `ready` —
   * calling that a crash tells the agent every element ref it holds is dead and
   * throws away a working session for nothing.
   */
  private classifyError(error: unknown): AgentBrowserError {
    if (error instanceof AgentBrowserError) return error;
    const message = error instanceof Error ? error.message : String(error);
    if (this.isAlive()) {
      return new AgentBrowserError({ code: 'operation_failed', message, retryable: true });
    }
    return new AgentBrowserError({
      code: 'guest_crashed',
      message,
      retryable: true,
      hint: REFS_INVALIDATED_HINT,
    });
  }

  private requireElement(): WebviewLike {
    const el = this.el;
    if (!el) {
      throw new AgentBrowserError({
        code: 'destroyed_during_call',
        message: 'The browser session is no longer available.',
        retryable: true,
        hint: REFS_INVALIDATED_HINT,
      });
    }
    return el;
  }
}

function safeUrl(el: WebviewLike): string {
  try {
    return el.getURL();
  } catch {
    return '';
  }
}

function safeTitle(el: WebviewLike): string {
  try {
    return el.getTitle();
  } catch {
    return '';
  }
}

/**
 * Race `promise` against a deadline.
 *
 * `onTimeout` runs only on the timeout path, so a navigation can be stopped
 * without also firing when the call succeeds normally.
 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  makeError: () => AgentBrowserError,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      reject(makeError());
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
