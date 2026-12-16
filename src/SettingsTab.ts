import { isValidOverviewPath } from './projectOverview';
import { AGENT_HARNESSES, agentHarnessLabel, effectiveExtraEnv, isAgentHarness, parseExtraEnv, type AgentHarness } from './types';
import {
  resolveHarnessDefaultModel,
  resolveHarnessPermissionModeOverride,
  setHarnessDefaultModel,
  setHarnessPermissionModeOverride,
} from './harnessSettings';
import { normalizeToolCallStyle } from './toolNameUtils';
import { buildClaudeModelOptions } from './modelOptions';
import { App, Menu, Modal, Notice, Platform, PluginSettingTab, SecretComponent, Setting, setIcon } from 'obsidian';
import type { ButtonComponent, TextComponent } from 'obsidian';
import type ClaudeThreadsPlugin from './main';
import { deepLinkScheme } from './hostEnvironment';
import { DEFAULT_VAULT_FOLDER } from './productIdentity';
import { DEFAULT_VISIBLE_ARTIFACT_ROOT, sanitizeVisibleRootName } from './artifactStorage';
import type { PluginSettings, Project, LayoutDensity, ProviderMode, ScheduledItem, ScheduledItemSchedule, SkillSource, RunEvent, OAuthMcpState, RemoteDaemonConfig, RemoteHostToolsSettings } from './types';
import { daemonWsUrl, probeDaemon, type ProbeWorkspaces } from './remote/DaemonClient';
import { daemonUseDenial, harnessDenyReason, hostExecState, mobileRemoteAccessAllowed, policyTargetOfDaemon } from './managedPolicy';
import { LOCAL_DAEMON_ID } from './localDaemon/spec';
import { connectionPill } from './remote/connectionPill';
import {
  RUN_ON_LOCAL_TARGET,
  excludeRunOnPriority,
  includeRunOnPriority,
  moveRunOnPriority,
  normalizeRunOnPriority,
  pruneRunOnPriority,
} from './remote/runOn';
import { resolveSkillsSyncMode } from './remote/skillsSync';
import { adminTokenSecretNameFor, remoteOAuthTokenSecretNameFor, checkDaemonInput, checkVaultMappingInput, concurrentTurnsNote, concurrentTurnsWarning, describeRunning, describeTest, parseConcurrentTurns, plainTransportWarning, tokenSecretNameFor, uniqueDaemonId, type DaemonTestOutcome } from './remote/daemonConfig';
import { addNamedRow, buildPickerRows, checkAddByName, mergeSavedEntries, selectedEntries, type PickerRow, type PushableSecretSources } from './remote/pushedSecretPicker';
import { applyDiscovery, describeVaultPick, pickVaultWorkspace, workspaceLabel } from './remote/workspaceChoice';
import { createPluginWebSocketFactory } from './remote/pluginWebSocket';
import { renderLocalDaemonPanel } from './localDaemon/localDaemonPanel';
import { visibleDaemons } from './localDaemon/registration';
import { renderMcpRunsOn, type RunsOnHost } from './mcpRunsOn';
import { renderHostToolsAvailability, type AvailabilityHost } from './hostToolsAvailability';
import {
  HOST_TOOL_GROUPS, customRoutes, describeCustomRoute, hostToolsSettingsFrom, isGroupOn, isServerOn, proxiedServerNames,
  removeRoute, setGroupAvailable, setHostToolsEnabled, setMcpSent, setServerAvailable,
} from './hostToolsChecklist';
import { removeHostExecPrefixForDaemon } from './hostExecPrefix';
export { hostToolsSettingsFrom };
import { DESCRIBE_REMOVE } from './localDaemon/view';
import { serializeKey } from './stt';
import { debugLog, setDebugLogging } from './logger';
import { telemetry } from './telemetry';
import { secretStorageKey } from './secretUtils';
import { describeSkillSourceCount } from './skillSourceMenu';
import type { KanbanView } from './KanbanView';
import type { AgentDashboard } from './AgentDashboard';
import type { McpServerEntry } from './mcpServerStore';
// Value import is mobile-safe: mcpServerStore's only value dependency is zod
// (pure JS, no Node built-ins), so this adds nothing to module-init that
// Obsidian Mobile's require() interceptor would return null for.
// See test/unit/bundle-safety.test.ts.
import { mcpRegistrationSchema, listMcpServers, deleteMcpServer, findUnresolvedPlaceholders } from './mcpServerStore';
import { OAUTH_MCP_PRESETS } from './oauthMcpPresets';
import type { OAuthMcpPreset } from './oauthMcpPresets';
import { classifyScheduledItems, describeScheduledExecution, formatNextOccurrence } from './scheduledWorkView';
import { checkAwsCredentialsNow, reauthenticateAws, resolveSignInProfile } from './awsReauth';
import { formatToolName } from './toolNameUtils';
import { describeMcpServer } from './mcpStatus';
import { kvRowsToRecord, missingSecretRefs, validateKvName, validateRemoteForm, validateStdioForm } from './mcpFormModel';
import { buildMcpRows, stripScheme, describeMcpHealth, describeRunsOn, unconnectedPresets, type McpRowModel } from './mcpServerRows';
import { promptConfirm } from './confirmModal';
import { describeRepo, formatRepoLines, parseRepoLines, type RemoteReposSource } from './remote/repos';
import { LIMITS_NEEDS_ADMIN, type LimitsLoad, type RemoteLimitsSource } from './remote/limits';
import type { McpServerStatusEntry } from './ClaudeSession';
import { removeRemoteAlwaysAllow } from './remoteAlwaysAllow';

// View-type string constants, mirrored as local literals (see main.ts) so referencing
// them never triggers a static import of the desktop-only KanbanView/AgentDashboard
// modules, which transitively pull in Node built-ins and the Claude Agent SDK. A value
// import here loads those modules at bundle-init on every platform, bypassing the
// Platform.isMobile guard in main.ts and crashing the plugin on Obsidian Mobile.
const KANBAN_VIEW_TYPE = 'claude-threads:kanban';
const AGENT_VIEW_TYPE = 'claude-threads:agents';

// ───────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Returns true when the Web Viewer core plugin is enabled.
 * The Web Viewer's internal plugin ID in Obsidian's core plugin registry is "webviewer".
 */
function formatOAuthDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

/**
 * The one place an OAuth MCP connection is attempted from the settings UI: the
 * Add MCP server modal and the Quick connect rows both go through it, so they
 * validate against the shared schema and call `OAuthMcpRegistry.registerServer()`
 * identically. The typed secret is passed separately because
 * `mcpRegistrationSchema` rejects literal secrets (it is for the agent tool
 * path, whose arguments are logged); the registry puts it in the OS keychain.
 */
export async function connectOAuthMcpServer(
  registry: NonNullable<ClaudeThreadsPlugin['oauthMcpRegistry']>,
  entry: { name: string; url: string; scopes?: string; tools?: { allow?: string[]; deny?: string[] }; clientId?: string; authorizationServerUrl?: string; redirectUri?: string; grantType?: 'client_credentials'; audience?: string },
  clientSecret?: string,
): Promise<{ success: boolean; message: string }> {
  const parsed = mcpRegistrationSchema.safeParse({ ...entry, type: 'oauth' });
  if (!parsed.success) return { success: false, message: parsed.error.issues[0]?.message ?? 'Invalid OAuth MCP configuration.' };
  try {
    return await registry.registerServer({
      name: entry.name,
      url: entry.url,
      scopes: entry.scopes,
      tools: entry.tools,
      clientId: entry.clientId,
      ...(clientSecret ? { clientSecret } : {}),
      authorizationServerUrl: entry.authorizationServerUrl,
      redirectUri: entry.redirectUri,
      grantType: entry.grantType,
      audience: entry.audience,
    });
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Asks for the credentials a no-DCR preset cannot connect without, then hands
 * them to `onConnect`. Stays open on failure so a typo does not cost the user
 * the note and setup link.
 */
export class OAuthPresetCredentialsModal extends Modal {
  constructor(
    app: App,
    private preset: OAuthMcpPreset,
    private onConnect: (credentials: { clientId: string; clientSecret?: string }) => Promise<{ success: boolean; message: string }>,
  ) { super(app); }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: `Connect ${this.preset.label}` });
    const note = contentEl.createEl('p', { cls: 'ct-modal-desc' });
    if (this.preset.notes) note.createEl('span', { text: this.preset.notes + ' ' });
    if (this.preset.setupUrl) note.createEl('a', { text: 'Create the app', href: this.preset.setupUrl });

    contentEl.createEl('label', { text: 'Client ID (required)', cls: 'ct-modal-label' });
    const clientIdInput = contentEl.createEl('input', { type: 'text', cls: 'ct-modal-input' });
    let secretInput: HTMLInputElement | undefined;
    if (this.preset.requiresClientSecret) {
      contentEl.createEl('label', { text: 'Client secret (stored in the OS keychain)', cls: 'ct-modal-label' });
      secretInput = contentEl.createEl('input', { type: 'password', cls: 'ct-modal-input' });
      secretInput.autocomplete = 'off';
    }
    const errorEl = contentEl.createEl('p', { cls: 'ct-modal-error' });
    errorEl.style.display = 'none';
    const row = contentEl.createDiv('ct-modal-button-row');
    const cancelBtn = row.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());
    const connectBtn = row.createEl('button', { text: 'Connect', cls: 'mod-cta' });

    let connecting = false;
    const submit = async () => {
      if (connecting) return;
      const clientId = clientIdInput.value.trim();
      const clientSecret = secretInput?.value;
      const fail = (msg: string) => { errorEl.textContent = msg; errorEl.style.display = ''; };
      errorEl.style.display = 'none';
      if (!clientId) { fail('Client ID is required.'); return; }
      if (this.preset.requiresClientSecret && !clientSecret) { fail('Client secret is required.'); return; }
      connecting = true;
      connectBtn.setAttribute('disabled', 'true');
      connectBtn.textContent = 'Connecting…';
      const result = await this.onConnect({ clientId, ...(clientSecret ? { clientSecret } : {}) });
      connecting = false;
      connectBtn.removeAttribute('disabled');
      connectBtn.textContent = 'Connect';
      if (!result.success) { fail(result.message || 'Could not connect this OAuth MCP server.'); return; }
      this.close();
    };
    connectBtn.addEventListener('click', () => { void submit(); });
    clientIdInput.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') void submit(); });
    setTimeout(() => clientIdInput.focus(), 50);
  }

  onClose(): void { this.contentEl.empty(); }
}

/** Status dot color + human-readable label for one OAuth MCP server row. */
export function describeOAuthMcpStatus(state: OAuthMcpState | undefined): { label: string; tone: 'green' | 'yellow' | 'red' | 'grey' } {
  if (!state) return { label: 'Not configured', tone: 'grey' };
  // A client_credentials connection renews itself from the stored secret with no
  // user involved, so an approaching expiry is routine rather than something to
  // warn about, and a broken one needs a new secret — not a trip through a
  // consent screen that this grant never had.
  const selfRenewing = state.grantType === 'client_credentials';
  if (state.status === 'connected') {
    if (state.accessTokenExpiresAt !== undefined) {
      const remaining = state.accessTokenExpiresAt - Date.now();
      if (selfRenewing) return { label: `Connected · renews in ${formatOAuthDuration(remaining)}`, tone: 'green' };
      // Past expiry with no refresh token nothing can renew it, so this is not
      // "expiring soon" — the connection is already dead and only consent fixes it.
      if (remaining <= 0 && !state.hasRefreshToken) return { label: 'Needs re-authorization', tone: 'red' };
      // Past expiry but renewable: the background renewal timer did not get to run
      // (app closed, machine asleep). The next request renews it.
      if (remaining <= 0) return { label: 'Token expired · renews on next use', tone: 'yellow' };
      if (remaining < 15 * 60_000) return { label: 'Expires soon', tone: 'yellow' };
      // A token that will simply run out is worth saying so: the provider issued no refresh token.
      if (!state.hasRefreshToken) return { label: `Expires in ${formatOAuthDuration(remaining)} · no refresh token`, tone: 'yellow' };
      return { label: `Connected · expires in ${formatOAuthDuration(remaining)}`, tone: 'green' };
    }
    return { label: 'Connected', tone: 'green' };
  }
  return { label: selfRenewing ? 'Needs new credentials' : 'Needs re-authorization', tone: 'red' };
}

/** Whether a row should lead with its Re-authorize button: anything short of healthy, including "Expires soon". */
export function oauthMcpNeedsAttention(status: { tone: 'green' | 'yellow' | 'red' | 'grey' }): boolean {
  return status.tone === 'yellow' || status.tone === 'red';
}

type ProgressButton = { setDisabled(disabled: boolean): unknown; setButtonText(text: string): unknown };

/**
 * Runs the consent flow again for an existing connection. The button shows
 * progress and re-enables on failure; `onDone` repaints the lists on success.
 */
async function reauthorizeFromSettings(
  registry: ClaudeThreadsPlugin['oauthMcpRegistry'],
  name: string,
  btn: ProgressButton,
  idleLabel: string,
  onDone: () => void,
): Promise<void> {
  if (!registry) { new Notice('OAuth MCP is unavailable in this context.'); return; }
  btn.setDisabled(true); btn.setButtonText('Authorizing…');
  let result: { success: boolean; message: string };
  try {
    result = await registry.reauthorize(name);
  } catch (err) {
    result = { success: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (result.success) {
    new Notice(`Re-authorized "${name}".`);
    onDone();
  } else {
    new Notice(result.message || `Could not re-authorize "${name}".`);
    btn.setDisabled(false); btn.setButtonText(idleLabel);
  }
}

export function isWebViewerEnabled(app: App): boolean {
  type InternalPlugins = { plugins: Record<string, { enabled: boolean }> };
  return (app as unknown as { internalPlugins: InternalPlugins })
    .internalPlugins?.plugins?.['webviewer']?.enabled === true;
}

function generateRoomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function formatRoomIdAsCode(roomId: string): string {
  // Format as XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 8) {
    groups.push(roomId.slice(i, i + 8).toUpperCase());
  }
  return groups.join('-');
}

function maskOpenAiKey(key: string | null | undefined): string {
  if (!key) return 'No key set';
  if (key.length <= 12) return '••••••••';
  return key.slice(0, 8) + '…' + key.slice(-4);
}

/**
 * How much protection the running host's `app.secretStorage` actually gives a
 * stored secret.
 *
 *  - `encrypted`  — the host confirmed encrypted storage (Obsidian: the OS keychain).
 *  - `plaintext`  — the host confirmed it has none. Under Geode today,
 *                   `secretStorage` persists values as plaintext in
 *                   `localStorage` and `isEncryptionAvailable()` returns false.
 *  - `unknown`    — the host does not expose `isEncryptionAvailable` (it is newer
 *                   than the `SecretStorage` typings the plugin builds against),
 *                   or the call threw. Never treated as `encrypted`: the point of
 *                   this is not to promise protection the host has not confirmed.
 */
export type SecretStorageProtection = 'encrypted' | 'plaintext' | 'unknown';

/**
 * The sentence shown under any setting that writes to `app.secretStorage`,
 * describing where the value really lands on this host.
 *
 * The plugin used to say "Stored in your OS keychain." unconditionally, which is
 * simply untrue on a host without encrypted secret storage. Accurate, not
 * alarming: the non-`encrypted` wording says where the value goes and stops
 * short of calling it a vulnerability, because for a local-first vault it is the
 * same trust boundary as the vault's own files.
 */
export function describeSecretStorage(protection: SecretStorageProtection): string {
  switch (protection) {
    case 'encrypted':
      return 'Stored in your OS keychain.';
    case 'plaintext':
      return 'This app has no encrypted secret storage, so the value is kept in its local app data rather than your OS keychain.';
    default:
      return 'Stored by this app’s secret storage; it could not confirm that your OS keychain is used.';
  }
}

/**
 * Write host-accurate secret-storage copy into `el`, then correct it in place
 * once the host answers.
 *
 * Every caller renders synchronously (`PluginSettingTab.display`, `Modal.onOpen`)
 * while the answer is async, so `compose` runs twice: first with the
 * "could not confirm" wording, then with the truth. Starting pessimistic is the
 * point — a slow or missing probe leaves an accurate description on screen, never
 * a keychain promise the host does not keep.
 *
 * `compose` takes the storage sentence and returns the full string, so each site
 * keeps its own surrounding claims (injection, data.json) while the keychain
 * question itself is answered in exactly one place.
 */
export function applySecretStorageCopy(
  app: App,
  el: HTMLElement,
  compose: (storageSentence: string) => string,
): void {
  el.textContent = compose(describeSecretStorage('unknown'));
  void probeSecretStorageProtection(app).then((protection) => {
    el.textContent = compose(describeSecretStorage(protection));
  });
}

/**
 * Open the host's secret picker and hand the chosen secret name to `onPicked`
 * (empty string when the user picked nothing).
 *
 * `SecretComponent` has no "open" method, so the only way in is to render it
 * into a hidden container and click the control it draws. That container is the
 * caller's to clean up, and every failure path has to take it back down — which
 * is why `opened` gates the `finally` rather than the happy path removing it
 * inline (there the picker itself owns the container until `onChange` fires).
 *
 * The construction is wrapped because hosts disagree about the signature.
 * Obsidian's is `(app, containerEl)`; Geode's shim currently takes the
 * container alone, so `app` lands where the container is expected and the
 * constructor dies on `container.appendChild is not a function` — synchronously,
 * inside a click handler. Unguarded that is a dead button: no picker, no
 * message, and a leaked hidden div, because the removal sat past the throw. A
 * host mismatch now degrades to a Notice that points at the manual entry path,
 * with the underlying error kept in the debug log.
 */
export function openSecretPicker(app: App, onPicked: (secretName: string) => void): void {
  const tmp = document.body.createDiv();
  tmp.style.display = 'none';
  let opened = false;
  try {
    const picker = new SecretComponent(app, tmp);
    picker.onChange((secretName: string) => {
      tmp.remove();
      onPicked(secretName);
    });
    // SecretComponent renders a button — click it immediately to open the picker
    const inner = tmp.querySelector('button, input') as HTMLElement | null;
    if (!inner) throw new Error('SecretComponent rendered no control to click');
    inner.click();
    opened = true;
  } catch (err) {
    debugLog('[ClaudeThreads] secret picker unavailable on this host:', String(err));
    new Notice('The secret picker isn’t available on this host — use “Set key” to enter the key directly.');
  } finally {
    if (!opened) tmp.remove();
  }
}

/**
 * Ask the host whether its secret storage is encrypted.
 *
 * `isEncryptionAvailable` is duck-typed rather than called straight off the
 * type: it is absent from the `SecretStorage` typings the plugin builds against
 * and from older hosts at runtime, and "is this a function?" is the only safe
 * test (same posture as AttachmentWriter's host-bridge detection). Both a
 * missing method and a throwing one resolve to `unknown`, never `encrypted`.
 */
export async function probeSecretStorageProtection(app: App): Promise<SecretStorageProtection> {
  type ProbedSecretStorage = { isEncryptionAvailable?: () => boolean | Promise<boolean> };
  let probe: ProbedSecretStorage['isEncryptionAvailable'];
  try {
    probe = (app.secretStorage as unknown as ProbedSecretStorage | undefined)?.isEncryptionAvailable;
  } catch {
    return 'unknown';
  }
  if (typeof probe !== 'function') return 'unknown';
  try {
    return (await probe.call(app.secretStorage)) ? 'encrypted' : 'plaintext';
  } catch (err) {
    debugLog('[ClaudeThreads] secretStorage.isEncryptionAvailable failed:', String(err));
    return 'unknown';
  }
}

function formatScheduleDescription(schedule: ScheduledItemSchedule, gated = false): string {
  const activeHoursSuffix = schedule.activeHours
    ? ` (${schedule.activeHours.start}-${schedule.activeHours.end} only)`
    : '';
  // Flag items with a deterministic pre-check gate so it's visible at a glance
  // which scheduled tasks may skip a cycle without spawning a thread.
  const gatedSuffix = gated ? ' · gated' : '';

  if (schedule.type === 'interval') {
    const secs = schedule.intervalSeconds ?? 0;
    let base: string;
    if (secs >= 86400) base = `Every ${Math.round(secs / 86400)} day(s)`;
    else if (secs >= 3600) base = `Every ${Math.round(secs / 3600)} hour(s)`;
    else if (secs >= 60) base = `Every ${Math.round(secs / 60)} minute(s)`;
    else base = `Every ${secs}s`;
    return base + activeHoursSuffix + gatedSuffix;
  }
  if (schedule.type === 'daily') return `Daily at ${schedule.timeOfDay ?? '?'}` + activeHoursSuffix + gatedSuffix;
  if (schedule.type === 'weekly') {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const days = (schedule.daysOfWeek ?? []).map((d) => dayNames[d] ?? d).join(', ');
    return `Weekly on ${days} at ${schedule.timeOfDay ?? '?'}` + activeHoursSuffix + gatedSuffix;
  }
  if (schedule.type === 'once') {
    const when = schedule.fireAt ? new Date(schedule.fireAt).toLocaleString() : '?';
    return `Once at ${when}` + activeHoursSuffix + gatedSuffix;
  }
  return 'Unknown schedule';
}

/** Short human label for a run-history outcome, used in the Settings history list. */
function runOutcomeLabel(outcome: RunEvent['outcome']): string {
  switch (outcome) {
    case 'fired':
      return 'Fired';
    case 'skipped-gate':
      return 'Skipped (gate)';
    case 'skipped-active-hours':
      return 'Skipped (off-hours)';
    case 'skipped-busy':
      return 'Skipped (still running)';
    case 'error':
      return 'Error';
    default:
      return outcome;
  }
}

/** Optional trailing detail for a run-history entry (gate exit code, error/annotation note). */
function runOutcomeDetail(event: RunEvent): string {
  if (event.note) return event.note;
  if (event.outcome === 'skipped-gate' && event.gateExitCode !== undefined) {
    return `exit ${event.gateExitCode}`;
  }
  return '';
}

/**
 * Render a collapsible run-history summary for a scheduled item beneath its
 * settings row. Shows fired/skipped/error counts over the retained window and,
 * when expanded, the most recent outcomes newest-first. No-op when the item has
 * never run.
 */
function renderRunHistory(container: HTMLElement, history: RunEvent[]): void {
  if (history.length === 0) return;

  const fired = history.filter((e) => e.outcome === 'fired').length;
  const skipped = history.filter(
    (e) =>
      e.outcome === 'skipped-gate' ||
      e.outcome === 'skipped-active-hours' ||
      e.outcome === 'skipped-busy',
  ).length;
  const errored = history.filter((e) => e.outcome === 'error').length;

  const parts: string[] = [`${fired} fired`];
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (errored > 0) parts.push(`${errored} error${errored === 1 ? '' : 's'}`);

  const details = container.createEl('details', { cls: 'ct-run-history' });
  details.createEl('summary', {
    cls: 'ct-run-history-summary',
    text: `Run history — ${parts.join(' · ')} (last ${history.length})`,
  });

  const list = details.createEl('ul', { cls: 'ct-run-history-list' });
  // Newest first; cap the rendered rows so a long history stays scannable.
  const recent = history.slice(-20).reverse();
  for (const event of recent) {
    const li = list.createEl('li', { cls: 'ct-run-history-entry' });
    li.createEl('span', {
      cls: `ct-run-outcome ct-run-outcome-${event.outcome}`,
      text: runOutcomeLabel(event.outcome),
    });
    li.createEl('span', { cls: 'ct-run-when', text: new Date(event.ts).toLocaleString() });
    const detail = runOutcomeDetail(event);
    if (detail) li.createEl('span', { cls: 'ct-run-detail', text: detail });
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Modals
// ───────────────────────────────────────────────────────────────────────────

/** Modal for entering a new OpenAI API key directly. */
class OpenAiKeyModal extends Modal {
  constructor(app: App, private onSaved: () => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl('h2', { text: 'OpenAI API key' });
    contentEl.createEl('p', {
      text: 'Paste your API key from platform.openai.com/api-keys',
      cls: 'setting-item-description',
    });

    const input = contentEl.createEl('input', {
      type: 'password',
      placeholder: 'sk-…',
      cls: 'ct-modal-input',
    });

    const buttonRow = contentEl.createDiv('ct-modal-button-row');

    const cancelBtn = buttonRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = buttonRow.createEl('button', { text: 'Save', cls: 'mod-cta' });
    saveBtn.addEventListener('click', () => {
      const trimmed = input.value.trim();
      if (!trimmed) return;
      this.app.secretStorage.setSecret('openai-api-key', trimmed);
      this.close();
      this.onSaved();
    });

    // Allow Enter to save
    input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') saveBtn.click();
    });

    // Focus the input after the modal animates in
    setTimeout(() => input.focus(), 50);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** One line per MCP server; anything not connected is flagged so a dead server is visible without opening a thread. */
export function renderMcpServerStatus(el: HTMLElement, servers: readonly McpServerStatusEntry[]): void {
  el.empty();
  el.createDiv({ cls: 'setting-item-description ct-remote-mcp-heading', text: servers.length ? 'MCP servers (from the latest session)' : 'No MCP servers in the latest session' });
  const list = el.createEl('ul', { cls: 'ct-remote-mcp-list', attr: { 'aria-label': 'MCP server status' } });
  for (const server of servers) {
    const d = describeMcpServer(server);
    list.createEl('li', { cls: `ct-remote-mcp-item ${d.ok ? 'ct-remote-mcp-item--ok' : 'ct-remote-mcp-item--bad mod-warning'}`, text: d.text });
  }
}

/**
 * Add / edit one remote daemon. The token is written to the keychain
 * (`app.secretStorage`) under a name derived from the daemon id and never to
 * data.json; leaving the token blank while editing keeps the stored one.
 */
export class RemoteDaemonModal extends Modal {
  private readonly onCloseCallbacks: Array<() => void> = [];

  constructor(
    app: App,
    private readonly existing: RemoteDaemonConfig | null,
    private readonly all: readonly RemoteDaemonConfig[],
    private readonly vaultRoot: string,
    private readonly actions: {
      test(candidate: RemoteDaemonConfig, typedToken: string): Promise<DaemonTestOutcome>;
      save(config: RemoteDaemonConfig, token: string, adminToken: string): Promise<void>;
      /** Last MCP server status this daemon's sessions reported (absent until a session has started on it). */
      mcpStatus?(daemonId: string): McpServerStatusEntry[] | undefined;
      /** Repositories the daemon keeps cloned; absent when the plugin has no live connection layer. */
      repos?: RemoteReposSource;
      /** The daemon's concurrent-turn cap (read, and change with an admin token); absent when the plugin has no live connection layer. */
      limits?: RemoteLimitsSource;
      /** Names of the servers that run on this computer and can be proxied to a daemon (OAuth, Google Workspace). */
      proxiedServers?(): string[];
      /** Names of the user's own servers (Settings, MCP) that a daemon may be sent. */
      ownServers?(): string[];
      /** Names (never values) of the secrets that could be sent to a daemon right now. */
      pushableSecrets?(): PushableSecretSources;
      /** Managed policy `hostExec.enabled`: when false, the `exec` checkbox is disabled with a policy note. */
      hostExecEnabled?: boolean;
    },
  ) {
    super(app);
  }

  /**
   * The repositories this daemon keeps cloned: one per line, saved to the daemon (which clones them under its
   * workspace root and uses the GitHub token stored there). Needs an admin token to change; anyone can look.
   */
  private renderRepos(parent: HTMLElement, daemonId: string, source: RemoteReposSource): void {
    const el = parent.createDiv({ cls: 'ct-remote-repos' });
    el.createEl('h3', { text: 'Repositories' });
    el.createDiv({ cls: 'setting-item-description', text: 'Repos this daemon keeps cloned so threads there can work on them. One per line: <url> [branch] [as name]. Private repos use the GitHub token stored on the daemon (`agent-threads creds push github GH_TOKEN`).' });
    const list = el.createEl('ul', { cls: 'ct-remote-repos-list', attr: { 'aria-label': 'Repository status' } });
    const message = el.createDiv({ cls: 'setting-item-description ct-remote-repos-message', attr: { role: 'status' } });
    let text = '';
    let edited = false;
    let poll: number | undefined;
    const show = (load: Awaited<ReturnType<RemoteReposSource['status']>>): void => {
      list.empty();
      if (!load.ok) {
        message.setText(load.detail);
        message.addClass('mod-warning');
        return;
      }
      message.setText(load.value.root ? `Cloned under ${load.value.root} on the daemon.` : '');
      message.removeClass('mod-warning');
      for (const r of load.value.repos) {
        const d = describeRepo(r);
        list.createEl('li', { cls: `ct-remote-repo-item ${d.ok ? 'ct-remote-repo-item--ok' : 'ct-remote-repo-item--bad mod-warning'}`, text: d.text });
      }
      if (!edited) { text = formatRepoLines(load.value.repos); input.value = text; }
      // A sync in progress finishes in the background: look again until nothing is syncing.
      window.clearTimeout(poll);
      if (load.value.repos.some((r) => r.state === 'syncing')) poll = window.setTimeout(() => { void source.status(daemonId).then(show); }, 2000);
    };
    const input = el.createEl('textarea', {
      cls: 'ct-remote-repos-input',
      attr: { rows: '4', 'aria-label': 'Repositories', placeholder: 'https://github.com/owner/repo.git main', spellcheck: 'false' },
    });
    input.addEventListener('input', () => { text = input.value; edited = true; });
    const row = el.createDiv('ct-modal-button-row');
    const saveBtn = row.createEl('button', { text: 'Save and sync' });
    saveBtn.addEventListener('click', async () => {
      const parsed = parseRepoLines(text);
      if (parsed.errors.length) { message.setText(parsed.errors.join(' ')); message.addClass('mod-warning'); return; }
      saveBtn.disabled = true;
      message.setText('Saving…');
      message.removeClass('mod-warning');
      const load = await source.sync(daemonId, parsed.repos);
      saveBtn.disabled = false;
      if (load.ok) edited = false;
      show(load);
    });
    const refreshBtn = row.createEl('button', { text: 'Refresh' });
    refreshBtn.addEventListener('click', () => { void source.status(daemonId).then(show); });
    this.onCloseCallbacks.push(() => window.clearTimeout(poll));
    void source.status(daemonId).then(show);
  }

  /**
   * "Concurrent turns": how many turns the daemon runs at once. Reading needs no admin token; changing does (a short-lived
   * admin connection, see src/remote/limits.ts). Applies live on the daemon and is saved there, so no restart.
   */
  private renderLimits(parent: HTMLElement, daemonId: string, source: RemoteLimitsSource): void {
    const el = parent.createDiv({ cls: 'ct-remote-limits' });
    el.createEl('h3', { text: 'Concurrent turns' });
    el.createDiv({ cls: 'setting-item-description', text: 'How many turns this daemon runs at once across all threads. A send beyond the limit waits and retries. A change applies immediately and is saved on the daemon; turns already running are never stopped.' });
    const body = el.createDiv({ cls: 'ct-remote-limits-body' });
    let poll: number | undefined;
    let disposed = false;
    this.onCloseCallbacks.push(() => { disposed = true; window.clearInterval(poll); });

    const showProblem = (load: Extract<LimitsLoad, { ok: false }>): void => {
      body.empty();
      window.clearInterval(poll);
      body.createDiv({ cls: `setting-item-description ct-remote-limits-message${load.reason === 'unsupported' ? '' : ' mod-warning'}`, text: load.detail, attr: { role: 'status' } });
      if (load.reason === 'unsupported') return;
      const row = body.createDiv('ct-modal-button-row');
      row.createEl('button', { text: 'Refresh' }).addEventListener('click', () => { void load0(); });
    };

    const showValue = (first: Extract<LimitsLoad, { ok: true }>): void => {
      let current = first.value;
      const canSet = source.canSet(daemonId);
      body.empty();
      const running = body.createDiv({ cls: 'ct-remote-limits-running setting-item-description', attr: { 'aria-live': 'polite' } });
      const controls = body.createDiv('ct-remote-limits-controls');
      const input = controls.createEl('input', { cls: 'ct-remote-limits-input', attr: { type: 'number', inputmode: 'numeric', min: String(current.min), max: String(current.max), step: '1', 'aria-label': 'Concurrent turns' } });
      const saveBtn = controls.createEl('button', { text: 'Save', cls: 'mod-cta' });
      const resetBtn = controls.createEl('button', { text: `Reset to default (${current.default})` });
      const message = body.createDiv({ cls: 'setting-item-description ct-remote-limits-message', attr: { role: 'status' } });
      const note = body.createDiv({ cls: 'setting-item-description ct-remote-limits-note' });
      let warning: HTMLElement | null = null;
      let busy = false;
      let dirty = false;
      const say = (text: string, bad = false): void => { message.setText(text); message.toggleClass('mod-warning', bad); };
      const refresh = (): void => {
        running.setText(describeRunning(current.turnsInFlight));
        const parsed = parseConcurrentTurns(input.value);
        const changed = parsed.ok && parsed.value !== current.maxConcurrentTurns;
        saveBtn.disabled = busy || !canSet || !changed;
        resetBtn.disabled = busy || !canSet || current.maxConcurrentTurns === current.default;
        input.disabled = busy || !canSet;
        // A refused value is explained where the user is looking; a valid one clears the explanation.
        if (!busy && canSet) {
          if (!parsed.ok) say(parsed.reason, true);
          else if (dirty) say('');
        }
        const warn = parsed.ok ? concurrentTurnsWarning(parsed.value, current.maxLiveSessions) : undefined;
        if (warn) {
          warning ??= body.createDiv({ cls: 'setting-item-description mod-warning ct-remote-limits-warning', attr: { role: 'status' } });
          warning.setText(warn);
        } else if (warning) {
          warning.remove();
          warning = null;
        }
        const n = concurrentTurnsNote(current);
        note.setText(n ?? '');
        note.toggleClass('ct-remote-limits-note--empty', !n);
      };
      input.value = String(current.maxConcurrentTurns);
      if (!canSet) say(LIMITS_NEEDS_ADMIN);
      input.addEventListener('input', () => { dirty = true; refresh(); });
      const apply = async (n: number): Promise<void> => {
        busy = true;
        say('Saving…');
        refresh();
        const result = await source.set(daemonId, n);
        busy = false;
        if (disposed) return;
        if (result.ok) {
          current = result.value;
          input.value = String(current.maxConcurrentTurns);
          dirty = false;
          refresh();
          say(result.value.persistedButOverridden
            ? `Saved. The new limit applies now, but a restart reverts to the ${result.value.source === 'env' ? 'environment variable' : 'flag'} value.`
            : 'Saved. The new limit applies now; no restart needed.');
        } else {
          refresh();
          say(`Not saved: ${result.detail}`, true);
        }
      };
      saveBtn.addEventListener('click', () => { const p = parseConcurrentTurns(input.value); if (p.ok) void apply(p.value); });
      resetBtn.addEventListener('click', () => { void apply(current.default); });
      refresh();
      // The running count is live: look again while the dialog is open, without touching what is being typed.
      window.clearInterval(poll);
      poll = window.setInterval(() => {
        void source.get(daemonId).then((l) => {
          if (disposed || busy || !l.ok) return;
          current = l.value;
          if (!dirty) input.value = String(current.maxConcurrentTurns);
          refresh();
        });
      }, 5000);
    };

    const load0 = async (): Promise<void> => {
      body.empty();
      body.createDiv({ cls: 'setting-item-description ct-remote-limits-message', text: 'Loading…', attr: { role: 'status' } });
      const load = await source.get(daemonId);
      if (disposed) return;
      if (load.ok) showValue(load); else showProblem(load);
    };
    void load0();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: this.existing ? `Edit ${this.existing.name}` : 'Add a remote daemon' });
    let name = this.existing?.name ?? '';
    let url = this.existing?.url ?? '';
    let token = '';
    let folder = this.existing?.defaultCwdRoot ?? '';
    let vaultRemote = this.existing?.vaultMapping?.remoteRoot ?? '';
    let vaultLocal = this.existing?.vaultMapping?.localRoot ?? '';
    let vaultTouched = false;
    let folderTouched = false;
    /** What the daemon advertised at the last successful test. */
    let discovered: ProbeWorkspaces | undefined;
    const vaultName = (this.vaultRoot.split('/').filter(Boolean).pop() ?? '').trim();
    const status = contentEl.createDiv({ cls: 'ct-remote-daemon-test setting-item-description', attr: { role: 'status' } });

    new Setting(contentEl).setName('Name').setDesc('Shown on threads that run there, for example my-server.')
      .addText((t) => t.setPlaceholder('my-server').setValue(name).onChange((v) => { name = v; }));
    // Plain ws:// to a host that is not loopback or on the tailnet sends the token in the clear.
    let cleartext: HTMLElement | null = null;
    const showTransportWarning = (): void => { cleartext?.setText(plainTransportWarning(url) ?? ''); };
    new Setting(contentEl).setName('Address').setDesc('wss://<machine>.<tailnet>.ts.net:8443 through `tailscale serve`, or ws://<tailscale-ip>:<port> for a raw tailnet port.')
      .addText((t) => t.setPlaceholder('wss://my-server.tailnet-name.ts.net:8443').setValue(url).onChange((v) => { url = v; showTransportWarning(); }));
    cleartext = contentEl.createDiv({ cls: 'setting-item-description mod-warning ct-remote-cleartext-warning', attr: { role: 'alert' } });
    showTransportWarning();
    new Setting(contentEl).setName('Access token').setDesc(this.existing ? 'Leave blank to keep the stored token.' : 'From `agent-threads token create --scope control` on the daemon machine.')
      .addText((t) => { t.inputEl.type = 'password'; t.setPlaceholder(this.existing ? '(unchanged)' : 'atd_…').onChange((v) => { token = v; }); });

    // What the daemon's sessions report about their MCP servers; a server that is down shows as failed.
    const mcpServers = this.existing ? this.actions.mcpStatus?.(this.existing.id) : undefined;
    if (mcpServers) renderMcpServerStatus(contentEl.createDiv({ cls: 'ct-remote-mcp-status' }), mcpServers);

    if (this.existing && this.actions.repos) this.renderRepos(contentEl, this.existing.id, this.actions.repos);
    if (this.existing && this.actions.limits) this.renderLimits(contentEl, this.existing.id, this.actions.limits);

    // Folders: chosen from what the daemon offers once a test has succeeded; typed paths live under Advanced.
    const foldersEl = contentEl.createDiv({ cls: 'ct-remote-folders' });
    const advanced = contentEl.createEl('details', { cls: 'ct-remote-advanced' });
    advanced.createEl('summary', { text: 'Advanced' });
    let vaultText: TextComponent | null = null;
    let folderText: TextComponent | null = null;
    new Setting(advanced).setName('Vault folder path')
      .setDesc('Where a synced copy of your vault lives on the daemon machine. Normally chosen for you above. The daemon needs --workspace for it.')
      .addText((t) => { vaultText = t; t.setPlaceholder('/home/user/vault').setValue(vaultRemote).onChange((v) => { vaultRemote = v; vaultTouched = true; renderFolders(); }); });
    new Setting(advanced).setName('Local folder it mirrors')
      .setDesc('Leave blank to use this vault. Set it only if just a subfolder of your vault is mirrored.')
      .addText((t) => t.setPlaceholder(this.vaultRoot || 'This vault').setValue(vaultLocal).onChange((v) => { vaultLocal = v; }));
    new Setting(advanced).setName('Default folder path')
      .setDesc('The folder on that machine offered for new threads. Normally chosen for you above.')
      .addText((t) => { folderText = t; t.setPlaceholder('/srv/workspaces').setValue(folder).onChange((v) => { folder = v; folderTouched = true; renderFolders(); }); });

    // What this daemon may do on THIS computer (design 3.3). Default: nothing; every item is opt-in. A draft of the saved
    // `hostTools`, edited only through the pure helpers so this checklist and Settings, MCP can never disagree.
    let hostTools: RemoteHostToolsSettings | undefined = this.existing?.hostTools ? structuredClone(this.existing.hostTools) : undefined;
    const proxied = this.actions.proxiedServers?.() ?? [];
    const own = this.actions.ownServers?.() ?? [];
    const toolsEl = advanced.createDiv({ cls: 'ct-host-tools' });
    const drawHostTools = (): void => {
      toolsEl.empty();
      const enabled = hostTools?.enabled === true;
      const change = (next: RemoteHostToolsSettings | undefined): void => { hostTools = next; drawHostTools(); };
      new Setting(toolsEl).setName('Tools on this computer')
        .setDesc('Off by default. On: threads on this daemon can use the items ticked below on this computer, while this app is connected, and each tool that changes anything still asks you here first. Off: they keep only the daemon machine\'s own tools. Running commands (host_exec) is off by default and always asks before running; other tools that write, schedule, install or read secrets are never offered.')
        .addToggle((t) => t.setValue(enabled).onChange((v) => change(setHostToolsEnabled(hostTools, v))));
      const list = toolsEl.createDiv({ cls: 'ct-host-tools-list', attr: { role: 'group', 'aria-label': 'Tools this daemon may use on this computer' } });
      if (!enabled) list.createDiv({ cls: 'setting-item-description', text: 'Turn on "Tools on this computer" to choose what this daemon can use.' });
      const item = (
        name: string,
        hint: string,
        checked: boolean,
        onToggle: (v: boolean) => void,
        opts?: { disabled?: boolean; note?: string },
      ): void => {
        const row = list.createDiv({ cls: 'ct-host-tools-item' });
        const isDisabled = !enabled || opts?.disabled === true;
        const label = row.createEl('label', { cls: `ct-mcp-runson-toggle${isDisabled ? ' is-disabled' : ''}` });
        const box = label.createEl('input', { attr: { type: 'checkbox', 'aria-label': name } });
        box.checked = checked && enabled;
        box.disabled = isDisabled;
        label.createSpan({ text: name });
        row.createDiv({ cls: 'setting-item-description', text: hint });
        if (opts?.note) row.createDiv({ cls: 'ct-managed-note is-visible', text: opts.note });
        box.addEventListener('change', () => onToggle(box.checked));
      };
      list.createEl('h4', { text: 'Built-in tools' });
      const hostExecDisabled = this.actions.hostExecEnabled === false;
      for (const g of HOST_TOOL_GROUPS) {
        const policyOpts = g.key === 'exec' && hostExecDisabled
          ? { disabled: true, note: 'Managed by your administrator: host_exec is disabled.' }
          : undefined;
        item(g.label, g.hint, isGroupOn(hostTools, g.key, this.existing?.managed === 'local-container'), (v) => change(setGroupAvailable(hostTools, g.key, v)), policyOpts);
      }
      if (proxied.length > 0) {
        list.createEl('h4', { text: 'Connected servers' });
        for (const name of proxied) {
          item(name, 'Runs here and is proxied to this daemon. Reads are allowed; anything that changes something asks first.', isServerOn(hostTools, name), (v) => change(setServerAvailable(hostTools, name, v)));
        }
      }
      const custom = customRoutes(hostTools, proxied);
      if (custom.length > 0) {
        list.createEl('h4', { text: 'Custom' });
        for (const key of custom) item(key, describeCustomRoute(key), true, () => change(removeRoute(hostTools, key)));
      }
      const sent = new Set(hostTools?.mcpAllowlist ?? []);
      const unknownSent = [...sent].filter((n) => !own.includes(n));
      if (own.length > 0 || unknownSent.length > 0) {
        list.createEl('h4', { text: 'Your other MCP servers to send' });
        list.createDiv({ cls: 'setting-item-description', text: 'Servers from Settings, MCP that start nothing here and use no secret. None ticked: the ones the daemon can reach are sent automatically. Ticked: only those. Servers that start a program, use a local address or a secret are never sent this way (use "Runs on" in Settings, MCP).' });
        for (const name of [...own, ...unknownSent]) {
          const hint = own.includes(name) ? '' : 'Not in Settings, MCP any more. Untick to remove.';
          item(name, hint, sent.has(name), (v) => change(setMcpSent(hostTools, name, v)));
        }
      }
    };
    drawHostTools();

    // Skill folders Threads controls are copied to the daemon automatically. Not for the managed local daemon (own path).
    let skillsSync: string | undefined = this.existing?.skillsSync;
    if (this.existing?.managed !== 'local-container') {
      new Setting(advanced).setName('Skills')
        .setDesc('Automatic: your installed, local and GitHub skills are copied to this daemon\'s data directory when a thread starts there, and only Agent Threads sessions on it use them. Nothing is written to ~/.claude on that machine. Skills are instructions the agent follows and may contain secrets, so use Off for a daemon you do not fully trust. Turning this off does not delete what was already copied; the daemon removes unused skills after 14 days.')
        .addDropdown((d) => d
          .addOption('auto', 'Automatic')
          .addOption('off', 'Off')
          .setValue(resolveSkillsSyncMode({ skillsSync }) === 'auto' ? 'auto' : 'off')
          .onChange((v) => { skillsSync = v; }));
    }
    // Secrets this app may PUSH to the daemon (names only). The list is the consent: nothing leaves until a name is on
    // it, and a name is only sent over wss:// (or loopback) with the admin token below.
    const saved = this.existing?.pushedSecrets ?? [];
    let pushedRows: PickerRow[] = mergeSavedEntries(buildPickerRows(this.actions.pushableSecrets?.() ?? { envNames: [], keychain: [] }), saved);
    let pushedSelected = new Set(saved);
    let adminToken = '';
    new Setting(advanced).setName('Secrets to send to this daemon')
      .setDesc('Tick the environment variables or keychain secrets to send. Their values are sent to this daemon when a thread starts there and can be read by anything running on it; an hour later they expire. None ticked (the default): nothing is sent.');
    const pushedEl = advanced.createDiv({ cls: 'ct-pushed-secrets' });
    const pushedMsg = pushedEl.createDiv({ cls: 'setting-item-description', attr: { role: 'status' } });
    const pushedList = pushedEl.createDiv({ cls: 'ct-host-tools-list', attr: { role: 'group', 'aria-label': 'Secrets to send to this daemon' } });
    const drawPushed = (): void => {
      pushedList.empty();
      if (pushedRows.length === 0) pushedList.createDiv({ cls: 'setting-item-description', text: 'No secrets found. Add keychain secrets or Extra environment variables in Settings, or add a name below.' });
      for (const r of pushedRows) {
        const row = pushedList.createDiv({ cls: 'ct-host-tools-item' });
        const label = row.createEl('label', { cls: 'ct-mcp-runson-toggle' });
        const box = label.createEl('input', { attr: { type: 'checkbox', 'aria-label': r.entry } });
        box.checked = pushedSelected.has(r.entry);
        label.createSpan({ text: r.label });
        row.createDiv({ cls: `setting-item-description${r.found ? '' : ' mod-warning'}`, text: r.hint });
        box.addEventListener('change', () => { if (box.checked) pushedSelected.add(r.entry); else pushedSelected.delete(r.entry); });
      }
    };
    drawPushed();
    let addInput: TextComponent | undefined;
    const addByName = (): void => {
      const check = checkAddByName(addInput?.inputEl.value ?? '');
      pushedMsg.toggleClass('mod-warning', !check.ok);
      if (!check.ok) { pushedMsg.setText(check.reason); return; }
      pushedMsg.setText('');
      const next = addNamedRow(pushedRows, pushedSelected, check.entry);
      pushedRows = next.rows; pushedSelected = next.selected;
      addInput?.setValue('');
      drawPushed();
    };
    new Setting(advanced).setName('Add by name')
      .setDesc('For a name that is not listed yet. The name only, for example GH_TOKEN, or project/NAME for one project. Never the secret itself.')
      .addText((t) => {
        addInput = t;
        t.inputEl.setAttribute('aria-label', 'Add a secret by name');
        t.setPlaceholder('GH_TOKEN');
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addByName(); } });
      })
      .addButton((b) => b.setButtonText('Add').onClick(addByName));
    new Setting(advanced).setName('Admin token for secrets and skills')
      .setDesc((this.existing ? 'Leave blank to keep the stored one. ' : '') + 'Sending secrets and syncing skills need an admin token, kept apart from the access token above. Create one with "agent-threads token create --name geode-admin --scope admin" on the daemon machine. Secrets are only sent over wss:// (or to this computer).')
      .addText((t) => { t.inputEl.type = 'password'; t.inputEl.setAttribute('aria-label', 'Admin token for secrets and skills'); t.setPlaceholder(this.existing ? '(unchanged)' : 'atd_…').onChange((v) => { adminToken = v; }); });

    const setVault = (v: string): void => { vaultRemote = v; vaultTouched = true; vaultText?.setValue(v); };
    const setFolder = (v: string): void => { folder = v; folderTouched = true; folderText?.setValue(v); };

    const renderFolders = (): void => {
      foldersEl.empty();
      if (!discovered) {
        foldersEl.createDiv({ cls: 'setting-item-description ct-remote-folders-hint', text: 'Test the connection to choose folders from the ones this daemon offers.' });
        return;
      }
      if (!('list' in discovered)) {
        const why = 'unsupported' in discovered
          ? 'This daemon is too old to list its folders. Update it, or type the paths under Advanced.'
          : `Could not load the daemon's folders (${discovered.failed}). You can type the paths under Advanced.`;
        foldersEl.createDiv({ cls: 'setting-item-description mod-warning ct-remote-folders-hint', text: why });
        advanced.open = true;
        return;
      }
      const list = discovered.list;
      if (list.length === 0) {
        foldersEl.createDiv({ cls: 'setting-item-description ct-remote-folders-hint', text: 'This daemon has no folders configured. Start it with --workspace <folder>.' });
        return;
      }
      const options = (current: string): Record<string, string> => {
        const out: Record<string, string> = { '': 'None' };
        for (const w of list) out[w.path] = workspaceLabel(w);
        if (current.trim() && !(current.trim() in out)) out[current.trim()] = `${current.trim()} (not advertised by this daemon)`;
        return out;
      };
      const pick = pickVaultWorkspace(list, vaultName);
      const vaultHint = vaultRemote.trim() && vaultRemote.trim() === pick.workspace?.path
        ? describeVaultPick(pick, name.trim() || 'this daemon')
        : !vaultRemote.trim() ? describeVaultPick({ reason: 'none' }, name.trim() || 'this daemon') : 'A synced copy of your vault. Synced changes lag by minutes.';
      new Setting(foldersEl).setName('Vault folder on this daemon').setDesc(vaultHint)
        .addDropdown((d) => {
          d.addOptions(options(vaultRemote)).setValue(vaultRemote.trim()).onChange((v) => { setVault(v); renderFolders(); });
          d.selectEl.setAttribute('aria-label', 'Vault folder on this daemon');
        });
      new Setting(foldersEl).setName('Default folder').setDesc('Where new threads start on this daemon.')
        .addDropdown((d) => {
          d.addOptions(options(folder)).setValue(folder.trim()).onChange((v) => { setFolder(v); });
          d.selectEl.setAttribute('aria-label', 'Default folder');
        });
    };
    renderFolders();

    const candidate = (): { config: RemoteDaemonConfig; url: string } | null => {
      const check = checkDaemonInput({ name, url, token, requireToken: !this.existing }, this.all, this.existing?.id);
      if (!check.ok) { status.setText(check.reason); status.addClass('mod-warning'); return null; }
      const mapping = checkVaultMappingInput({ remoteRoot: vaultRemote, localRoot: vaultLocal });
      if (!mapping.ok) { status.setText(mapping.reason); status.addClass('mod-warning'); advanced.open = true; return null; }
      const pushedNames = selectedEntries(pushedRows, pushedSelected);
      status.removeClass('mod-warning');
      const id = this.existing?.id ?? uniqueDaemonId(name, this.all);
      return {
        url: check.url,
        config: {
          id,
          name: name.trim(),
          url: check.url,
          tokenSecretName: this.existing?.tokenSecretName ?? tokenSecretNameFor(id),
          ...(folder.trim() ? { defaultCwdRoot: folder.trim() } : {}),
          ...(mapping.mapping ? { vaultMapping: mapping.mapping } : {}),
          ...(skillsSync !== undefined && skillsSync !== 'auto' ? { skillsSync: skillsSync as 'off' } : {}),
          ...hostToolsSettingsFrom(hostTools),
          ...(pushedNames.length > 0 ? { pushedSecrets: pushedNames } : {}),
        },
      };
    };

    const buttons = contentEl.createDiv('ct-modal-button-row');
    const testBtn = buttons.createEl('button', { text: 'Test connection' });
    testBtn.addEventListener('click', async () => {
      const c = candidate();
      if (!c) return;
      testBtn.disabled = true;
      status.setText('Testing…');
      const outcome = await this.actions.test(c.config, token);
      testBtn.disabled = false;
      status.setText(outcome.text);
      status.toggleClass('mod-warning', outcome.tone === 'error');
      if (outcome.discovery) {
        discovered = outcome.discovery;
        if ('list' in outcome.discovery) {
          const applied = applyDiscovery({ vaultRemote, folder, vaultTouched, folderTouched }, outcome.discovery.list, vaultName);
          if (applied.draft.vaultRemote !== vaultRemote) { vaultRemote = applied.draft.vaultRemote; vaultText?.setValue(vaultRemote); }
          if (applied.draft.folder !== folder) { folder = applied.draft.folder; folderText?.setValue(folder); }
        }
        renderFolders();
      }
    });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    const save = buttons.createEl('button', { text: 'Save', cls: 'mod-cta' });
    save.addEventListener('click', async () => {
      const c = candidate();
      if (!c) return;
      try {
        await this.actions.save(c.config, token.trim(), adminToken.trim());
      } catch (err) {
        // Managed policy can refuse a registration (remote daemons off, host not on the allowed list).
        status.setText(err instanceof Error ? err.message : String(err));
        status.toggleClass('mod-warning', true);
        return;
      }
      this.close();
    });
  }

  onClose(): void {
    for (const cb of this.onCloseCallbacks.splice(0)) cb();
    this.contentEl.empty();
  }
}

/**
 * Modal opened when an agent calls the `request_secret` MCP tool.
 * Shows the secret name and the agent's reason for requesting it, collects
 * a password-type value, writes it to `app.secretStorage` (the OS keychain on a
 * host that has one), and resolves the promise with true (saved) or false
 * (cancelled).
 */
export class RequestSecretModal extends Modal {
  private valueInput: HTMLInputElement | null = null;
  /** Ensures onSave fires exactly once — guards against double-resolve when
   *  close() is called by a button handler (which already called onSave) and
   *  Obsidian subsequently fires onClose(), or when the user presses Escape. */
  private resolved = false;

  constructor(
    app: App,
    private secretName: string,
    private reason: string,
    private onSave: (saved: boolean) => void,
    private force?: boolean,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl('h2', { text: this.force ? 'Agent is replacing a secret' : 'Agent is requesting a secret' });

    const nameRow = contentEl.createDiv({ cls: 'ct-secret-request-name-row' });
    nameRow.createEl('span', { text: 'Variable: ', cls: 'ct-modal-label' });
    nameRow.createEl('code', { text: this.secretName, cls: 'ct-secret-request-name' });

    contentEl.createEl('p', {
      text: `Reason: ${this.reason}`,
      cls: 'setting-item-description',
    });

    applySecretStorageCopy(
      this.app,
      contentEl.createEl('p', { cls: 'setting-item-description' }),
      (storage) => `${storage} It will be injected into future sessions and will never appear in the conversation.`,
    );

    if (this.force) {
      contentEl.createEl('p', {
        text: 'Note: an existing value for this secret will be replaced.',
        cls: 'setting-item-description',
      });
    }

    contentEl.createEl('label', { text: 'Value', cls: 'ct-modal-label' });
    this.valueInput = contentEl.createEl('input', {
      type: 'password',
      placeholder: 'paste your secret here',
      cls: 'ct-modal-input',
    });

    const buttonRow = contentEl.createDiv('ct-modal-button-row');

    const cancelBtn = buttonRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => {
      this.resolved = true;
      this.onSave(false);
      this.close();
    });

    const saveBtn = buttonRow.createEl('button', { text: 'Save', cls: 'mod-cta' });
    saveBtn.addEventListener('click', () => {
      const val = this.valueInput?.value.trim() ?? '';
      if (!val) return;
      this.app.secretStorage.setSecret(secretStorageKey(this.secretName), val);
      this.resolved = true;
      this.onSave(true);
      this.close();
    });

    this.valueInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') saveBtn.click();
    });

    setTimeout(() => this.valueInput?.focus(), 50);
  }

  onClose(): void {
    // Fires on Escape, backdrop click, or after close() — resolve as cancelled
    // if neither button handler has already resolved the promise.
    if (!this.resolved) {
      this.resolved = true;
      this.onSave(false);
    }
    this.contentEl.empty();
  }
}

/** Modal that displays the pairing QR code and alphanumeric code. */
class PairingModal extends Modal {
  private countdownTimer: ReturnType<typeof setInterval> | null = null;

  constructor(app: App, private plugin: ClaudeThreadsPlugin) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ct-pairing-modal');

    const ra = this.plugin.settings.remoteAccess;

    // Set or refresh the 5-minute expiry window when the modal opens.
    ra.pairingExpiresAt = Date.now() + 5 * 60 * 1000;
    this.plugin.saveSettings().catch(console.error);

    // obsidian:// deep link — iOS/Android camera apps will offer "Open in Obsidian"
    // when the user scans this QR code. registerObsidianProtocolHandler('pair', ...)
    // handles obsidian://pair?... on the mobile side.
    const pairingUrl = `${deepLinkScheme(window as unknown as { geode?: unknown })}://pair?roomId=${ra.roomId}&relay=${encodeURIComponent(ra.relayUrl)}`;
    const formatted = formatRoomIdAsCode(ra.roomId);

    contentEl.createEl('h2', { text: 'Pair with mobile' });
    contentEl.createEl('p', {
      text: 'Scan this QR code from Obsidian on your mobile device, or enter the code manually in Settings > Remote access.',
      cls: 'ct-pairing-desc',
    });

    const qrContainer = contentEl.createDiv('ct-pairing-qr');

    // Generate QR code asynchronously
    import('qrcode').then((QRCode) => {
      QRCode.toCanvas(pairingUrl, { width: 240, margin: 2 }, (err, canvas) => {
        if (err) {
          qrContainer.createEl('p', { text: 'QR code generation failed. Use the code below.' });
          return;
        }
        qrContainer.appendChild(canvas);
      });
    }).catch(() => {
      qrContainer.createEl('p', { text: 'QR code unavailable. Use the code below.' });
    });

    contentEl.createEl('p', { cls: 'ct-pairing-code-label', text: 'Pairing code:' });
    const codeEl = contentEl.createEl('code', { cls: 'ct-pairing-code', text: formatted });
    codeEl.addEventListener('click', () => {
      navigator.clipboard.writeText(ra.roomId);
      new Notice('Room ID copied to clipboard');
    });

    contentEl.createEl('p', {
      text: 'This code is your room ID. Keep it private — anyone with this code can connect to your desktop.',
      cls: 'ct-pairing-warning',
    });

    // Live countdown label
    const countdownEl = contentEl.createEl('p', { cls: 'ct-pairing-countdown' });

    const updateCountdown = () => {
      const remaining = (ra.pairingExpiresAt ?? 0) - Date.now();
      if (remaining <= 0) {
        this.expire();
        return;
      }
      const minutes = Math.floor(remaining / 60000);
      const seconds = Math.floor((remaining % 60000) / 1000);
      countdownEl.textContent = `Code expires in ${minutes}:${String(seconds).padStart(2, '0')}`;
    };

    updateCountdown();
    this.countdownTimer = setInterval(updateCountdown, 1000);

    const closeBtn = contentEl.createEl('button', { text: 'Done', cls: 'mod-cta' });
    closeBtn.addEventListener('click', () => this.close());
  }

  onClose(): void {
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.contentEl.empty();
  }

  private expire(): void {
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    const ra = this.plugin.settings.remoteAccess;
    ra.pairingCode = null;
    ra.pairingExpiresAt = null;
    this.plugin.saveSettings().catch(console.error);
    this.close();
    new Notice('Pairing code expired. Open Settings to generate a new one.');
  }
}

/**
 * Add/edit modal for one entry in `PluginSettings.mcpServers` (this plugin's
 * own data.json). Operates on the raw, unresolved config — ${VAR} placeholders
 * are passed through verbatim, never decrypted or expanded here.
 *
 * Pass `existing` (and it carries `previousName` implicitly via its `name`)
 * to pre-fill the form for an edit; pass `null` to add a new entry.
 */
export class McpServerModal extends Modal {
  private serverType: 'stdio' | 'http' | 'oauth';
  private contentEl2!: HTMLElement;

  constructor(
    app: App,
    private plugin: ClaudeThreadsPlugin,
    private existing: McpServerEntry | null,
    private onSaved: () => void,
  ) {
    super(app);
    this.serverType = existing && (existing.type === 'http' || existing.type === 'sse') ? 'http' : 'stdio';
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: this.existing ? 'Edit MCP server' : 'Add MCP server' });

    const typeRow = contentEl.createEl('div', { cls: 'ct-modal-type-row' });
    // OAuth is add-only: a connected server's credentials live in the keychain and
    // its config in `oauthMcpServers`, so changing one means Disconnect + reconnect
    // (a fresh consent round-trip), not editing fields in place. Offering the tab
    // during an edit would imply an in-place edit this modal cannot perform.
    const types: { id: 'stdio' | 'http' | 'oauth'; label: string }[] = [
      { id: 'stdio', label: 'Command (stdio)' },
      { id: 'http', label: 'HTTP or SSE' },
      ...(this.existing ? [] : [{ id: 'oauth' as const, label: 'OAuth' }]),
    ];
    const buttons = new Map<string, HTMLElement>();
    for (const { id, label } of types) {
      const btn = typeRow.createEl('button', {
        cls: 'ct-modal-type-btn' + (this.serverType === id ? ' ct-modal-type-btn--active' : ''),
        text: label,
      });
      buttons.set(id, btn);
      btn.addEventListener('click', () => {
        this.serverType = id;
        for (const [otherId, otherBtn] of buttons) {
          otherBtn.toggleClass('ct-modal-type-btn--active', otherId === id);
        }
        this.renderTypeContent();
      });
    }

    this.contentEl2 = contentEl.createEl('div');

    this.renderTypeContent();
  }

  private renderTypeContent(): void {
    this.contentEl2.empty();
    if (this.serverType === 'stdio') this.renderStdioForm();
    else if (this.serverType === 'oauth') this.renderOAuthForm();
    else this.renderHttpForm();
  }

  /** A labelled input with its own inline error, wired for screen readers (label for, aria-invalid, aria-describedby). */
  private addField<T extends HTMLInputElement | HTMLTextAreaElement>(
    parent: HTMLElement,
    spec: { id: string; label: string; hint?: string; make: (wrap: HTMLElement, id: string) => T },
  ): { input: T; setError(message?: string): void } {
    const wrap = parent.createDiv({ cls: 'ct-modal-field' });
    const label = wrap.createEl('label', { text: spec.label, cls: 'ct-modal-label', attr: { for: spec.id } });
    if (spec.hint) label.createSpan({ cls: 'ct-modal-hint', text: ` ${spec.hint}` });
    const input = spec.make(wrap, spec.id);
    const error = wrap.createDiv({ cls: 'ct-modal-field-error', attr: { role: 'alert', id: `${spec.id}-err` } });
    error.hidden = true;
    input.addEventListener('input', () => { if (input.getAttribute('aria-invalid') === 'true') setError(); });
    const setError = (message?: string) => {
      error.setText(message ?? '');
      if (message) { error.hidden = false; input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', error.id); }
      else { error.hidden = true; input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby'); }
    };
    return { input, setError };
  }

  /**
   * Name and value rows for environment variables or headers, with an "Insert secret" picker that writes `${NAME}` for a
   * registered secret, and a warning on any `${NAME}` that is not one (the server would be skipped).
   */
  private renderKvEditor(
    parent: HTMLElement,
    o: { title: string; hint: string; kind: 'env' | 'header'; initial: Record<string, string>; namePlaceholder: string; valuePlaceholder: string; addLabel: string },
  ): { read(): { record: Record<string, string>; errors: string[] } } {
    const secretNames = [...(this.plugin.settings.secretEnvKeys ?? [])].sort((x, y) => x.localeCompare(y));
    const known: Record<string, string> = { ...(process.env as Record<string, string>) };
    for (const k of secretNames) known[k] = 'set';
    const wrap = parent.createDiv({ cls: 'ct-modal-field', attr: { role: 'group', 'aria-label': o.title } });
    const head = wrap.createDiv({ cls: 'ct-modal-label' });
    head.setText(o.title);
    head.createSpan({ cls: 'ct-modal-hint', text: ` ${o.hint}` });
    const list = wrap.createDiv({ cls: 'ct-kv-list' });
    const rows: Array<{ name: HTMLInputElement; value: HTMLInputElement; row: HTMLElement }> = [];

    const addRow = (name = '', value = '') => {
      const row = list.createDiv({ cls: 'ct-kv-row' });
      const nameInput = row.createEl('input', { type: 'text', cls: 'ct-modal-input ct-mono', placeholder: o.namePlaceholder, attr: { 'aria-label': `${o.title}: name` } });
      const valueInput = row.createEl('input', { type: 'text', cls: 'ct-modal-input ct-mono', placeholder: o.valuePlaceholder, attr: { 'aria-label': `${o.title}: value` } });
      nameInput.value = name; valueInput.value = value;
      const pick = row.createEl('button', { cls: 'ct-kv-secret', text: 'Insert secret ▾', attr: { type: 'button', 'aria-haspopup': 'menu', 'aria-label': `Insert a secret into this ${o.kind} value` } });
      const remove = row.createEl('button', { cls: 'clickable-icon ct-kv-remove', text: '✕', attr: { type: 'button', 'aria-label': `Remove this ${o.kind}` } });
      const note = row.createDiv({ cls: 'ct-kv-note' });
      const refresh = () => {
        const problems: string[] = [];
        const bad = validateKvName(nameInput.value, o.kind);
        if (bad) problems.push(bad);
        const missing = missingSecretRefs(valueInput.value, known);
        if (missing.length) problems.push(`${missing.map((m) => '${' + m + '}').join(', ')} ${missing.length === 1 ? "isn't a registered secret" : "aren't registered secrets"}. The server will be skipped until ${missing.length === 1 ? 'it is' : 'they are'} added under Settings → Secrets.`);
        note.setText(problems.join(' '));
        note.toggleClass('is-visible', problems.length > 0);
        nameInput.toggleAttribute('aria-invalid', !!bad);
      };
      nameInput.addEventListener('input', refresh);
      valueInput.addEventListener('input', refresh);
      pick.addEventListener('click', (ev) => {
        const menu = new Menu();
        if (secretNames.length === 0) menu.addItem((i) => i.setTitle('No secrets registered yet').setDisabled(true));
        for (const n of secretNames) menu.addItem((i) => i.setTitle(n).onClick(() => { valueInput.value += '${' + n + '}'; valueInput.focus(); refresh(); }));
        menu.addSeparator();
        menu.addItem((i) => i.setTitle('Manage secrets…').onClick(() => this.plugin.openSecretsSettings?.()));
        menu.showAtMouseEvent(ev);
      });
      const entry = { name: nameInput, value: valueInput, row };
      rows.push(entry);
      remove.addEventListener('click', () => {
        if (rows.length === 1) { nameInput.value = ''; valueInput.value = ''; refresh(); nameInput.focus(); return; }
        rows.splice(rows.indexOf(entry), 1); row.remove();
        rows[Math.max(0, rows.length - 1)]?.name.focus();
      });
      refresh();
      return nameInput;
    };

    const entries = Object.entries(o.initial);
    if (entries.length === 0) addRow(); else for (const [k, v] of entries) addRow(k, v);
    wrap.createEl('button', { cls: 'ct-kv-add', text: o.addLabel, attr: { type: 'button' } })
      .addEventListener('click', () => addRow().focus());
    return { read: () => kvRowsToRecord(rows.map((r) => ({ name: r.name.value, value: r.value.value }))) };
  }

  /** "Test connection": desktop only, and only when the plugin can run one. Reports in words next to the button. */
  private renderTestBlock(parent: HTMLElement, build: () => McpServerEntry | null): void {
    if (Platform.isMobile || typeof this.plugin.testMcpServer !== 'function') return;
    const block = parent.createDiv({ cls: 'ct-mcp-test' });
    const btn = block.createEl('button', { text: '▶ Test connection', attr: { type: 'button' } });
    const out = block.createDiv({ cls: 'ct-mcp-test-result', attr: { role: 'status', 'aria-live': 'polite' } });
    btn.addEventListener('click', async () => {
      out.removeClass('is-ok'); out.removeClass('is-bad');
      const entry = build();
      if (!entry) { out.addClass('is-bad'); out.setText('Fill in the required fields first.'); return; }
      btn.disabled = true; out.setText('Testing…');
      try {
        const r = await this.plugin.testMcpServer(entry);
        out.addClass(r.ok ? 'is-ok' : 'is-bad');
        out.setText(r.ok ? `✓ ${r.message} · ${(r.elapsedMs / 1000).toFixed(1)}s` : `✗ ${r.message}`);
      } catch (err) {
        out.addClass('is-bad'); out.setText(`✗ ${err instanceof Error ? err.message : String(err)}`);
      } finally { btn.disabled = false; }
    });
  }

  /** Save through the shared store, then close. Returns the store's message when it refuses (name rules, duplicates). */
  private commitServer(server: McpServerEntry): string | null {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { saveMcpServer } = require('./mcpServerStore') as typeof import('./mcpServerStore');
    const result = saveMcpServer(this.plugin.settings, server, this.existing?.name);
    if (!result.ok) return result.error;
    void this.plugin.saveSettings();
    this.plugin.onMcpSyncInputsChanged?.();
    new Notice(`Saved MCP server "${server.name}".`);
    this.close();
    this.onSaved();
    return null;
  }

  private renderFormButtons(el: HTMLElement, onSave: () => void): { showError(msg: string): void } {
    const errorEl = el.createEl('p', { cls: 'ct-modal-error', attr: { role: 'alert' } });
    errorEl.hidden = true;
    // The form-level message is about the last Add attempt; once the user edits anything it is stale.
    el.addEventListener('input', () => { errorEl.hidden = true; });
    el.addEventListener('change', () => { errorEl.hidden = true; });
    const buttonRow = el.createDiv('ct-modal-button-row');
    buttonRow.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    buttonRow.createEl('button', { text: this.existing ? 'Save' : 'Add', cls: 'mod-cta' }).addEventListener('click', onSave);
    return { showError: (msg) => { errorEl.setText(msg); errorEl.hidden = false; } };
  }

  private renderStdioForm(): void {
    const el = this.contentEl2;
    const ex = this.existing?.type === 'stdio' ? this.existing : null;
    el.createEl('p', { cls: 'ct-modal-desc', text: 'Starts a program on this computer when a thread begins. Use ${SECRET_NAME} in environment values to reference a secret.' });

    const name = this.addField(el, { id: 'ct-mcp-name', label: 'Name', make: (w, id) => w.createEl('input', { type: 'text', placeholder: 'my-mcp-server', cls: 'ct-modal-input', attr: { id, autocomplete: 'off' } }) });
    name.input.value = this.existing?.name ?? '';
    const command = this.addField(el, { id: 'ct-mcp-command', label: 'Command', make: (w, id) => w.createEl('input', { type: 'text', placeholder: 'npx', cls: 'ct-modal-input ct-mono', attr: { id, autocomplete: 'off', spellcheck: 'false' } }) });
    command.input.value = ex?.command ?? '';
    const args = this.addField(el, { id: 'ct-mcp-args', label: 'Arguments', hint: 'one per line', make: (w, id) => w.createEl('textarea', { cls: 'ct-modal-input ct-modal-textarea ct-mono', attr: { id, spellcheck: 'false' } }) });
    args.input.placeholder = '-y\nmy-mcp-package';
    args.input.value = (ex?.args ?? []).join('\n');
    const env = this.renderKvEditor(el, { title: 'Environment variables', hint: 'optional', kind: 'env', initial: ex?.env ?? {}, namePlaceholder: 'API_TOKEN', valuePlaceholder: '${MY_SECRET}', addLabel: '+ Add variable' });

    const collect = (): { server: McpServerEntry | null; envError?: string } => {
      const problems = validateStdioForm({ name: name.input.value, command: command.input.value });
      name.setError(problems.name); command.setError(problems.command);
      const kv = env.read();
      if (problems.name || problems.command || kv.errors.length) return { server: null, ...(kv.errors.length ? { envError: kv.errors[0] } : {}) };
      const argList = args.input.value.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      return { server: {
        name: name.input.value.trim(), type: 'stdio', command: command.input.value.trim(),
        ...(argList.length > 0 ? { args: argList } : {}),
        ...(Object.keys(kv.record).length > 0 ? { env: kv.record } : {}),
      } };
    };

    this.renderTestBlock(el, () => collect().server);
    const buttons = this.renderFormButtons(el, () => {
      const { server, envError } = collect();
      if (!server) { buttons.showError(envError ?? 'Fix the highlighted fields.'); return; }
      const err = this.commitServer(server);
      if (err) buttons.showError(err);
    });
    for (const i of [name.input, command.input]) i.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') el.querySelector<HTMLButtonElement>('.mod-cta')?.click(); });
    setTimeout(() => name.input.focus(), 50);
  }

  private renderHttpForm(): void {
    const el = this.contentEl2;
    const ex = (this.existing?.type === 'http' || this.existing?.type === 'sse') ? this.existing : null;
    el.createEl('p', { cls: 'ct-modal-desc', text: 'Connects to a remote MCP endpoint. Put credentials in a header and use ${SECRET_NAME} to reference a secret.' });

    const name = this.addField(el, { id: 'ct-mcp-name', label: 'Name', make: (w, id) => w.createEl('input', { type: 'text', placeholder: 'compass', cls: 'ct-modal-input', attr: { id, autocomplete: 'off' } }) });
    name.input.value = this.existing?.name ?? '';
    const url = this.addField(el, { id: 'ct-mcp-url', label: 'URL', make: (w, id) => w.createEl('input', { type: 'text', placeholder: 'https://example.com/api/mcp', cls: 'ct-modal-input ct-mono', attr: { id, autocomplete: 'off', spellcheck: 'false' } }) });
    url.input.value = ex?.url ?? '';
    const transportWrap = el.createDiv({ cls: 'ct-modal-field' });
    transportWrap.createEl('label', { text: 'Transport', cls: 'ct-modal-label', attr: { for: 'ct-mcp-transport' } });
    const transportSelect = transportWrap.createEl('select', { cls: 'ct-modal-input', attr: { id: 'ct-mcp-transport' } });
    transportSelect.createEl('option', { text: 'HTTP (streamable)', value: 'http' });
    transportSelect.createEl('option', { text: 'SSE (older servers)', value: 'sse' });
    transportSelect.value = ex?.type === 'sse' ? 'sse' : 'http';
    const headers = this.renderKvEditor(el, { title: 'Headers', hint: 'optional', kind: 'header', initial: ex?.headers ?? {}, namePlaceholder: 'Authorization', valuePlaceholder: 'Bearer ${API_KEY}', addLabel: '+ Add header' });

    const collect = (): McpServerEntry | null => {
      const problems = validateRemoteForm({ name: name.input.value, url: url.input.value });
      name.setError(problems.name); url.setError(problems.url);
      const kv = headers.read();
      if (problems.name || problems.url || kv.errors.length) return null;
      return {
        name: name.input.value.trim(), type: transportSelect.value === 'sse' ? 'sse' : 'http', url: url.input.value.trim(),
        ...(Object.keys(kv.record).length > 0 ? { headers: kv.record } : {}),
      };
    };

    this.renderTestBlock(el, collect);
    const buttons = this.renderFormButtons(el, () => {
      const server = collect();
      if (!server) { buttons.showError(headers.read().errors[0] ?? 'Fix the highlighted fields.'); return; }
      const err = this.commitServer(server);
      if (err) buttons.showError(err);
    });
    for (const i of [name.input, url.input]) i.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') el.querySelector<HTMLButtonElement>('.mod-cta')?.click(); });
    setTimeout(() => name.input.focus(), 50);
  }

  /**
   * Connect an OAuth-gated server (`type: "oauth"`). Unlike the stdio/HTTP forms
   * this does not write settings directly: `OAuthMcpRegistry.registerServer()`
   * owns the whole round-trip (discovery → DCR → consent in the Web Viewer →
   * token exchange → proxy start → save), and only it knows how to unwind a
   * half-finished attempt. So the modal's job is to collect fields, hand them
   * over, and stay open across a wait that can legitimately run to the flow's
   * 5-minute consent timeout.
   */
  private renderOAuthForm(): void {
    const el = this.contentEl2;

    // Kept generic because the sign-in sentence is false for the
    // client_credentials grant, which opens no browser at all. The grant selector
    // below carries the flow-specific explanation instead.
    const introEl = el.createEl('p', {
      cls: 'ct-modal-desc',
      text:
        'Connecting opens the provider\'s sign-in page in the Web Viewer. Tokens are stored ' +
        'in the OS keychain, never in this plugin\'s data.json.',
    });

    el.createEl('label', { text: 'Name', cls: 'ct-modal-label' });
    const nameInput = el.createEl('input', { type: 'text', placeholder: 'vercel', cls: 'ct-modal-input' });

    el.createEl('label', { text: 'URL', cls: 'ct-modal-label' });
    const urlInput = el.createEl('input', {
      type: 'text',
      placeholder: 'https://mcp.vercel.com/',
      cls: 'ct-modal-input',
    });

    el.createEl('label', { text: 'Grant type', cls: 'ct-modal-label' });
    const grantSelect = el.createEl('select', { cls: 'ct-modal-input', attr: { 'aria-label': 'Grant type' } });
    grantSelect.createEl('option', { text: 'Authorization code (sign in as yourself)', value: 'authorization_code' });
    grantSelect.createEl('option', { text: 'Client credentials (machine-to-machine, no sign-in)', value: 'client_credentials' });

    el.createEl('label', { text: 'Scopes (optional, space-separated)', cls: 'ct-modal-label' });
    const scopesInput = el.createEl('input', {
      type: 'text',
      placeholder: 'openid profile email',
      cls: 'ct-modal-input',
    });

    el.createEl('label', { text: 'Tool filter (optional)', cls: 'ct-modal-label' });
    const filterModeSelect = el.createEl('select', { cls: 'ct-modal-input', attr: { 'aria-label': 'Tool filter' } });
    filterModeSelect.createEl('option', { text: 'No filter', value: 'none' });
    filterModeSelect.createEl('option', { text: 'Allow only these', value: 'allow' });
    filterModeSelect.createEl('option', { text: 'Deny these', value: 'deny' });
    const toolsInput = el.createEl('textarea', { cls: 'ct-modal-input ct-modal-textarea' });
    toolsInput.placeholder = 'buy_pro\nbuy_credits';
    toolsInput.style.display = 'none';
    filterModeSelect.addEventListener('change', () => {
      toolsInput.style.display = filterModeSelect.value === 'none' ? 'none' : '';
    });

    const advanced = el.createEl('details');
    advanced.createEl('summary', { text: 'Advanced' });
    const clientIdLabel = advanced.createEl('label', { text: 'Client ID (skips Dynamic Client Registration)', cls: 'ct-modal-label' });
    const clientIdInput = advanced.createEl('input', { type: 'text', cls: 'ct-modal-input' });
    const clientSecretLabel = advanced.createEl('label', { text: 'Client secret (only for confidential clients)', cls: 'ct-modal-label' });
    // `type=password` so the value is masked and browsers/Obsidian don't offer to
    // remember it. The typed literal is passed straight to registerServer(), which
    // puts it in the OS keychain — it is deliberately NOT added to `entry` below,
    // because mcpRegistrationSchema rejects literal secrets (the agent tool path
    // must use a ${NAME} placeholder, since tool arguments are logged verbatim).
    const clientSecretInput = advanced.createEl('input', { type: 'password', cls: 'ct-modal-input' });
    clientSecretInput.autocomplete = 'off';
    advanced.createEl('label', { text: 'Authorization server URL (skips discovery)', cls: 'ct-modal-label' });
    const asUrlInput = advanced.createEl('input', { type: 'text', cls: 'ct-modal-input' });
    const audienceLabel = advanced.createEl('label', { text: 'Audience (optional — Auth0 API identifier)', cls: 'ct-modal-label' });
    const audienceInput = advanced.createEl('input', {
      type: 'text',
      placeholder: 'bankrate-api',
      cls: 'ct-modal-input',
    });
    const redirectUriLabel = advanced.createEl('label', { text: 'Redirect URI (optional — e.g. http://localhost:3118/callback for Slack)', cls: 'ct-modal-label' });
    const redirectUriInput = advanced.createEl('input', {
      type: 'text',
      placeholder: 'http://localhost:3118/callback',
      cls: 'ct-modal-input',
    });

    /**
     * Reshape the form for the selected grant. Redirect URI is hidden rather
     * than merely ignored for client_credentials because the schema rejects it
     * outright — leaving it visible would invite a value that fails validation
     * with no indication of why. Client ID and secret stop being optional
     * niceties and become the whole of the credentials, so Advanced is forced
     * open: otherwise the two fields the grant cannot work without are behind a
     * collapsed disclosure labelled "Advanced".
     */
    const applyGrantVisibility = () => {
      const m2m = grantSelect.value === 'client_credentials';
      introEl.textContent = m2m
        ? 'The plugin authenticates as itself using a client ID and secret — no browser and no sign-in. '
          + 'The secret is stored in the OS keychain, never in this plugin\'s data.json.'
        : 'Connecting opens the provider\'s sign-in page in the Web Viewer. Tokens are stored '
          + 'in the OS keychain, never in this plugin\'s data.json.';
      redirectUriLabel.style.display = m2m ? 'none' : '';
      redirectUriInput.style.display = m2m ? 'none' : '';
      audienceLabel.textContent = m2m
        ? 'Audience (required by some providers — e.g. an Auth0 API identifier)'
        : 'Audience (optional — Auth0 API identifier)';
      clientIdLabel.textContent = m2m ? 'Client ID (required)' : 'Client ID (skips Dynamic Client Registration)';
      clientSecretLabel.textContent = m2m ? 'Client secret (required)' : 'Client secret (only for confidential clients)';
      if (m2m) advanced.open = true;
    };
    grantSelect.addEventListener('change', applyGrantVisibility);
    applyGrantVisibility();
    const errorEl = el.createEl('p', { cls: 'ct-modal-error' });
    errorEl.style.display = 'none';
    const statusEl = el.createEl('p', { cls: 'ct-modal-desc' });
    statusEl.style.display = 'none';

    const buttonRow = el.createDiv('ct-modal-button-row');
    const cancelBtn = buttonRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());
    const saveBtn = buttonRow.createEl('button', { text: 'Connect', cls: 'mod-cta' });

    const showError = (msg: string) => {
      errorEl.textContent = msg;
      errorEl.style.display = '';
    };

    let connecting = false;
    const handleConnect = async () => {
      if (connecting) return;
      errorEl.style.display = 'none';

      const registry = this.plugin.oauthMcpRegistry;
      if (!registry) { showError('OAuth MCP registration is unavailable in this context.'); return; }

      const mode = filterModeSelect.value;
      const toolNames = toolsInput.value.split('\n').map(t => t.trim()).filter(Boolean);
      const isClientCredentials = grantSelect.value === 'client_credentials';
      const entry = {
        name: nameInput.value.trim(),
        type: 'oauth' as const,
        url: urlInput.value.trim(),
        ...(scopesInput.value.trim() ? { scopes: scopesInput.value.trim() } : {}),
        ...(mode !== 'none' && toolNames.length > 0 ? { tools: { [mode]: toolNames } } : {}),
        ...(clientIdInput.value.trim() ? { clientId: clientIdInput.value.trim() } : {}),
        ...(asUrlInput.value.trim() ? { authorizationServerUrl: asUrlInput.value.trim() } : {}),
        // Suppressed for client_credentials, which the schema rejects it for. The
        // field is hidden in that mode, but a value typed before switching grant
        // would otherwise survive in the DOM and fail validation.
        ...(!isClientCredentials && redirectUriInput.value.trim() ? { redirectUri: redirectUriInput.value.trim() } : {}),
        ...(isClientCredentials ? { grantType: 'client_credentials' as const } : {}),
        ...(audienceInput.value.trim() ? { audience: audienceInput.value.trim() } : {}),
      };

      if (!entry.name) { showError('Name is required.'); return; }
      if (!entry.url) { showError('URL is required.'); return; }
      // The schema cannot check this: the typed secret is deliberately kept out of
      // `entry` (see the input's declaration), so registerServer() owns the rule.
      // Checking here too turns a round-trip failure into an inline message.
      if (isClientCredentials && !clientSecretInput.value) {
        showError('The client credentials grant requires a client secret.');
        return;
      }

      // Validate against the same schema the agent tool path uses, so the two
      // entry points cannot drift on what counts as a valid OAuth server.
      const parsed = mcpRegistrationSchema.safeParse(entry);
      if (!parsed.success) {
        showError(parsed.error.issues[0]?.message ?? 'Invalid OAuth MCP configuration.');
        return;
      }

      connecting = true;
      saveBtn.setAttribute('disabled', 'true');
      cancelBtn.setAttribute('disabled', 'true');
      saveBtn.textContent = 'Connecting…';
      statusEl.textContent = isClientCredentials
        ? 'Requesting a token…'
        : 'Waiting for you to finish signing in…';
      statusEl.style.display = '';

      // Read the secret here rather than from `entry` — see the input's declaration.
      const result = await connectOAuthMcpServer(registry, entry, clientSecretInput.value || undefined);

      connecting = false;
      statusEl.style.display = 'none';
      saveBtn.removeAttribute('disabled');
      cancelBtn.removeAttribute('disabled');
      saveBtn.textContent = 'Connect';

      if (!result.success) {
        showError(result.message || 'Could not connect this OAuth MCP server.');
        return;
      }

      new Notice(`Connected OAuth MCP server "${entry.name}".`);
      this.close();
      this.onSaved();
    };

    saveBtn.addEventListener('click', () => { void handleConnect(); });
    // Enter-to-submit, matching the stdio and HTTP forms. This is why
    // handleConnect keeps its own `connecting` guard: a keypress reaches the
    // handler even while the Connect button is disabled, so the disabled
    // attribute alone would not prevent a second consent round-trip.
    const submitOnEnter = (e: KeyboardEvent) => { if (e.key === 'Enter') void handleConnect(); };
    nameInput.addEventListener('keydown', submitOnEnter);
    urlInput.addEventListener('keydown', submitOnEnter);
    scopesInput.addEventListener('keydown', submitOnEnter);

    setTimeout(() => nameInput.focus(), 50);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Settings tab
// ───────────────────────────────────────────────────────────────────────────

export type SettingsTabId = 'general' | 'claude' | 'tools' | 'vault' | 'features' | 'projects' | 'secrets' | 'scheduled' | 'remote' | 'skills' | 'mcp';

const TAB_GROUPS: { label: string; tabs: { id: SettingsTabId; label: string }[] }[] = [
  { label: 'Preferences', tabs: [
    { id: 'general', label: 'General' }, { id: 'claude', label: 'Agent' },
    { id: 'tools', label: 'Tools' }, { id: 'vault', label: 'Vault' }, { id: 'features', label: 'Features' },
  ] },
  { label: 'Workspace', tabs: [
    { id: 'projects', label: 'Projects' }, { id: 'secrets', label: 'Secrets' }, { id: 'scheduled', label: 'Scheduled' },
  ] },
  { label: 'Extensions', tabs: [{ id: 'skills', label: 'Skills' }, { id: 'mcp', label: 'MCP' }] },
  { label: 'Connectivity', tabs: [{ id: 'remote', label: 'Remote' }] },
];

/** Flat list of every settings section, in sidebar order (used for host-registered sections). */
export const SETTINGS_SECTIONS: { id: SettingsTabId; label: string }[] = TAB_GROUPS.flatMap((g) => g.tabs);

const PROVIDER_TAB_LABELS: Record<AgentHarness, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

const PERMISSION_MODE_LABELS: Record<PluginSettings['permissionMode'], string> = {
  default: 'Prompt for permissions',
  acceptEdits: 'Accept edits automatically',
  bypassPermissions: 'Bypass all permissions',
  plan: 'Plan only (read & propose, no execute)',
  dontAsk: 'Silent deny (CI/cron)',
  auto: 'Auto-approve',
};

export class ClaudeThreadsSettingTab extends PluginSettingTab {
  /** Survives re-renders (display() is called after toggles, modals, etc.). */
  private activeTab: SettingsTabId = 'general';
  private selectedHarnessTab: AgentHarness | null = null;
  private refreshingHarnessModels = new Set<AgentHarness>();
  private harnessRefreshStatus = new Map<AgentHarness, { text: string; isError?: boolean }>();
  private selectedProjectId: string | null = null;
  private selectedSecretName: string | null = null;
  private mcpSyncUnsub: (() => void) | null = null;

  /** Switch the (single-pane) settings to a section before it is opened. */
  showSection(id: SettingsTabId): void {
    this.activeTab = id;
  }

  /** Switch to Settings → Agent with a specific harness provider tab selected. */
  showHarnessProvider(harness: AgentHarness): void {
    this.activeTab = 'claude';
    this.selectedHarnessTab = harness;
  }

  showNewProject(): void {
    this.activeTab = 'projects';
    this.selectedProjectId = '';
  }

  /**
   * When set, this instance renders exactly one section with no in-pane
   * navigation: the host (Geode) lists the sections in its own sidebar.
   */
  constructor(
    app: App,
    private plugin: ClaudeThreadsPlugin,
    private fixedSection?: SettingsTabId,
  ) {
    super(app, plugin);
    if (fixedSection) this.activeTab = fixedSection;
  }

  /** Re-renders any open Kanban board / Agent Dashboard leaves so a setting toggled here (e.g. scheduled-thread stacking) takes effect immediately, without requiring the user to close and reopen the tab. */
  private refreshKanbanAndDashboardViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(KANBAN_VIEW_TYPE)) {
      (leaf.view as KanbanView).render();
    }
    for (const leaf of this.app.workspace.getLeavesOfType(AGENT_VIEW_TYPE)) {
      (leaf.view as AgentDashboard).render();
    }
  }

  /**
   * Adds model options for `harness` to a dropdown. For Claude, family aliases
   * appear first followed by pinned catalog models (with a built-in fallback).
   * For Codex, OpenCode, and Antigravity, options come from each harness's
   * discovered/cached catalog. Any saved `currentValue` not yet in the catalog
   * is preserved so opening Settings before discovery never resets it.
   */
  private addModelOptionsForHarness(
    dropdown: import('obsidian').DropdownComponent,
    harness: AgentHarness,
    opts: { includeCliDefault?: boolean; currentValue?: string } = {},
  ): void {
    const seen = new Set<string>();
    if (opts.includeCliDefault) {
      dropdown.addOption('', 'CLI default');
      seen.add('');
    }
    const discovered = this.plugin.discoveredModelsByHarness?.[harness] ?? [];
    if (harness === 'claude') {
      for (const opt of buildClaudeModelOptions(discovered)) {
        if (opt.value && !seen.has(opt.value)) {
          dropdown.addOption(opt.value, opt.label);
          seen.add(opt.value);
        }
      }
    } else {
      for (const m of discovered) {
        if (m.value && !seen.has(m.value)) {
          dropdown.addOption(m.value, m.displayName || m.value);
          seen.add(m.value);
        }
      }
    }
    const saved = (opts.currentValue ?? '').trim();
    if (saved && !seen.has(saved)) {
      dropdown.addOption(saved, `${saved} (saved)`);
    }
  }

  private addModelOptions(
    dropdown: import('obsidian').DropdownComponent,
    opts: { includeCliDefault?: boolean; currentValue?: string } = {},
  ): void {
    this.addModelOptionsForHarness(dropdown, this.plugin.settings.agentHarness ?? 'claude', opts);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    if (Platform.isMobile) {
      this.renderMobileOnlySettings(containerEl);
      return;
    }

    if (this.fixedSection) {
      const hostedBody = containerEl.createDiv({ cls: 'ct-settings-tab-body is-hosted' });
      this.renderActiveTab(hostedBody);
      this.applyHelpTextMode(hostedBody);
      this.groupSectionsCollapsible(hostedBody);
      return;
    }

    const shell = containerEl.createDiv({ cls: 'ct-settings-shell' });
    const compact = shell.createDiv({ cls: 'ct-settings-compact-nav' });
    compact.createEl('strong', { text: 'Agent Threads' });
    const selectLabel = compact.createEl('label');
    selectLabel.createSpan({ text: 'Settings section' });
    const select = selectLabel.createEl('select', { attr: { 'aria-label': 'Settings section' } });
    for (const group of TAB_GROUPS) {
      const options = select.createEl('optgroup', { attr: { label: group.label } });
      for (const tab of group.tabs) options.createEl('option', { text: tab.label, value: tab.id });
    }
    select.value = this.activeTab;
    select.addEventListener('change', () => {
      const retainFocus = select === select.ownerDocument.activeElement;
      this.activeTab = select.value as SettingsTabId;
      this.display();
      if (retainFocus) containerEl.querySelector<HTMLSelectElement>('.ct-settings-compact-nav select')?.focus();
    });

    this.renderActiveTab(shell.createDiv({ cls: 'ct-settings-tab-body' }));
  }

  private static readonly HELP_PREF_KEY = 'claude-threads:settings-show-help';

  /**
   * Sidebar-hosted sections: setting descriptions collapse behind an (i) button
   * beside each title, with one global "Show help text" toggle. Descriptions
   * holding links or controls stay inline so nothing interactive is hidden.
   */
  private applyHelpTextMode(body: HTMLElement): void {
    const items = Array.from(body.querySelectorAll<HTMLElement>('.setting-item')).filter(item => {
      const desc = item.querySelector<HTMLElement>('.setting-item-description');
      return !!desc && desc.textContent?.trim() && !desc.querySelector('a, button, input, select, textarea');
    });
    if (items.length === 0) return;
    let showHelp = false;
    try { showHelp = window.localStorage.getItem(ClaudeThreadsSettingTab.HELP_PREF_KEY) === '1'; } catch { /* storage unavailable */ }
    body.toggleClass('is-help-visible', showHelp);

    const toggle = body.createDiv({ cls: 'ct-help-toggle' });
    const label = toggle.createEl('label');
    const box = label.createEl('input', { type: 'checkbox', attr: { 'aria-label': 'Show help text' } });
    box.checked = showHelp;
    label.createSpan({ text: 'Show help text' });
    box.addEventListener('change', () => {
      try { window.localStorage.setItem(ClaudeThreadsSettingTab.HELP_PREF_KEY, box.checked ? '1' : '0'); } catch { /* ignore */ }
      body.toggleClass('is-help-visible', box.checked);
    });
    body.prepend(toggle);

    for (const item of items) {
      const desc = item.querySelector<HTMLElement>('.setting-item-description')!;
      const name = item.querySelector<HTMLElement>('.setting-item-name');
      if (!name) continue;
      const text = desc.textContent!.trim();
      const icon = name.createEl('button', { cls: 'ct-help-icon', text: 'i', attr: { type: 'button', title: text, 'aria-label': `Help: ${text}`, 'aria-expanded': 'false' } });
      icon.addEventListener('click', (event) => {
        event.preventDefault();
        item.toggleClass('is-help-open', !item.hasClass('is-help-open'));
        icon.setAttribute('aria-expanded', String(item.hasClass('is-help-open')));
      });
    }
  }

  /**
   * Sidebar-hosted sections: fold each heading and the rows under it into a
   * collapsible group so long tabs (Agent, MCP) don't need scrolling. The first
   * group starts open; open/closed state is remembered per heading.
   */
  private groupSectionsCollapsible(body: HTMLElement): void {
    const isHeading = (el: Element) => el.matches('.setting-item-heading, h3');
    const kids = Array.from(body.children);
    if (kids.filter(isHeading).length < 2) return;
    const store = (() => { try { return window.localStorage; } catch { return null; } })();
    let group: HTMLDetailsElement | null = null;
    let index = 0;
    for (const el of kids) {
      if (isHeading(el)) {
        const nameEl = el.querySelector('.setting-item-name');
        const title = (nameEl?.firstChild?.textContent ?? el.textContent ?? '').trim() || `group-${index}`;
        const key = `claude-threads:settings-group:${this.activeTab}:${title}`;
        const saved = store?.getItem(key);
        group = body.createEl('details', { cls: 'ct-settings-group' });
        group.open = saved === null || saved === undefined ? index === 0 : saved === '1';
        el.before(group);
        const summary = group.createEl('summary');
        summary.appendChild(el);
        const g = group;
        g.addEventListener('toggle', () => { try { store?.setItem(key, g.open ? '1' : '0'); } catch { /* ignore */ } });
        index++;
      } else if (group && !el.matches('.ct-help-toggle')) {
        group.appendChild(el);
      }
    }
  }

  private renderActiveTab(body: HTMLElement): void {
    switch (this.activeTab) {
      case 'general': this.renderGeneralTab(body); break;
      case 'claude': this.renderClaudeTab(body); break;
      case 'tools': this.renderToolsTab(body); break;
      case 'vault': this.renderVaultTab(body); break;
      case 'features': this.renderFeaturesTab(body); break;
      case 'projects': this.renderProjectsTab(body); break;
      case 'secrets': this.renderSecretsTab(body); break;
      case 'scheduled': this.renderScheduledTab(body); break;
      case 'remote': this.renderRemoteTab(body); break;
      case 'skills': this.renderSkillsTab(body); break;
      case 'mcp': this.renderMcpTab(body); break;
    }
  }

  // ── General ─────────────────────────────────────────────────────────────

  private renderGeneralTab(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName('Conversation placement')
      .setDesc('Keep chat in its classic sidebar, or use a main-area conversation with one reusable native companion panel.')
      .addDropdown((drop) =>
        drop
          .addOption('classic', 'Classic sidebar')
          .addOption('conversation-first', 'Conversation first (default)')
          .setValue(this.plugin.settings.threadViewPlacement ?? 'conversation-first')
          .onChange(async (value) => {
            const previous = this.plugin.settings.threadViewPlacement;
            const next = value as PluginSettings['threadViewPlacement'];
            const { transitionConversationPlacement } = require('./conversationFirstPlacement') as typeof import('./conversationFirstPlacement');
            try {
              await transitionConversationPlacement(
                this.plugin.settings,
                next,
                () => this.plugin.activateView(),
                () => this.plugin.saveSettings(),
              );
            } catch (error) {
              drop.setValue(previous);
              const message = error instanceof Error ? error.message : String(error);
              new Notice(`Could not change conversation placement: ${message}`);
            }
          }),
      );

    new Setting(containerEl)
      .setName('Layout density')
      .setDesc('How compact the conversation view feels.')
      .addDropdown((drop) =>
        drop
          .addOption('compact', 'Compact')
          .addOption('comfortable', 'Comfortable (default)')
          .addOption('spacious', 'Spacious')
          .setValue(this.plugin.settings.layoutDensity ?? 'comfortable')
          .onChange(async (value) => {
            this.plugin.settings.layoutDensity = value as LayoutDensity;
            await this.plugin.saveSettings();
            this.plugin.getView()?.applyDensity();
          }),
      );

    new Setting(containerEl)
      .setName('Tool call style')
      .setDesc('How tool calls ("Working", "Exploring", ...) look in the conversation. Applies immediately.')
      .addDropdown((drop) =>
        drop
          .addOption('chips', 'Chips')
          .addOption('tree', 'Tree (default)')
          .addOption('cards', 'Cards')
          .setValue(normalizeToolCallStyle(this.plugin.settings.toolCallStyle))
          .onChange(async (value) => {
            this.plugin.settings.toolCallStyle = normalizeToolCallStyle(value);
            await this.plugin.saveSettings();
            this.plugin.applyToolCallStyle();
          }),
      );

    new Setting(containerEl)
      .setName('Context footer command')
      .setDesc(
        'Shell command that populates the context bar below the input area (git branch, PR, dev URL, …). ' +
        'Receives {cwd, workspace:{current_dir}} as JSON on stdin. Output may be a JSON array of status tags ' +
        '({label, url?, icon?, tone?, kind?}) or legacy plaintext (split on double-spaces). Run per-thread ' +
        'in the background (desktop only); a kind:"pr" tag drives the PR pill. Compatible with the Claude Code ' +
        'statusLine script. Leave empty to disable.',
      )
      .addText((text) => {
        text
          .setPlaceholder('bash $HOME/claude-config/bin/statusline-command.sh')
          .setValue(this.plugin.settings.statusLineCommand)
          .onChange(async (value) => {
            this.plugin.settings.statusLineCommand = value;
            await this.plugin.saveSettings();
            this.plugin.getView()?.updateStatusLineCommand();
          });
        text.inputEl.addClass('ct-settings-wide-input');
      });

    new Setting(containerEl).setName('Pull requests').setHeading();

    new Setting(containerEl)
      .setName('Create PR message')
      .setDesc('Sent directly to the active agent. This may call a skill defined by your agent system. Blank uses /create-pr.')
      .addTextArea((area) => {
        area
          .setPlaceholder('/create-pr')
          .setValue(this.plugin.settings.createPrMessage)
          .onChange(async (value) => {
            this.plugin.settings.createPrMessage = value;
            await this.plugin.saveSettings();
          });
        area.inputEl.addClass('ct-settings-wide-input');
      });

    new Setting(containerEl)
      .setName('Create draft PR message')
      .setDesc('Sent directly to the active agent for draft PRs. This may call a skill defined by your agent system. Blank uses /create-pr --draft.')
      .addTextArea((area) => {
        area
          .setPlaceholder('/create-pr --draft')
          .setValue(this.plugin.settings.createDraftPrMessage)
          .onChange(async (value) => {
            this.plugin.settings.createDraftPrMessage = value;
            await this.plugin.saveSettings();
          });
        area.inputEl.addClass('ct-settings-wide-input');
      });

    new Setting(containerEl)
      .setName('Offer Chief of Staff on first run')
      .setDesc('On a brand-new install, add the Chief of Staff skills and start a Chief of Staff thread. Off shows the static getting-started guide instead. Run "Set up Chief of Staff" from the command palette any time.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.offerChiefOfStaffOnFirstRun ?? true).onChange(async (value) => {
          this.plugin.settings.offerChiefOfStaffOnFirstRun = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Keep computer awake')
      .setDesc('Prevent sleep while an agent is responding. Shows ☕ in the status bar when active.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.wakeLockEnabled).onChange(async (value) => {
          this.plugin.settings.wakeLockEnabled = value;
          this.plugin.wakeLock.setEnabled(value);
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Debug logging')
      .setDesc('Verbose console logs for stream events, session lifecycle, and relay connections. Turn on only when diagnosing issues.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.debugLogging ?? false).onChange(async (value) => {
          this.plugin.settings.debugLogging = value;
          setDebugLogging(value);
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Diagnostics')
      .setDesc(
        'Collect local-only performance counters and renderer CPU/memory samples so a slowdown can be diagnosed. ' +
        'Nothing ever leaves your machine. Use "Copy diagnostics" (or the "Generate diagnostics report" command) to ' +
        'save a redacted report to agent-threads-diagnostics/ and copy it to your clipboard for a GitHub issue.',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.telemetryEnabled ?? true).onChange(async (value) => {
          this.plugin.settings.telemetryEnabled = value;
          telemetry.setEnabled(value);
          await this.plugin.saveSettings();
        }),
      )
      .addButton((btn) =>
        btn
          .setButtonText('Copy diagnostics')
          .onClick(() => {
            void this.plugin.runDiagnosticsReport?.();
          }),
      );
  }

  // ── Agent harness ───────────────────────────────────────────────────────

  private renderClaudeTab(containerEl: HTMLElement): void {
    // Loaded lazily here (desktop-only) so custom addIcon() calls stay out of mobile init.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { HARNESS_BRAND_ICONS } = require('./harnessBrandIcons') as typeof import('./harnessBrandIcons');

    // ── Shared workspace & agent defaults ───────────────────────────────────
    const sharedEl = containerEl.createDiv({ cls: 'ct-agent-shared-defaults' });

    const harnessSetting = new Setting(sharedEl)
      .setName('Agent harness')
      .setDesc('Default local coding agent for new threads. Existing threads retain the harness that created them. Configure each provider below.')
      .addDropdown((dropdown) =>
        dropdown
          .addOption('claude', 'Claude Code')
          .addOption('codex', 'OpenAI Codex')
          .addOption('opencode', 'OpenCode')
          .addOption('antigravity', 'Antigravity')
          .setValue(this.plugin.settings.agentHarness ?? 'claude')
          .onChange(async (value) => {
            const nextHarness: AgentHarness = isAgentHarness(value) ? value : 'claude';
            this.plugin.settings.agentHarness = nextHarness;
            this.selectedHarnessTab = nextHarness;
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
            this.display();
          }),
      );
    // Managed policy (advisory; launch is enforced elsewhere): a harness the administrator removed on this computer
    // stays visible but cannot be chosen, and the setting is never rewritten (policy is a gate, not a mutation).
    {
      const policy = this.plugin.managedPolicy?.peek();
      const dropdown = harnessSetting.controlEl?.querySelector?.('select');
      let managed = false;
      for (const option of Array.from(dropdown?.options ?? [])) {
        if (!isAgentHarness(option.value) || !harnessDenyReason(policy, { kind: 'machine' }, option.value)) continue;
        managed = true;
        option.disabled = true;
        option.text = `${option.text} \u2014 managed by your administrator`;
      }
      if (managed) harnessSetting.descEl.createDiv({ cls: 'ct-managed-note is-visible', text: 'Managed by your administrator: some harnesses are not allowed on this computer.' });
    }

    new Setting(sharedEl)
      .setName('Default working directory')
      .setDesc('Starting directory for new threads when no Project folder applies. Leave empty to use the vault root.')
      .addText((text) =>
        text
          .setPlaceholder(this.plugin.getEffectiveCwd())
          .setValue(this.plugin.settings.defaultCwd)
          .onChange(async (value) => {
            this.plugin.settings.defaultCwd = value;
            await this.plugin.saveSettings();
          })
          .then((component) => this.addDirectoryBrowse(component.inputEl, this.plugin.settings.defaultCwd || undefined)),
      );

    new Setting(sharedEl)
      .setName('Worktree location')
      .setDesc(
        'Where enter_worktree creates worktrees across all harnesses. Leave empty to use ~/.geode/worktrees. '
        + 'Must be durable storage — a temp directory is cleared on reboot, which deletes '
        + 'the worktree and any uncommitted work in it.',
      )
      .addText((text) =>
        text
          .setPlaceholder('~/.geode/worktrees')
          .setValue(this.plugin.settings.worktreeRoot ?? '')
          .onChange(async (value) => {
            this.plugin.settings.worktreeRoot = value.trim();
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          }),
      );

    // GitHub connection (Geode >= 0.25 only; hidden elsewhere so Obsidian is unchanged).
    if (this.plugin.githubBroker?.available) {
      new Setting(sharedEl)
        .setName('Use Geode GitHub connection')
        .setDesc(
          'Let threads use the GitHub account connected in Geode (Settings → GitHub) for git over HTTPS, the gh CLI and '
          + 'the GitHub API with no personal access token. The token is handed to a '
          + 'credential helper via a short-lived private file, never put in prompts, logs or environment variables, and '
          + 'it reaches every repository the Geode GitHub App is installed on. Your own GH_TOKEN, gh login and git '
          + 'credential helpers always take priority.',
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.githubConnectionEnabled !== false)
            .onChange(async (value) => {
              this.plugin.settings.githubConnectionEnabled = value;
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
              // Apply to the host runtime dir now.
              if (value) void this.plugin.githubHost?.start();
              else {
                void this.plugin.githubHost?.stop();
                void this.plugin.localDaemonGithub?.stop();
              }
            }),
        );

      new Setting(sharedEl)
        .setName('GitHub commit email')
        .setDesc(
          'Email used for commits made with the Geode connection. Leave empty to use your GitHub noreply address '
          + '(ID+login@users.noreply.github.com), which keeps your real email private. Only applied where a repository '
          + 'has no user.email of its own.',
        )
        .addText((text) =>
          text
            .setPlaceholder('ID+login@users.noreply.github.com')
            .setValue(this.plugin.settings.githubCommitEmail ?? '')
            .onChange(async (value) => {
              this.plugin.settings.githubCommitEmail = value.trim();
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );
    }

    new Setting(sharedEl)
      .setName('Extra environment variables')
      .setDesc('KEY=VALUE pairs (one per line) merged into local agent session environments.')
      .addTextArea((text) =>
        text
          .setPlaceholder('AWS_PROFILE=my-sso-profile\nAWS_REGION=us-east-1')
          .setValue(this.plugin.settings.extraEnv)
          .onChange(async (value) => {
            this.plugin.settings.extraEnv = value;
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          }),
      );

    // ── Per-provider tabs & settings ────────────────────────────────────────
    const providersEl = containerEl.createDiv({ cls: 'ct-agent-providers-section' });
    const headerEl = providersEl.createDiv({ cls: 'ct-agent-providers-header' });
    headerEl.createDiv({ cls: 'ct-agent-providers-title', text: 'Harness providers' });
    headerEl.createDiv({
      cls: 'ct-agent-providers-desc setting-item-description',
      text: 'Configure binary paths, default models, permission overrides, and options per provider without changing your default harness.',
    });

    const defaultHarness: AgentHarness = this.plugin.settings.agentHarness ?? 'claude';
    const activeProvider: AgentHarness = this.selectedHarnessTab ?? defaultHarness;

    const tabList = providersEl.createDiv({
      cls: 'ct-provider-tabs',
      attr: { role: 'tablist', 'aria-label': 'Harness providers' },
    });

    for (const h of AGENT_HARNESSES) {
      const isSelected = h === activeProvider;
      const btn = tabList.createEl('button', {
        cls: 'ct-provider-tab' + (isSelected ? ' is-active' : ''),
        attr: {
          type: 'button',
          role: 'tab',
          id: `ct-provider-tab-${h}`,
          'aria-selected': String(isSelected),
          'aria-controls': `ct-provider-panel-${h}`,
          tabindex: isSelected ? '0' : '-1',
          'data-harness': h,
        },
      });
      const iconSpan = btn.createSpan({ cls: 'ct-provider-tab-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(iconSpan, HARNESS_BRAND_ICONS[h]);
      btn.createSpan({ cls: 'ct-provider-tab-label', text: PROVIDER_TAB_LABELS[h] });
      if (h === defaultHarness) {
        btn.createSpan({ cls: 'ct-provider-tab-badge', text: 'Default' });
      }
      btn.addEventListener('click', () => {
        if (activeProvider === h && this.selectedHarnessTab === h) return;
        this.selectedHarnessTab = h;
        this.display();
      });
      btn.addEventListener('keydown', (e: KeyboardEvent) => {
        const idx = AGENT_HARNESSES.indexOf(h);
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % AGENT_HARNESSES.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + AGENT_HARNESSES.length) % AGENT_HARNESSES.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = AGENT_HARNESSES.length - 1;
        if (nextIdx < 0) return;
        e.preventDefault();
        const nextH = AGENT_HARNESSES[nextIdx];
        this.selectedHarnessTab = nextH;
        this.display();
        this.containerEl.querySelector<HTMLButtonElement>(`#ct-provider-tab-${nextH}`)?.focus();
      });
    }

    const panelEl = providersEl.createDiv({
      cls: 'ct-provider-panel',
      attr: {
        role: 'tabpanel',
        id: `ct-provider-panel-${activeProvider}`,
        'aria-labelledby': `ct-provider-tab-${activeProvider}`,
      },
    });
    this.renderHarnessProviderPanel(panelEl, activeProvider);

    // macOS privacy notice
    const macOSNote = containerEl.createDiv({ cls: 'ct-settings-notice' });
    macOSNote.createEl('strong', { text: 'macOS users: ' });
    macOSNote.appendText(
      'The first time an agent accesses a folder like ~/Documents, macOS shows a privacy dialog. ' +
      'Click Allow — it only appears once per folder.',
    );
  }

  private renderHarnessProviderPanel(panelEl: HTMLElement, provider: AgentHarness): void {
    // 1. Provider binary path
    if (provider === 'claude') {
      new Setting(panelEl)
        .setName('Claude binary path')
        .setDesc('Path to the claude executable. Leave empty to find it on $PATH.')
        .addText((text) =>
          text
            .setPlaceholder('/opt/homebrew/bin/claude')
            .setValue(this.plugin.settings.claudeBinaryPath)
            .onChange(async (value) => {
              this.plugin.settings.claudeBinaryPath = value;
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
              scheduleCliProbe();
            }),
        );

      // Detected CLI version + stale-install warnings (desktop only). Re-probed
      // shortly after the path stops changing; never upgrades anything itself.
      const cliNoticeEl = panelEl.createDiv({ cls: 'ct-cli-notice' });
      const renderCliNotice = (): void => {
        if (!cliNoticeEl.isConnected) return;
        cliNoticeEl.empty();
        if (Platform.isMobile) return;
        const info = this.plugin.claudeCliInfo;
        if (info?.binaryPath === this.plugin.settings.claudeBinaryPath && info.version) {
          cliNoticeEl.createDiv({ cls: 'ct-cli-notice-version setting-item-description', text: `Detected claude CLI ${info.version}` });
        }
        for (const problem of this.plugin.getClaudeCliProblems()) {
          const row = cliNoticeEl.createDiv({ cls: problem.severity === 'warning' ? 'ct-settings-warning ct-cli-notice-row' : 'ct-cli-notice-row ct-cli-notice-soft' });
          row.createSpan({ text: problem.message });
          const command = problem.upgradeCommand;
          if (command) {
            const copy = row.createEl('button', { cls: 'ct-cli-notice-copy', text: 'Copy command' });
            copy.addEventListener('click', () => {
              void navigator.clipboard.writeText(command).then(() => new Notice('Copied upgrade command'));
            });
          }
        }
      };
      let cliProbeTimer: number | undefined;
      const scheduleCliProbe = (): void => {
        window.clearTimeout(cliProbeTimer);
        cliProbeTimer = window.setTimeout(() => { void this.plugin.refreshClaudeCliInfo().then(renderCliNotice); }, 600);
      };
      renderCliNotice();
      void this.plugin.refreshClaudeCliInfo().then(renderCliNotice);
    } else if (provider === 'codex') {
      new Setting(panelEl)
        .setName('Codex binary path')
        .setDesc('Path to the codex executable. Codex threads use its local app-server for streaming, approvals, and durable sessions.')
        .addText((text) =>
          text
            .setPlaceholder('codex')
            .setValue(this.plugin.settings.codexBinaryPath ?? 'codex')
            .onChange(async (value) => {
              this.plugin.settings.codexBinaryPath = value || 'codex';
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );
    } else if (provider === 'opencode') {
      new Setting(panelEl)
        .setName('OpenCode binary path')
        .setDesc('Path to the opencode executable (desktop only). OpenCode threads run a local "opencode serve" per session and use the providers, API keys, and models configured in OpenCode. Model IDs use provider/model form, e.g. openai/gpt-5.')
        .addText((text) =>
          text
            .setPlaceholder('opencode')
            .setValue(this.plugin.settings.opencodeBinaryPath ?? 'opencode')
            .onChange(async (value) => {
              this.plugin.settings.opencodeBinaryPath = value || 'opencode';
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );
    } else if (provider === 'antigravity') {
      new Setting(panelEl)
        .setName('Antigravity binary path')
        .setDesc('Path to the agy executable (desktop only). Antigravity threads run a local "agy acp" per session and use the Google sign-in and model catalog of your Antigravity CLI: run agy once and sign in first.')
        .addText((text) =>
          text
            .setPlaceholder('agy')
            .setValue(this.plugin.settings.antigravityBinaryPath ?? 'agy')
            .onChange(async (value) => {
              this.plugin.settings.antigravityBinaryPath = value || 'agy';
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );
    }

    // 2. Per-provider Default model + Refresh models action
    const currentDefaultModel = resolveHarnessDefaultModel(this.plugin.settings, provider) ?? '';
    const catalogCount = this.plugin.discoveredModelsByHarness?.[provider]?.length ?? 0;
    const baseModelDesc: Record<AgentHarness, string> = {
      claude:
        'Default model for Claude Code turns unless a thread overrides it with /model. '
        + '"CLI default" defers to the Claude Code CLI configuration. '
        + 'Aliases always track the latest version; pinned IDs lock to a specific release.',
      codex:
        'Default model for OpenAI Codex threads unless overridden per thread. '
        + '"CLI default" uses your local Codex configuration.',
      opencode:
        'Default model (provider/model) for OpenCode threads unless overridden per thread. '
        + '"CLI default" uses your local OpenCode configuration.',
      antigravity:
        'Default model for Antigravity threads unless overridden per thread. '
        + 'Antigravity model entries include reasoning effort tiers (e.g. Low, Medium, High).',
    };
    const emptyCatalogHint = provider !== 'claude' && catalogCount === 0
      ? ' Click "Refresh models" or start a thread to load available models from your CLI.'
      : '';

    const defaultModelSetting = new Setting(panelEl)
      .setName('Default model')
      .setDesc(baseModelDesc[provider] + emptyCatalogHint)
      .addDropdown((dropdown) => {
        this.addModelOptionsForHarness(dropdown, provider, {
          includeCliDefault: true,
          currentValue: currentDefaultModel,
        });
        return dropdown
          .setValue(currentDefaultModel)
          .onChange(async (value) => {
            setHarnessDefaultModel(this.plugin.settings, provider, value);
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          });
      });

    if (!Platform.isMobile) {
      const isRefreshing = this.refreshingHarnessModels.has(provider);
      const canRefresh = typeof (this.plugin as { refreshHarnessModels?: unknown }).refreshHarnessModels === 'function';
      defaultModelSetting.addButton((btn) =>
        btn
          .setButtonText(isRefreshing ? 'Refreshing…' : 'Refresh models')
          .setDisabled(isRefreshing || !canRefresh)
          .onClick(async () => {
            if (this.refreshingHarnessModels.has(provider)) return;
            this.refreshingHarnessModels.add(provider);
            this.harnessRefreshStatus.delete(provider);
            this.display();
            try {
              const models = await this.plugin.refreshHarnessModels(provider);
              this.harnessRefreshStatus.set(provider, {
                text: models.length > 0
                  ? `Loaded ${models.length} model${models.length === 1 ? '' : 's'} from ${PROVIDER_TAB_LABELS[provider]}.`
                  : `No models reported by ${PROVIDER_TAB_LABELS[provider]}.`,
                isError: models.length === 0,
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              this.harnessRefreshStatus.set(provider, { text: message, isError: true });
            } finally {
              this.refreshingHarnessModels.delete(provider);
              this.display();
            }
          }),
      );
    }

    const refreshStatus = this.harnessRefreshStatus.get(provider);
    if (refreshStatus) {
      defaultModelSetting.descEl.createDiv({
        cls: `ct-model-refresh-status${refreshStatus.isError ? ' mod-warning' : ''}`,
        text: refreshStatus.text,
        attr: { role: 'status' },
      });
    }

    // 3. Per-provider Default permission mode override
    const globalPermMode = this.plugin.settings.permissionMode ?? 'acceptEdits';
    const globalPermLabel = PERMISSION_MODE_LABELS[globalPermMode] ?? globalPermMode;
    const currentPermOverride = resolveHarnessPermissionModeOverride(this.plugin.settings, provider) ?? '';
    const permDesc =
      'Overrides the global Permission mode (Settings → Tools) for threads on this provider unless a thread sets its own mode.'
      + (provider === 'antigravity'
        ? ' Bypass all permissions and Auto-approve launch agy with --dangerously-skip-permissions so background subagents do not stall on approvals.'
        : '');

    new Setting(panelEl)
      .setName('Default permission mode')
      .setDesc(permDesc)
      .addDropdown((drop) =>
        drop
          .addOption('', `Use global default (${globalPermLabel})`)
          .addOption('default', PERMISSION_MODE_LABELS.default)
          .addOption('acceptEdits', PERMISSION_MODE_LABELS.acceptEdits)
          .addOption('bypassPermissions', PERMISSION_MODE_LABELS.bypassPermissions)
          .addOption('plan', PERMISSION_MODE_LABELS.plan)
          .addOption('dontAsk', PERMISSION_MODE_LABELS.dontAsk)
          .addOption('auto', PERMISSION_MODE_LABELS.auto)
          .setValue(currentPermOverride)
          .onChange(async (value) => {
            setHarnessPermissionModeOverride(
              this.plugin.settings,
              provider,
              (value || undefined) as PluginSettings['permissionMode'] | undefined,
            );
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          }),
      );

    // 4. Provider-specific native options
    if (provider === 'claude') {
      new Setting(panelEl)
        .setName('Account / provider')
        .setDesc(
          'Claude account uses the CLI\'s own login. ' +
          'Amazon Bedrock sets CLAUDE_CODE_USE_BEDROCK=1 — also add AWS_PROFILE and AWS_REGION under Extra environment variables.',
        )
        .addDropdown((dropdown) =>
          dropdown
            .addOption('claude', 'Claude account (default)')
            .addOption('bedrock', 'Amazon Bedrock')
            .setValue(this.plugin.settings.provider ?? 'claude')
            .onChange(async (value) => {
              this.plugin.settings.provider = value as ProviderMode;
              awsCredsSetting.settingEl.style.display = value === 'bedrock' && !Platform.isMobile ? '' : 'none';
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );

      // Bedrock-only: verify (and, if needed, refresh) AWS credentials without
      // waiting for a turn to fail. Desktop only — reads the AWS config and SSO token cache directly.
      const awsCredsSetting = new Setting(panelEl)
        .setName('AWS credentials')
        .setDesc('Checks the profile from Extra environment variables (AWS_PROFILE), falling back to the default profile.');
      // style.display, not HTMLElement.toggle(): Geode's DOM shim has no toggle(), and the
      // throw aborted display() so every setting below this row never rendered.
      awsCredsSetting.settingEl.style.display = (this.plugin.settings.provider ?? 'claude') === 'bedrock' && !Platform.isMobile ? '' : 'none';
      const awsStatus = awsCredsSetting.descEl.createDiv({ cls: 'ct-auth-status' });
      const runAwsCheck = async (): Promise<void> => {
        awsStatus.setText('Checking…');
        awsStatus.removeClass('is-error');
        const res = await checkAwsCredentialsNow(this.plugin.settings);
        if (res.ok) awsStatus.setText(`Signed in — account ${res.account}`);
        else {
          awsStatus.addClass('is-error');
          awsStatus.setText(res.expired ? 'Not signed in (SSO session expired or missing).' : res.error);
        }
      };
      if (!Platform.isMobile) new Setting(panelEl)
        .setName('AWS profiles for the local daemon')
        .setDesc(
          'One profile per line. Threads that run on the local daemon (Run on: This Mac (container)) get a trimmed AWS config '
          + 'containing only these profiles, plus the AWS_PROFILE from Extra environment variables, and the SSO token of each '
          + 'profile\'s session (only that session\'s token file). Copied before each message, so a fresh sign-in on this Mac '
          + 'reaches the daemon. Amazon Bedrock threads always get their AWS_PROFILE. Leave empty to share nothing extra.',
        )
        .addTextArea((ta) =>
          ta
            .setPlaceholder('my-deploy-profile')
            .setValue(this.plugin.settings.containerAwsProfiles ?? '')
            .onChange(async (value) => {
              this.plugin.settings.containerAwsProfiles = value;
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );

      awsCredsSetting
        .addButton((btn) => btn.setButtonText('Check').onClick(() => void runAwsCheck()))
        .addButton((btn) =>
          btn.setButtonText('Sign in').onClick(async () => {
            btn.setDisabled(true);
            try {
              const profile = resolveSignInProfile(this.plugin.settings);
              const res = await reauthenticateAws(this.plugin.settings, undefined, {
                onProgress: (t) => awsStatus.setText(profile ? `${t} (profile ${profile})` : t),
              });
              if (res.ok) await runAwsCheck();
              else {
                awsStatus.addClass('is-error');
                awsStatus.setText(res.error);
              }
            } finally {
              btn.setDisabled(false);
            }
          }),
        );

      new Setting(panelEl)
        .setName('Thinking mode')
        .setDesc('Controls extended reasoning. "Adaptive" lets Claude decide; "Enabled" uses a fixed token budget; "Disabled" turns off extended thinking.')
        .addDropdown((drop) =>
          drop
            .addOption('disabled', 'Disabled')
            .addOption('adaptive', 'Adaptive (Claude decides)')
            .addOption('enabled', 'Enabled (fixed token budget)')
            .setValue(this.plugin.settings.thinkingMode ?? 'disabled')
            .onChange(async (value) => {
              this.plugin.settings.thinkingMode = value as PluginSettings['thinkingMode'];
              await this.plugin.saveSettings();
            }),
        );

      new Setting(panelEl)
        .setName('Thinking token budget')
        .setDesc('Maximum tokens for thinking when mode is "Enabled".')
        .addText((text) =>
          text
            .setPlaceholder('8000')
            .setValue(String(this.plugin.settings.thinkingBudgetTokens ?? 8000))
            .onChange(async (value) => {
              const n = parseInt(value, 10);
              if (!isNaN(n) && n > 0) {
                this.plugin.settings.thinkingBudgetTokens = n;
                await this.plugin.saveSettings();
              }
            }),
        );

      new Setting(panelEl)
        .setName('Effort level')
        .setDesc('How much reasoning effort Claude applies. "Default" uses the CLI default.')
        .addDropdown((drop) =>
          drop
            .addOption('default', 'Default')
            .addOption('low', 'Low (fastest)')
            .addOption('medium', 'Medium')
            .addOption('high', 'High')
            .addOption('xhigh', 'Extra high (Opus 4.7+)')
            .addOption('max', 'Max (Opus 4.6+, Sonnet 4.6)')
            .setValue(this.plugin.settings.effort ?? 'default')
            .onChange(async (value) => {
              this.plugin.settings.effort = value as PluginSettings['effort'];
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );

      new Setting(panelEl)
        .setName('Agent progress summaries')
        .setDesc('When enabled, running subagents emit an AI-generated progress summary every ~30 seconds.')
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.agentProgressSummaries ?? true)
            .onChange(async (value) => {
              this.plugin.settings.agentProgressSummaries = value;
              await this.plugin.saveSettings();
            }),
        );

      new Setting(panelEl)
        .setName('Enable 1M context window (beta)')
        .setDesc('Passes the context-1m-2025-08-07 beta header for Sonnet 4/4.5. Requires a model that supports it.')
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.enable1MContext ?? false)
            .onChange(async (value) => {
              this.plugin.settings.enable1MContext = value;
              await this.plugin.saveSettings();
            }),
        );

      // — Model escalation (Claude-specific) —
      new Setting(panelEl).setName('Model escalation').setHeading();

      new Setting(panelEl)
        .setName('Enable model escalation')
        .setDesc('When the keyword appears in a message, route that single turn to the escalation model. The keyword is stripped before sending.')
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.escalationEnabled).onChange(async (value) => {
            this.plugin.settings.escalationEnabled = value;
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
            this.display();
          }),
        );

      if (this.plugin.settings.escalationEnabled) {
        new Setting(panelEl)
          .setName('Escalation keyword')
          .setDesc('Word or phrase that triggers escalation.')
          .addText((text) =>
            text
              .setPlaceholder('/escalate')
              .setValue(this.plugin.settings.escalationKeyword)
              .onChange(async (value) => {
                this.plugin.settings.escalationKeyword = value || '/escalate';
                this.plugin.manager.updateSettings(this.plugin.settings);
                await this.plugin.saveSettings();
              }),
          );

        const currentEscalationModel = this.plugin.settings.escalationModel || 'opus';
        new Setting(panelEl)
          .setName('Escalation model')
          .setDesc('Model the escalation keyword routes that turn to.')
          .addDropdown((dropdown) => {
            this.addModelOptionsForHarness(dropdown, 'claude', { currentValue: currentEscalationModel });
            return dropdown
              .setValue(currentEscalationModel)
              .onChange(async (value) => {
                this.plugin.settings.escalationModel = value;
                this.plugin.manager.updateSettings(this.plugin.settings);
                await this.plugin.saveSettings();
              });
          });
      }
    } else if (provider === 'codex') {
      new Setting(panelEl)
        .setName('Codex effort level')
        .setDesc('How much reasoning effort Codex applies. Ultra enables proactive native agents on supported models; Default uses the model default.')
        .addDropdown((drop) =>
          drop
            .addOption('default', 'Default')
            .addOption('low', 'Low (fastest)')
            .addOption('medium', 'Medium')
            .addOption('high', 'High')
            .addOption('xhigh', 'Extra high')
            .addOption('max', 'Max')
            .addOption('ultra', 'Ultra (proactive agents)')
            .setValue(this.plugin.settings.codexEffort ?? 'default')
            .onChange(async (value) => {
              this.plugin.settings.codexEffort = value as PluginSettings['codexEffort'];
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );

      new Setting(panelEl)
        .setName('Codex computer use')
        .setDesc('Allow Codex computer-use capabilities from your local Codex configuration. Off by default; shared Codex browser tools may also be disabled. Changes apply when a Codex session next starts or restarts; existing sessions keep their current access. Use “Reload plugin (safe)” after active work finishes to apply to all sessions.')
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.codexComputerUseEnabled === true)
            .onChange(async (value) => {
              this.plugin.settings.codexComputerUseEnabled = value;
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );

      new Setting(panelEl)
        .setName('Codex network access default')
        .setDesc('Default network access for local Codex threads using “Use default”. Off by default. Explicit On or Off thread choices are preserved; Plan mode still denies network access and remote threads are unchanged. Changes apply when a local Codex session next starts or restarts; existing sessions keep their current access. Choose “Use default” in a thread to apply the current default immediately.')
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.codexNetworkAccessDefault === true)
            .onChange(async (value) => {
              this.plugin.settings.codexNetworkAccessDefault = value;
              this.plugin.manager.updateSettings(this.plugin.settings);
              await this.plugin.saveSettings();
            }),
        );
    }
  }

  // ── Tools ───────────────────────────────────────────────────────────────

  private renderToolsTab(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName('Permission mode')
      .setDesc('How Claude handles tool-use permission prompts.')
      .addDropdown((drop) =>
        drop
          .addOption('default', 'Prompt for permissions')
          .addOption('acceptEdits', 'Accept edits automatically')
          .addOption('bypassPermissions', 'Bypass all permissions (trusted directories only)')
          .addOption('plan', 'Plan only: Claude reads and proposes, never executes')
          .addOption('dontAsk', 'Silent deny: unrecognized tools denied without prompting (CI)')
          .addOption('auto', 'Auto-approve: classifier approves common ops, escalates uncertain ones')
          .setValue(this.plugin.settings.permissionMode)
          .onChange(async (value) => {
            this.plugin.settings.permissionMode = value as PluginSettings['permissionMode'];
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          }),
      );

    {
      const wvAvailable = isWebViewerEnabled(this.plugin.app);
      new Setting(containerEl)
        .setName('Web Viewer tool')
        .setDesc(
          wvAvailable
            ? 'Let Claude open URLs directly in the host Web Viewer panel (host_open_url).'
            : 'Requires the Web Viewer core plugin — enable it under Settings → Core plugins, then reopen this tab.',
        )
        .addToggle((toggle) => {
          toggle
            .setValue(wvAvailable && (this.plugin.settings.enableWebViewerTool ?? true))
            .setDisabled(!wvAvailable)
            .onChange(async (value) => {
              this.plugin.settings.enableWebViewerTool = value;
              await this.plugin.saveSettings();
            });
        });
    }

    // Agent browser. Gated on the host reporting process diagnostics: without
    // the file-descriptor probe there is no way to avoid launching a guest that
    // dies on arrival, so the feature refuses to run rather than run blind.
    {
      const agentBrowserAvailable =
        typeof (window as { geode?: { getFdPressure?: unknown } }).geode?.getFdPressure === 'function';
      new Setting(containerEl)
        .setName('Agent browser')
        .setDesc(
          agentBrowserAvailable
            ? 'Let Claude drive an in-app browser built on the host\'s embedded web view, instead of launching an external browser. Sessions are capped and reclaimed automatically.'
            : 'Requires a host that reports process diagnostics (Geode desktop). Claude will continue to use the external agent-browser CLI here.',
        )
        .addToggle((toggle) => {
          toggle
            .setValue(agentBrowserAvailable && (this.plugin.settings.enableAgentBrowser ?? false))
            .setDisabled(!agentBrowserAvailable)
            .onChange(async (value) => {
              this.plugin.settings.enableAgentBrowser = value;
              await this.plugin.saveSettings();
              new Notice('Reload Obsidian to apply the agent browser change.');
            });
        });

      new Setting(containerEl)
        .setName('Maximum browser sessions')
        .setDesc(
          'Concurrent in-app browser sessions across all threads. Each one is a separate sandboxed process, so this is a real resource ceiling rather than a preference.',
        )
        .addSlider((slider) => {
          slider
            .setLimits(1, 4, 1)
            .setValue(this.plugin.settings.agentBrowserMaxGuests ?? 2)
            .setDisabled(!agentBrowserAvailable);
          // Geode's Setting host has no setDynamicTooltip. Calling it
          // unconditionally threw mid-render and silently dropped every
          // setting below this one (private network, JS eval, and the rest
          // of the Tools tab). Cosmetic, so call it only when present.
          (slider as { setDynamicTooltip?: () => unknown }).setDynamicTooltip?.();
          slider.onChange(async (value) => {
            this.plugin.settings.agentBrowserMaxGuests = value;
            await this.plugin.saveSettings();
          });
        });

      new Setting(containerEl)
        .setName('Allow private network access')
        .setDesc(
          'Let the agent browser reach private addresses such as 192.168.x.x and .local hosts. Cloud metadata endpoints stay blocked either way.',
        )
        .addToggle((toggle) => {
          toggle
            .setValue(this.plugin.settings.agentBrowserAllowPrivateNetwork ?? false)
            .setDisabled(!agentBrowserAvailable)
            .onChange(async (value) => {
              this.plugin.settings.agentBrowserAllowPrivateNetwork = value;
              await this.plugin.saveSettings();
            });
        });

      new Setting(containerEl)
        .setName('Allow agents to evaluate JavaScript in the browser')
        .setDesc(
          'Let Claude run JavaScript expressions in the page it is browsing (browser_eval). Powerful: the code can read or change anything on the page, so it is permissioned like clicking and typing, including Always Allow. Off by default; applies immediately.',
        )
        .addToggle((toggle) => {
          toggle
            .setValue(this.plugin.settings.enableAgentBrowserEval ?? false)
            .setDisabled(!agentBrowserAvailable)
            .onChange(async (value) => {
              this.plugin.settings.enableAgentBrowserEval = value;
              await this.plugin.saveSettings();
            });
        });
    }

    new Setting(containerEl)
      .setName('Inline visualizations')
      .setDesc(
        'Render Codex\'s canonical wrapped visualize content references as live sandboxed charts inside messages, with a pop-out to full size. Desktop only.',
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableInlineVisualizations !== false)
          .onChange(async (value) => {
            this.plugin.settings.enableInlineVisualizations = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Hidden built-in tools')
      .setDesc('Comma-separated Claude Code built-in tools to hide from sessions. Cron* tools are hidden by default — the plugin has its own scheduler.')
      .addText((text) =>
        text
          .setPlaceholder('CronCreate, CronDelete, CronList, CronUpdate')
          .setValue(this.plugin.settings.disallowedTools.join(', '))
          .onChange(async (value) => {
            this.plugin.settings.disallowedTools = value
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            this.plugin.manager.updateSettings(this.plugin.settings);
            await this.plugin.saveSettings();
          }),
      );

    // — Always-allowed tools —
    new Setting(containerEl).setName('Always-allowed tools').setHeading();

    const allowedList = containerEl.createDiv({ cls: 'ct-allowed-tools-list' });
    const renderAllowedTools = () => {
      allowedList.empty();
      const tools = this.plugin.settings.alwaysAllowedTools;
      if (tools.length === 0) {
        allowedList.createEl('p', { text: 'No tools always allowed yet.', cls: 'ct-settings-empty' });
      } else {
        for (const tool of tools) {
          new Setting(allowedList)
            .setName(formatToolName(tool))
            .addButton((btn) =>
              btn.setButtonText('Remove').setWarning().onClick(async () => {
                this.plugin.settings.alwaysAllowedTools =
                  this.plugin.settings.alwaysAllowedTools.filter((t) => t !== tool);
                await this.plugin.saveSettings();
                renderAllowedTools();
              }),
            );
        }
      }
    };

    let newToolInput: HTMLInputElement | null = null;
    new Setting(containerEl)
      .setName('Add always-allowed tool')
      .setDesc('Granted automatically without prompting. Tools land here when you choose "Always allow" in a permission prompt; you can also add one by name.')
      .addText((text) => {
        text.setPlaceholder('e.g. Bash, Read, mcp__claude_threads__…');
        newToolInput = text.inputEl;
      })
      .addButton((btn) =>
        btn.setButtonText('Add').setCta().onClick(async () => {
          const tool = newToolInput?.value.trim() ?? '';
          if (!tool) return;
          if (!this.plugin.settings.alwaysAllowedTools.includes(tool)) {
            this.plugin.settings.alwaysAllowedTools.push(tool);
            await this.plugin.saveSettings();
            renderAllowedTools();
          }
          if (newToolInput) newToolInput.value = '';
        }),
      );
    containerEl.appendChild(allowedList);
    renderAllowedTools();

    // — Always-allowed tools on remote daemons (per daemon) —
    new Setting(containerEl)
      .setName('Always-allowed tools on remote daemons')
      .setDesc('Tools you chose "Always allow" for on a thread running on a remote daemon. Each approval applies only to that daemon; it never applies to local threads or other daemons. Remove an entry to be asked again.')
      .setHeading();
    const remoteAllowedList = containerEl.createDiv({ cls: 'ct-allowed-tools-list' });
    const renderRemoteAllowedTools = () => {
      remoteAllowedList.empty();
      const byDaemon = this.plugin.settings.remoteAlwaysAllowedTools ?? {};
      const daemonIds = Object.keys(byDaemon).filter((id) => byDaemon[id].length > 0);
      if (daemonIds.length === 0) {
        remoteAllowedList.createEl('p', { text: 'No tools always allowed on remote daemons yet.', cls: 'ct-settings-empty' });
        return;
      }
      for (const daemonId of daemonIds) {
        const daemon = (this.plugin.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
        const label = daemon ? daemon.name : `${daemonId} (daemon no longer configured)`;
        for (const tool of [...byDaemon[daemonId]]) {
          new Setting(remoteAllowedList)
            .setName(formatToolName(tool))
            .setDesc(label)
            .addButton((btn) =>
              btn.setButtonText('Remove').setWarning().onClick(async () => {
                if (removeRemoteAlwaysAllow(this.plugin.settings, daemonId, tool)) await this.plugin.saveSettings();
                renderRemoteAllowedTools();
              }),
            );
        }
      }
    };
    containerEl.appendChild(remoteAllowedList);
    renderRemoteAllowedTools();

    // — Always-allowed host commands (host_exec prefixes) —
    new Setting(containerEl)
      .setName('Always-allowed host commands')
      .setDesc('Command prefixes you chose "Always allow" for on a host_exec card. Each approval applies only to that daemon (simple commands only; never for scheduled or headless threads). Remove an entry to be asked again.')
      .setHeading();
    const prefixList = containerEl.createDiv({ cls: 'ct-allowed-tools-list' });
    const renderPrefixes = () => {
      prefixList.empty();
      // Managed policy: with host_exec "Always allow" turned off the saved prefixes are kept but ignored.
      const execPolicy = hostExecState(this.plugin.managedPolicy?.peek());
      if (!execPolicy.allowAlways) {
        prefixList.createEl('p', {
          cls: 'ct-managed-note is-visible',
          text: execPolicy.enabled
            ? 'Managed by your administrator: "Always allow" for host commands is off. Saved prefixes are kept but ignored; every call asks.'
            : 'Managed by your administrator: host_exec is disabled. Saved prefixes are kept but unused.',
        });
      }
      const localPrefixes = this.plugin.settings.hostExecAlwaysAllowedPrefixes ?? [];
      const byDaemon = this.plugin.settings.remoteHostExecAlwaysAllowedPrefixes ?? {};
      const remoteDaemonIds = Object.keys(byDaemon).filter((id) => (byDaemon[id]?.length ?? 0) > 0);
      if (localPrefixes.length === 0 && remoteDaemonIds.length === 0) {
        prefixList.createEl('p', { text: 'No host command prefixes always allowed yet.', cls: 'ct-settings-empty' });
        return;
      }
      const localDaemon = (this.plugin.settings.remoteDaemons ?? []).find((d) => d.managed === 'local-container');
      const localLabel = localDaemon?.name ?? 'This Mac (container)';
      for (const prefix of [...localPrefixes]) {
        const setting = new Setting(prefixList).setName(prefix);
        if (remoteDaemonIds.length > 0 || localDaemon) setting.setDesc(localLabel);
        setting.addButton((btn) =>
          btn.setButtonText('Remove').setWarning().onClick(async () => {
            if (removeHostExecPrefixForDaemon(this.plugin.settings, null, prefix)) {
              await this.plugin.saveSettings();
            }
            renderPrefixes();
          }),
        );
      }
      for (const daemonId of remoteDaemonIds) {
        const daemon = (this.plugin.settings.remoteDaemons ?? []).find((d) => d.id === daemonId);
        const label = daemon ? daemon.name : `${daemonId} (daemon no longer configured)`;
        for (const prefix of [...byDaemon[daemonId]]) {
          new Setting(prefixList)
            .setName(prefix)
            .setDesc(label)
            .addButton((btn) =>
              btn.setButtonText('Remove').setWarning().onClick(async () => {
                if (removeHostExecPrefixForDaemon(this.plugin.settings, { daemonId }, prefix)) {
                  await this.plugin.saveSettings();
                }
                renderPrefixes();
              }),
            );
        }
      }
    };
    renderPrefixes();
  }

  // ── Vault ───────────────────────────────────────────────────────────────

  private renderVaultTab(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName('Save threads to vault')
      .setDesc('Auto-save conversations as Markdown notes in the vault after each response.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.saveThreadsToVault).onChange(async (value) => {
          this.plugin.settings.saveThreadsToVault = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Save raw JSONL logs')
      .setDesc('Append each thread\'s raw event stream (tool calls, results, usage) to <vault folder>/logs/<thread id>.jsonl, linked from the note\'s raw_log frontmatter. Lets agents retrieve and analyze the full transcript.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.saveRawLogs).onChange(async (value) => {
          this.plugin.settings.saveRawLogs = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Auto-archive idle threads after (days)')
      .setDesc('Automatically archive a waiting thread once it has been idle this many days: its readable Markdown note and versioned recovery snapshot are saved, then it is removed from the live thread list, keeping data.json from growing without bound. Active threads, the orchestrator, and threads awaiting a plan or question are never touched. Set to 0 to disable.')
      .addText((text) =>
        text
          .setPlaceholder('14')
          .setValue(String(this.plugin.settings.autoArchiveIdleDays ?? 14))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!isNaN(n) && n >= 0) {
              this.plugin.settings.autoArchiveIdleDays = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName('Reap idle local sessions after (minutes)')
      .setDesc('Close idle local harness subprocesses (Claude, Codex, OpenCode, Antigravity) after this many minutes of inactivity to free RAM. The thread session ID is preserved so the next message resumes seamlessly. Active turns, pending prompts, and background tasks are never reaped. Set to 0 to disable.')
      .addText((text) =>
        text
          .setPlaceholder('15')
          .setValue(String(this.plugin.settings.idleReapMinutes ?? 15))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!isNaN(n) && n >= 0) {
              this.plugin.settings.idleReapMinutes = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName('Max live local sessions')
      .setDesc('Maximum number of local harness subprocesses kept warm simultaneously. When exceeded, the oldest idle local session is closed first (preserving its session ID for resume). Busy sessions are never evicted. Set to 0 for unlimited.')
      .addText((text) =>
        text
          .setPlaceholder('4')
          .setValue(String(this.plugin.settings.maxLiveSessions ?? 4))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!isNaN(n) && n >= 0) {
              this.plugin.settings.maxLiveSessions = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName('Vault folder')
      .setDesc('Where thread notes are saved, relative to the vault root.')
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_VAULT_FOLDER)
          .setValue(this.plugin.settings.vaultFolder)
          .onChange(async (value) => {
            this.plugin.settings.vaultFolder = value || DEFAULT_VAULT_FOLDER;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Visible artifact folder')
      .setDesc(
        'Vault folder where plugins that opt in store user-visible artifact files, as <folder>/<plugin>/<artifact>. ' +
        'A single folder name (no slashes); invalid or empty falls back to "Artifacts". Changing it affects new artifacts only: ' +
        'existing ones stay where they are and are only cleaned up automatically if they sit under the current folder or "Artifacts".',
      )
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_VISIBLE_ARTIFACT_ROOT)
          .setValue(this.plugin.settings.visibleArtifactRoot)
          .onChange(async (value) => {
            this.plugin.settings.visibleArtifactRoot = sanitizeVisibleRootName(value);
            await this.plugin.saveSettings();
          }),
      );

  }

  /** Primary action for the current manager tab when the page header is folded into the host sidebar. */
  private managerAction: { label: string; onAction: () => void } | null = null;

  private renderManagerHeader(container: HTMLElement, title: string, description: string, actionLabel: string, onAction: () => void): void {
    // Hosted in a sidebar that already names the section: skip the big header
    // and surface the action as a compact button beside the list search.
    if (this.fixedSection) {
      this.managerAction = { label: actionLabel, onAction };
      container.addClass('is-compact');
      return;
    }
    this.managerAction = null;
    const header = container.createDiv({ cls: 'ct-settings-page-header' });
    const copy = header.createDiv();
    copy.createEl('h1', { text: title });
    copy.createEl('p', { text: description });
    const action = header.createEl('button', { text: actionLabel, cls: 'mod-cta', attr: { type: 'button' } });
    action.addEventListener('click', onAction);
  }

  /** Search box for a manager list, with the tab's primary action as a "+" button when the header is folded away. */
  private createManagerListToolbar(list: HTMLElement, label: string, placeholder: string): HTMLInputElement {
    const toolbar = list.createDiv({ cls: 'ct-manager-list-toolbar' });
    const search = toolbar.createEl('input', { type: 'search', placeholder, attr: { 'aria-label': label } });
    const action = this.managerAction;
    if (action) {
      const add = toolbar.createEl('button', { text: '+', cls: 'mod-cta ct-manager-add', attr: { type: 'button', 'aria-label': action.label, title: action.label } });
      add.addEventListener('click', action.onAction);
    }
    return search;
  }

  private createManagerField(
    container: HTMLElement,
    label: string,
    value: string,
    options: { textarea?: boolean; placeholder?: string; disabled?: boolean; description?: string; type?: string } = {},
  ): HTMLInputElement | HTMLTextAreaElement {
    const field = container.createEl('label', { cls: 'ct-manager-field' });
    field.createSpan({ text: label, cls: 'ct-manager-field-label' });
    const input = options.textarea
      ? field.createEl('textarea', { attr: { rows: '4', 'aria-label': label } })
      : field.createEl('input', { type: options.type ?? 'text', attr: { 'aria-label': label } });
    input.value = value;
    if (options.placeholder) input.setAttribute('placeholder', options.placeholder);
    if (options.disabled && input instanceof HTMLInputElement) input.disabled = true;
    if (options.description) field.createEl('small', { text: options.description, attr: { title: options.description } });
    return input;
  }

  /** Adds a "Browse…" button beside a path input that opens the native folder picker (desktop only). */
  private addDirectoryBrowse(input: HTMLInputElement, defaultPath?: string): void {
    if (Platform.isMobile) return;
    const row = document.createElement('div');
    row.className = 'ct-manager-path-row';
    row.style.display = 'flex';
    row.style.gap = '8px';
    input.parentElement?.insertBefore(row, input);
    row.appendChild(input);
    input.style.flex = '1';
    const browse = document.createElement('button');
    browse.type = 'button';
    browse.textContent = 'Browse…';
    browse.setAttribute('aria-label', 'Browse for working directory');
    row.appendChild(browse);
    browse.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electron = require('electron') as any;
        const dialog = electron.remote?.dialog ?? (require('@electron/remote') as any).dialog;
        const result = await dialog.showOpenDialog({
          title: 'Choose working directory',
          defaultPath: input.value.trim() || defaultPath,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || !result.filePaths?.[0]) return;
        input.value = result.filePaths[0];
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (err) {
        new Notice('Folder picker is unavailable in this environment. Type the path instead.');
        console.error('[ClaudeThreads] directory picker failed', err);
      }
    });
  }

  private renderProjectsTab(containerEl: HTMLElement): void {
    this.renderManagerHeader(containerEl, 'Projects', 'Group threads and keep each agent focused on the right context.', 'New project', () => {
      this.selectedProjectId = '';
      this.display();
      this.containerEl.querySelector<HTMLInputElement>('[aria-label="Project name"]')?.focus();
    });

    const projects = this.plugin.manager.getProjects();
    if (this.selectedProjectId === null || (this.selectedProjectId && !projects.some(project => project.id === this.selectedProjectId))) {
      this.selectedProjectId = projects[0]?.id ?? '';
    }
    const manager = containerEl.createDiv({ cls: 'ct-settings-manager' });
    const list = manager.createEl('section', { cls: 'ct-manager-list', attr: { 'aria-label': 'Projects' } });
    const search = this.createManagerListToolbar(list, 'Search projects', 'Search projects');
    const rows = list.createDiv({ cls: 'ct-manager-list-rows' });
    const renderRows = () => {
      rows.empty();
      const query = search.value.trim().toLowerCase();
      const matches = projects.filter(project => `${project.name} ${project.vaultFolder} ${this.plugin.manager.getProjectCwd(project)}`.toLowerCase().includes(query));
      if (matches.length === 0) rows.createEl('p', { cls: 'ct-settings-empty', text: projects.length === 0 ? 'No projects yet.' : 'No matching projects.' });
      for (const project of matches) {
        const threadCount = this.plugin.manager.getThreadsByProject(project.id).length;
        const row = rows.createEl('button', { cls: `ct-manager-list-item${project.id === this.selectedProjectId ? ' is-selected' : ''}`, attr: { type: 'button' } });
        row.createEl('strong', { text: project.name });
        row.createEl('small', { text: this.plugin.manager.getProjectCwd(project) });
        row.createEl('span', { text: `${project.orchestratorThreadId ? 'Orchestrator active' : 'No orchestrator'} · ${threadCount} thread${threadCount === 1 ? '' : 's'}` });
        row.addEventListener('click', () => { this.selectedProjectId = project.id; this.display(); });
      }
    };
    search.addEventListener('input', renderRows);
    renderRows();
    list.createEl('footer', { text: `${projects.length} project${projects.length === 1 ? '' : 's'}` });

    const detail = manager.createEl('section', { cls: 'ct-manager-detail' });
    const project = projects.find(candidate => candidate.id === this.selectedProjectId);
    const isNew = this.selectedProjectId === '';
    if (!project && !isNew) {
      detail.createEl('div', { cls: 'ct-manager-empty', text: 'Create a project to group related threads and working context.' });
      return;
    }
    const heading = detail.createDiv({ cls: 'ct-manager-detail-header' });
    heading.createEl('h2', { text: isNew ? 'New project' : project!.name });
    if (project) {
      const managed = this.plugin.isOrchestratorManagedByPlugin();
      const thread = project.orchestratorThreadId ? this.plugin.manager.getThread(project.orchestratorThreadId) : undefined;
      if (managed) {
        // Read-only row: lifecycle (create / enable / disable) belongs to the Threads Orchestrator plugin; the thread stays openable.
        heading.createEl('small', { cls: 'ct-orchestrator-managed', text: project.orchestratorEnabled === false ? 'Orchestrator disabled (managed by Threads Orchestrator)' : 'Orchestrator managed by Threads Orchestrator' });
        if (thread) {
          const open = heading.createEl('button', { text: 'Open orchestrator', attr: { type: 'button' } });
          open.addEventListener('click', () => { void this.plugin.openThreadInChatView(thread.id); });
        }
      } else {
        const orchestrator = heading.createEl('button', { text: project.orchestratorThreadId ? 'Open orchestrator' : 'Create orchestrator', attr: { type: 'button' } });
        orchestrator.addEventListener('click', async () => { await this.plugin.ensureProjectOrchestratorThread(project.id, true); this.display(); });
      }
    }
    const form = detail.createDiv({ cls: 'ct-manager-form' });
    const name = this.createManagerField(form, 'Project name', project?.name ?? '', { placeholder: 'Project name' }) as HTMLInputElement;
    const folder = this.createManagerField(form, 'Vault folder', project?.vaultFolder ?? '', {
      placeholder: 'Products/My Project', description: 'Changing this updates future context. Existing files are not moved.',
    }) as HTMLInputElement;
    const overview = this.createManagerField(form, 'Overview note', project?.overviewPath ?? '', {
      placeholder: 'Defaults to <vault folder>/_overview.md', description: 'Vault-relative note injected into the system prompt of every thread in this project, if it exists.',
    }) as HTMLInputElement;
    const cwd = this.createManagerField(form, 'Filesystem working directory', project?.cwdOverride ?? '', {
      placeholder: 'Optional absolute path', description: project ? `Effective cwd: ${this.plugin.manager.getProjectCwd(project)}` : 'Leave blank to derive it from the vault folder.',
    }) as HTMLInputElement;
    this.addDirectoryBrowse(cwd, project?.cwdOverride || undefined);
    const description = this.createManagerField(form, 'Project context', project?.description ?? '', {
      textarea: true, placeholder: 'Goals, conventions, and key files…', description: 'Injected into the agent system prompt for every thread in this project.',
    }) as HTMLTextAreaElement;
    const error = detail.createEl('p', { cls: 'ct-manager-error', attr: { role: 'alert' } });
    error.style.display = 'none';
    if (project) {
      const danger = detail.createDiv({ cls: 'ct-manager-danger' });
      const warning = danger.createDiv();
      warning.createEl('strong', { text: 'Delete project' });
      warning.createEl('small', { text: 'Threads are kept and detached. Schedules retain their current cwd.' });
      const remove = danger.createEl('button', { text: 'Delete…', cls: 'mod-warning', attr: { type: 'button' } });
      remove.addEventListener('click', async () => {
        const threadCount = this.plugin.manager.getThreadsByProject(project.id).length;
        const scheduleCount = (this.plugin.settings.scheduledItems ?? []).filter(item => item.projectId === project.id).length;
        if (!window.confirm(`Delete ${project.name}? ${threadCount} thread(s) will be detached and ${scheduleCount} schedule(s) will keep their current effective cwd.`)) return;
        await this.plugin.deleteProject(project.id);
        this.selectedProjectId = null;
        this.display();
      });
    }
    const actions = detail.createEl('footer', { cls: 'ct-manager-actions' });
    const state = actions.createEl('span', { text: isNew ? 'New project draft' : 'No unsaved changes' });
    for (const input of [name, folder, overview, cwd, description]) input.addEventListener('input', () => { state.textContent = 'Unsaved changes'; });
    const cancel = actions.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
    cancel.addEventListener('click', () => { if (isNew) this.selectedProjectId = projects[0]?.id ?? null; this.display(); });
    const save = actions.createEl('button', { text: isNew ? 'Create project' : 'Save changes', cls: 'mod-cta', attr: { type: 'button' } });
    save.addEventListener('click', async () => {
      const projectName = name.value.trim();
      const vaultFolder = folder.value.trim();
      if (!projectName || !vaultFolder) { error.textContent = 'Project name and vault folder are required.'; error.style.display = ''; return; }
      if (!isValidOverviewPath(overview.value)) { error.textContent = 'Overview note must be a vault-relative path without "..".'; error.style.display = ''; return; }
      if (project) this.plugin.manager.updateProject(project.id, { name: projectName, vaultFolder, cwdOverride: cwd.value.trim() || undefined, overviewPath: overview.value.trim() || undefined, description: description.value });
      else this.selectedProjectId = this.plugin.manager.createProject(projectName, vaultFolder, description.value, cwd.value.trim() || undefined, overview.value.trim() || undefined).id;
      await this.plugin.saveSettings();
      void this.plugin.offerDaemonUpdateIfMountsChanged();
      this.display();
    });
  }

  private renderSecretsTab(containerEl: HTMLElement): void {
    this.renderManagerHeader(containerEl, 'Secrets', 'Securely provide API keys and tokens to agent sessions.', 'Add secret', () => {
      this.selectedSecretName = '';
      this.display();
      this.containerEl.querySelector<HTMLInputElement>('[aria-label="Variable name"]')?.focus();
    });
    const notice = containerEl.createDiv({ cls: 'ct-settings-notice ct-secret-storage-notice' });
    applySecretStorageCopy(this.app, notice, storage => `${storage} Values never appear in data.json. Only names and project access are saved with plugin settings.`);

    const keys = this.plugin.settings.secretEnvKeys ?? [];
    if (this.selectedSecretName === null || (this.selectedSecretName && !keys.includes(this.selectedSecretName))) this.selectedSecretName = keys[0] ?? '';
    const manager = containerEl.createDiv({ cls: 'ct-settings-manager' });
    const list = manager.createEl('section', { cls: 'ct-manager-list', attr: { 'aria-label': 'Secrets' } });
    const search = this.createManagerListToolbar(list, 'Search secrets', 'Search secrets');
    const rows = list.createDiv({ cls: 'ct-manager-list-rows' });
    const mask = (value: string | null) => !value ? 'No value stored' : value.length <= 8 ? '••••••••' : `${value.slice(0, 4)}••••${value.slice(-4)}`;
    const renderRows = () => {
      rows.empty();
      const query = search.value.trim().toLowerCase();
      const matches = keys.filter(key => key.toLowerCase().includes(query));
      if (matches.length === 0) rows.createEl('p', { cls: 'ct-settings-empty', text: keys.length === 0 ? 'No secrets configured yet.' : 'No matching secrets.' });
      for (const key of matches) {
        const value = this.plugin.app.secretStorage.getSecret(secretStorageKey(key));
        const scoped = this.plugin.settings.secretEnvScopes?.[key] ?? [];
        const row = rows.createEl('button', { cls: `ct-manager-list-item${key === this.selectedSecretName ? ' is-selected' : ''}`, attr: { type: 'button' } });
        row.createEl('strong', { text: key });
        row.createEl('small', { text: mask(value) });
        row.createEl('span', { text: `${value ? 'Set' : 'Missing'} · ${scoped.length ? `${scoped.length} project${scoped.length === 1 ? '' : 's'}` : 'Global'}` });
        row.addEventListener('click', () => { this.selectedSecretName = key; this.display(); });
      }
    };
    search.addEventListener('input', renderRows);
    renderRows();

    const detail = manager.createEl('section', { cls: 'ct-manager-detail' });
    const isNew = this.selectedSecretName === '';
    const secretName = isNew ? '' : this.selectedSecretName!;
    if (!isNew && !keys.includes(secretName)) { detail.createEl('div', { cls: 'ct-manager-empty', text: 'Add a secret to securely provide credentials to agent sessions.' }); return; }
    detail.createEl('h2', { text: isNew ? 'New secret' : secretName });
    const currentValue = isNew ? null : this.plugin.app.secretStorage.getSecret(secretStorageKey(secretName));
    const form = detail.createDiv({ cls: 'ct-manager-form' });
    const name = this.createManagerField(form, 'Variable name', secretName, {
      placeholder: 'MY_API_KEY', disabled: !isNew, description: isNew ? 'Use an environment-variable identifier.' : 'Names cannot change because integrations may reference this identifier.',
    }) as HTMLInputElement;
    const replacement = this.createManagerField(form, isNew ? 'Value' : 'Replace value', '', {
      type: 'password', placeholder: isNew ? 'Paste the secret value' : 'Leave blank to keep the current value', description: !isNew ? `Current value: ${mask(currentValue)}` : undefined,
    }) as HTMLInputElement;
    const scope = form.createEl('fieldset', { cls: 'ct-secret-scope-choice' });
    scope.createEl('legend', { text: 'Project access' });
    const existingScope = this.plugin.settings.secretEnvScopes?.[secretName] ?? [];
    const globalLabel = scope.createEl('label');
    const globalRadio = globalLabel.createEl('input', { type: 'radio', attr: { name: 'secret-scope', 'aria-label': 'Global' } });
    globalRadio.checked = existingScope.length === 0;
    globalLabel.createSpan({ text: 'Global — every project and project-less thread.' });
    const selectedLabel = scope.createEl('label');
    const selectedRadio = selectedLabel.createEl('input', { type: 'radio', attr: { name: 'secret-scope', 'aria-label': 'Selected projects' } });
    selectedRadio.checked = existingScope.length > 0;
    selectedLabel.createSpan({ text: 'Selected projects' });
    const checklist = form.createDiv({ cls: 'ct-secret-projects' });
    const projectSearch = checklist.createEl('input', { type: 'search', placeholder: 'Filter projects', attr: { 'aria-label': 'Filter projects' } });
    const checks = checklist.createDiv();
    const chosen = new Set(existingScope);
    const renderChecks = () => {
      checks.empty();
      const query = projectSearch.value.trim().toLowerCase();
      for (const project of this.plugin.manager.getProjects().filter(project => project.name.toLowerCase().includes(query))) {
        const label = checks.createEl('label');
        const checkbox = label.createEl('input', { type: 'checkbox', attr: { 'aria-label': project.name } });
        checkbox.checked = chosen.has(project.id);
        checkbox.addEventListener('change', () => checkbox.checked ? chosen.add(project.id) : chosen.delete(project.id));
        label.createSpan({ text: project.name });
      }
    };
    projectSearch.addEventListener('input', renderChecks);
    renderChecks();
    const updateScopeVisibility = () => checklist.toggleClass('is-hidden', !selectedRadio.checked);
    globalRadio.addEventListener('change', updateScopeVisibility);
    selectedRadio.addEventListener('change', updateScopeVisibility);
    updateScopeVisibility();
    const error = detail.createEl('p', { cls: 'ct-manager-error', attr: { role: 'alert' } });
    error.style.display = 'none';
    if (!isNew) {
      const danger = detail.createDiv({ cls: 'ct-manager-danger' });
      const warning = danger.createDiv(); warning.createEl('strong', { text: 'Remove secret' }); warning.createEl('small', { text: 'Clears the stored value and project access.' });
      const remove = danger.createEl('button', { text: 'Remove…', cls: 'mod-warning', attr: { type: 'button' } });
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Remove ${secretName}? Its stored value and project access will be cleared.`)) return;
        this.plugin.app.secretStorage.setSecret(secretStorageKey(secretName), '');
        this.plugin.settings.secretEnvKeys = keys.filter(key => key !== secretName);
        if (this.plugin.settings.secretEnvScopes) delete this.plugin.settings.secretEnvScopes[secretName];
        await this.plugin.saveSettings(); this.plugin.onMcpSyncInputsChanged?.(); this.selectedSecretName = null; this.display();
      });
    }
    const actions = detail.createEl('footer', { cls: 'ct-manager-actions' });
    const state = actions.createEl('span', { text: isNew ? 'New secret draft' : 'No unsaved changes' });
    for (const input of [name, replacement, globalRadio, selectedRadio]) input.addEventListener('input', () => { state.textContent = 'Unsaved changes'; });
    const cancel = actions.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
    cancel.addEventListener('click', () => { if (isNew) this.selectedSecretName = keys[0] ?? null; this.display(); });
    const save = actions.createEl('button', { text: isNew ? 'Add secret' : 'Save changes', cls: 'mod-cta', attr: { type: 'button' } });
    save.addEventListener('click', async () => {
      const resolvedName = name.value.trim().toUpperCase();
      if (!/^[A-Z_][A-Z0-9_]*$/.test(resolvedName)) { error.textContent = 'Use a valid environment-variable name (letters, numbers, and underscores).'; error.style.display = ''; return; }
      if (isNew && keys.includes(resolvedName)) { error.textContent = 'A secret with this name already exists.'; error.style.display = ''; return; }
      if (isNew && !replacement.value.trim()) { error.textContent = 'A value is required for a new secret.'; error.style.display = ''; return; }
      if (selectedRadio.checked && chosen.size === 0) { error.textContent = 'Select at least one project, or choose Global.'; error.style.display = ''; return; }
      if (replacement.value.trim()) this.plugin.app.secretStorage.setSecret(secretStorageKey(resolvedName), replacement.value.trim());
      if (isNew) this.plugin.settings.secretEnvKeys = [...keys, resolvedName];
      const scopes = this.plugin.settings.secretEnvScopes ?? (this.plugin.settings.secretEnvScopes = {});
      if (selectedRadio.checked) scopes[resolvedName] = [...chosen]; else delete scopes[resolvedName];
      await this.plugin.saveSettings(); this.plugin.onMcpSyncInputsChanged?.(); this.selectedSecretName = resolvedName; this.display();
    });
  }

  // ── Features ────────────────────────────────────────────────────────────

  private renderFeaturesTab(containerEl: HTMLElement): void {
    // — Summarization —
    new Setting(containerEl)
      .setName('Summarization')
      .setDesc('Short summary + suggested title per thread, generated with the Claude CLI. Keeps the Agents List readable at a glance.')
      .setHeading();

    new Setting(containerEl)
      .setName('Enable summarization')
      .setDesc('Master switch. Auto-names threads once each turn completes, shows a Summarize button in each thread, and enables the "Summarize active thread" command. Turn off to stop all summarizer calls.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.summarizationEnabled).onChange(async (value) => {
          this.plugin.settings.summarizationEnabled = value;
          await this.plugin.saveSettings();
          this.display();
        }),
      );

    if (this.plugin.settings.summarizationEnabled) {
      new Setting(containerEl)
        .setName('Auto-summarize after response')
        .setDesc('Keep refreshing the summary after every completed turn even once you have renamed a thread yourself. When off, threads are still summarized each turn, but only until you rename one — after that the thread is left alone.')
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.autoSummarize).onChange(async (value) => {
            this.plugin.settings.autoSummarize = value;
            await this.plugin.saveSettings();
          }),
        );

      new Setting(containerEl)
        .setName('Summarization model')
        .setDesc('Model alias passed to claude --model. "haiku" is fast and cheap; "sonnet" is higher quality.')
        .addText((text) =>
          text
            .setPlaceholder('haiku')
            .setValue(this.plugin.settings.inprocessModel)
            .onChange(async (value) => {
              this.plugin.settings.inprocessModel = value || 'haiku';
              await this.plugin.saveSettings();
            }),
        );
    }

    // — Speech to text —
    new Setting(containerEl).setName('Speech to text').setHeading();

    {
      const existingKey = this.app.secretStorage.getSecret('openai-api-key');
      const maskedKey = maskOpenAiKey(existingKey);
      const openAiSetting = new Setting(containerEl)
        .setName('OpenAI API key')
        .setDesc('Used for Whisper speech-to-text.');

      // Its own span, because the masked key below is a sibling in the same
      // descEl and must survive the async correction.
      applySecretStorageCopy(
        this.app,
        openAiSetting.descEl.createEl('span'),
        (storage) => ` ${storage}`,
      );

      openAiSetting.descEl.createEl('br');
      openAiSetting.descEl.createEl('span', {
        text: maskedKey,
        cls: 'ct-openai-key-display',
      });

      openAiSetting
        .addButton((btn) => {
          if (!existingKey) btn.setCta();
          btn.setButtonText(existingKey ? 'Change' : 'Set key').onClick(() => {
            new OpenAiKeyModal(this.app, () => this.display()).open();
          });
        })
        .addButton((btn) => {
          btn.setButtonText('Link existing').setTooltip('Use a key already stored by another plugin').onClick(() => {
            openSecretPicker(this.app, (secretName) => {
              if (!secretName) return;
              const actualValue = this.app.secretStorage.getSecret(secretName);
              if (actualValue) {
                this.app.secretStorage.setSecret('openai-api-key', actualValue);
                new Notice('Key linked');
                this.display();
              } else {
                new Notice('That secret has no value stored');
              }
            });
          });
        });
    }

    new Setting(containerEl)
      .setName('Push-to-talk hotkey')
      .setDesc('Hold this key while focused in any input to record. Default: Alt+Space (Option+Space on Mac).')
      .addButton((btn) => {
        const updateLabel = () => {
          btn.setButtonText(this.plugin.settings.pttKey || 'Click to set');
        };
        updateLabel();
        btn.onClick(() => {
          btn.setButtonText('Press a key…');
          btn.buttonEl.classList.add('mod-warning');
          const capture = (e: KeyboardEvent) => {
            e.preventDefault();
            e.stopPropagation();
            const key = serializeKey(e);
            if (!key) return; // bare modifier — wait for a real key
            window.removeEventListener('keydown', capture, true);
            btn.buttonEl.classList.remove('mod-warning');
            this.plugin.settings.pttKey = key;
            void this.plugin.saveSettings();
            updateLabel();
          };
          window.addEventListener('keydown', capture, true);
        });
      })
      .addExtraButton((btn) => {
        btn.setIcon('rotate-ccw').setTooltip('Reset to Alt+Space');
        btn.onClick(() => {
          this.plugin.settings.pttKey = 'Alt+Space';
          void this.plugin.saveSettings();
          this.display();
        });
      });

    // — Kanban board —
    new Setting(containerEl).setName('Agent Board').setHeading();

    new Setting(containerEl)
      .setName('Auto-collapse side panel')
      .setDesc('Collapse a sidebar when the Agent Board opens to give it more horizontal room. The panel is restored when you close the Agent Board tab.')
      .addDropdown((drop) =>
        drop
          .addOption('none', 'None (default)')
          .addOption('left', 'Left sidebar')
          .addOption('right', 'Right sidebar')
          .addOption('both', 'Both sidebars')
          .setValue(this.plugin.settings.kanbanCollapseSide ?? 'none')
          .onChange(async (value) => {
            this.plugin.settings.kanbanCollapseSide = value as PluginSettings['kanbanCollapseSide'];
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Stack scheduled job threads')
          .setDesc('Collapse repeat runs of the same scheduled/cron job into a single expandable stack within each project\'s quiet status sections on the Agents List and Agent Board. A run that\'s running, waiting on input, or errored is never stacked.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.stackScheduledThreads ?? true)
          .onChange(async (value) => {
            this.plugin.settings.stackScheduledThreads = value;
            await this.plugin.saveSettings();
            this.refreshKanbanAndDashboardViews();
          }),
      );

    // — Orchestrator —
    new Setting(containerEl)
      .setName('Portfolio Orchestrator')
      .setDesc('The persistent portfolio-level thread that reviews unassigned work and Project summaries.')
      .setHeading();

    {
      const orchestratorId = this.plugin.settings.orchestratorThreadId;
      const orchestratorThread = orchestratorId ? this.plugin.manager.getThread(orchestratorId) : undefined;

      if (!orchestratorId) {
        new Setting(containerEl)
          .setName('Not yet created')
          .setDesc(this.plugin.isOrchestratorManagedByPlugin()
            ? 'Managed by Threads Orchestrator. It is created when the plugin starts orchestrating, or run "Open Portfolio Orchestrator" from the command palette (Cmd+P). The Portfolio orchestrator cannot be disabled.'
            : 'Run "Open Portfolio Orchestrator" from the command palette (Cmd+P) to create it.');
      } else if (orchestratorThread) {
        new Setting(containerEl)
          .setName(orchestratorThread.title)
          .setDesc('This is your Portfolio Orchestrator thread. It is marked with a bot badge in the Agents List, Agent Board, and thread switcher.')
          .addButton((btn) =>
            btn.setButtonText('Open').setCta().onClick(() => {
              void this.plugin.openThreadInChatView(orchestratorId);
            }),
          );
      } else {
        const warning = containerEl.createDiv({ cls: 'ct-settings-warning' });
        warning.createEl('strong', { text: 'Orchestrator thread missing: ' });
        warning.appendText(
          'The thread previously tracked as your Portfolio Orchestrator was deleted or archived. ' +
          'Run "Open Portfolio Orchestrator" from the command palette (Cmd+P) to create a new one.',
        );
      }
    }

  }

  // ── Scheduled ───────────────────────────────────────────────────────────

  private renderScheduledTab(containerEl: HTMLElement): void {
    const header = new Setting(containerEl)
      .setName('Scheduled work')
      .setDesc('See what runs next, review recent outcomes, and manage recurring jobs, loops, and wakeups.')
      .setHeading();

    header.addButton((btn) =>
      btn
        .setButtonText('Create with Claude')
        .setCta()
        .onClick(() => {
          const prompt =
            'Help me create scheduled work. Ask me what should happen, when it should run, and whether it needs active hours or a deterministic gate. Then use CronCreate once the schedule is clear.';
          void this.plugin.dispatchNewThread(prompt, undefined, 'Create scheduled work').then(async (threadId) => {
            await this.plugin.openThreadInChatView(threadId);
          });
        }),
    );

    const dashboard = containerEl.createDiv({ cls: 'ct-scheduled-dashboard' });
    const renderDashboard = () => {
      // Remember which cards are expanded (read from the DOM, not the async toggle event) before rebuilding.
      dashboard.querySelectorAll<HTMLDetailsElement>('details.ct-scheduled-card[data-scheduled-item-id]').forEach((el) => {
        const id = el.dataset.scheduledItemId as string;
        if (el.open) this.scheduledOpenIds.add(id);
        else this.scheduledOpenIds.delete(id);
      });
      dashboard.empty();
      const groups = classifyScheduledItems(this.plugin.settings.scheduledItems ?? []);

      this.renderScheduledGroup(
        dashboard,
        'Recurring jobs',
        'Schedules that create a new thread when they run.',
        groups.recurring,
        renderDashboard,
      );
      this.renderScheduledGroup(
        dashboard,
        'Thread loops & wakeups',
        'Work that resumes or repeats inside an existing thread.',
        groups.threadSpecific,
        renderDashboard,
      );
      this.renderWatchedDocumentsSection(dashboard, renderDashboard);
    };

    renderDashboard();
  }

  private renderWatchedDocumentsSection(containerEl: HTMLElement, refresh: () => void): void {
    const section = containerEl.createEl('section', { cls: 'ct-scheduled-section' });
    section.createEl('h2', { text: 'Watched documents' });
    section.createEl('p', {
      text: 'Documents a thread is watching for content changes. Any edit alerts the owning thread — only that thread.',
      cls: 'ct-scheduled-section-desc',
    });

    const watches = this.plugin.settings.watchedDocuments ?? [];
    if (watches.length === 0) {
      section.createEl('p', { text: 'None yet.', cls: 'ct-settings-empty' });
      return;
    }

    for (const watch of watches) {
      const thread = this.plugin.manager.getThread(watch.threadId);
      const ownerLabel = thread ? thread.title : 'Thread no longer exists';

      const card = section.createEl('details', { cls: 'ct-scheduled-card' });
      const summary = card.createEl('summary', { cls: 'ct-scheduled-summary' });
      const titleRow = summary.createSpan({ cls: 'ct-scheduled-card-title-row' });
      titleRow.createEl('span', { text: watch.path, cls: 'ct-scheduled-name' });
      titleRow.createEl('span', {
        text: watch.enabled ? 'Watching' : 'Paused',
        cls: `ct-scheduled-status ${watch.enabled ? 'is-enabled' : 'is-paused'}`,
      });
      const summaryMeta = summary.createSpan({ cls: 'ct-scheduled-summary-meta' });
      summaryMeta.createEl('span', { text: `Owner: ${ownerLabel}` });
      summaryMeta.createEl('span', {
        text: watch.lastAlertedAt ? `Last alerted ${new Date(watch.lastAlertedAt).toLocaleString()}` : 'Never alerted',
      });

      const content = card.createDiv({ cls: 'ct-scheduled-content' });
      const metadata = content.createDiv({ cls: 'ct-scheduled-metadata' });
      this.renderScheduledMetadata(metadata, 'Path', watch.path, true);
      this.renderScheduledMetadata(metadata, 'Owning thread', ownerLabel);
      this.renderScheduledMetadata(metadata, 'Created', new Date(watch.createdAt).toLocaleString());
      this.renderScheduledMetadata(
        metadata,
        'Last alerted',
        watch.lastAlertedAt ? new Date(watch.lastAlertedAt).toLocaleString() : 'Never',
      );

      const actions = new Setting(content).setClass('ct-scheduled-actions');
      if (thread) {
        actions.addButton((btn) =>
          btn.setButtonText('Open owning thread').onClick(() => {
            void this.plugin.openThreadInChatView(watch.threadId);
          }),
        );
      }
      actions.addButton((btn) =>
        btn.setButtonText('Unwatch').setWarning().setTooltip('Stop watching this document').onClick(async () => {
          await this.plugin.unwatchDocument(watch.threadId, { id: watch.id });
          refresh();
        }),
      );
    }
  }

  /** Scheduled item ids whose cards are expanded; survives the dashboard's re-render. */
  private scheduledOpenIds = new Set<string>();

  private renderScheduledGroup(
    containerEl: HTMLElement,
    title: string,
    description: string,
    items: ScheduledItem[],
    refresh: () => void,
  ): void {
    const section = containerEl.createEl('section', { cls: 'ct-scheduled-section' });
    section.createEl('h2', { text: title });
    section.createEl('p', { text: description, cls: 'ct-scheduled-section-desc' });

    if (items.length === 0) {
      section.createEl('p', { text: 'None yet.', cls: 'ct-settings-empty' });
      return;
    }

    const projectNames = new Map(this.plugin.manager.getProjects().map((project) => [project.id, project.name]));
    for (const item of items) {
      const occurrence = formatNextOccurrence(item);
      const targetThread = item.targetThreadId ? this.plugin.manager.getThread(item.targetThreadId) : undefined;
      const execution = describeScheduledExecution(
        item,
        this.plugin.settings.agentHarness ?? 'claude',
        (harness) => resolveHarnessDefaultModel(this.plugin.settings, harness),
        targetThread,
        item.runOn === ':local'
          ? 'This computer'
          : item.runOn
            ? ((this.plugin.settings.remoteDaemons ?? []).find((d) => d.id === item.runOn)?.name ?? item.runOn)
            : undefined,
      );
      const projectName = item.projectId ? (projectNames.get(item.projectId) ?? 'Unknown project') : 'No project';
      const card = section.createEl('details', { cls: 'ct-scheduled-card' });
      // Keep a card expanded across refresh() (changing an override re-renders the list).
      card.open = this.scheduledOpenIds.has(item.id);
      card.dataset.scheduledItemId = item.id;
      const summary = card.createEl('summary', { cls: 'ct-scheduled-summary' });
      const titleRow = summary.createSpan({ cls: 'ct-scheduled-card-title-row' });
      titleRow.createEl('span', { text: item.name, cls: 'ct-scheduled-name' });
      titleRow.createEl('span', {
        text: item.enabled ? (occurrence?.overdue ? 'Catching up' : 'Enabled') : 'Paused',
        cls: `ct-scheduled-status ${item.enabled ? (occurrence?.overdue ? 'is-overdue' : 'is-enabled') : 'is-paused'}`,
      });
      const summaryMeta = summary.createSpan({ cls: 'ct-scheduled-summary-meta' });
      summaryMeta.createEl('span', { text: formatScheduleDescription(item.schedule, !!item.gate?.command) });
      summaryMeta.createEl('span', {
        text: occurrence
          ? `${occurrence.label}: ${occurrence.relative}`
          : item.enabled
            ? `${item.gate?.command ? 'Next check' : 'Next run'} unavailable`
            : 'Paused',
        cls: occurrence?.overdue ? 'is-overdue' : '',
        attr: occurrence ? { title: occurrence.exact } : undefined,
      });
      summaryMeta.createEl('span', { text: projectName });
      summaryMeta.createEl('span', {
        text: execution.summary,
        cls: execution.missingTarget ? 'ct-scheduled-execution is-missing' : 'ct-scheduled-execution',
      });

      const content = card.createDiv({ cls: 'ct-scheduled-content' });
      const prompt = content.createDiv({ cls: 'ct-scheduled-prompt' });
      prompt.createEl('span', { text: 'Prompt', cls: 'ct-scheduled-meta-label' });
      prompt.createEl('p', { text: item.prompt });

      const metadata = content.createDiv({ cls: 'ct-scheduled-metadata' });
      this.renderScheduledMetadata(metadata, 'Last run', item.lastRun ? new Date(item.lastRun).toLocaleString() : 'Never');
      if (occurrence) {
        this.renderScheduledMetadata(metadata, occurrence.label, `${occurrence.relative} · ${occurrence.exact}`);
      }
      if (item.schedule.activeHours) {
        this.renderScheduledMetadata(
          metadata,
          'Active hours',
          `${item.schedule.activeHours.start}–${item.schedule.activeHours.end} local time`,
        );
      }
      this.renderScheduledMetadata(metadata, 'Project', projectName);
      let effectiveCwd: string;
      try {
        effectiveCwd = this.plugin.scheduler.getEffectiveCwd(item);
      } catch (err) {
        effectiveCwd = err instanceof Error ? err.message : String(err);
      }
      this.renderScheduledMetadata(metadata, 'Working directory', effectiveCwd);
      if (item.gate?.command) {
        const timeout = item.gate.timeoutSeconds ?? 30;
        const failureMode = item.gate.failOpen === false ? 'fail closed' : 'fail open';
        this.renderScheduledMetadata(metadata, 'Gate', `${item.gate.command} · ${timeout}s timeout · ${failureMode}`, true);
      } else {
        this.renderScheduledMetadata(metadata, 'Gate', 'None');
      }
      this.renderScheduledMetadata(metadata, 'Execution', execution.detail);

      new Setting(content)
        .setName('Harness')
        .setDesc('Agent harness for runs of this job. "Default" follows Settings.')
        .addDropdown((dd) => {
          dd.addOption('', 'Default');
          for (const h of AGENT_HARNESSES) dd.addOption(h, agentHarnessLabel(h));
          dd.setValue(item.agentHarness ?? '').onChange(async (value) => {
            await this.plugin.scheduler.updateItem(item.id, { agentHarness: isAgentHarness(value) ? value : undefined });
            refresh();
          });
        });
      new Setting(content)
        .setName('Run on')
        .setDesc('Where runs of this job execute. "Default" follows your Run-on priority list.')
        .addDropdown((dd) => {
          dd.addOption('', 'Default');
          dd.addOption(':local', 'This computer');
          const daemons = this.plugin.settings.remoteDaemons ?? [];
          for (const d of daemons) dd.addOption(d.id, d.name);
          if (item.runOn && item.runOn !== ':local' && !daemons.some((d) => d.id === item.runOn)) {
            dd.addOption(item.runOn, `${item.runOn} (not configured)`);
          }
          dd.setValue(item.runOn ?? '').onChange(async (value) => {
            await this.plugin.scheduler.updateItem(item.id, { runOn: value || undefined });
            refresh();
          });
        });
      new Setting(content)
        .setName('Model')
        .setDesc('Model override for runs of this job. Leave blank for the harness default.')
        .addText((text) =>
          text.setPlaceholder('Default').setValue(item.model ?? '').onChange(async (value) => {
            await this.plugin.scheduler.updateItem(item.id, { model: value.trim() || undefined });
          }).inputEl.addEventListener('change', refresh), // commit (blur/Enter) refreshes the summary; typing doesn't steal focus
        );

      const actions = new Setting(content).setClass('ct-scheduled-actions');
      actions.addButton((btn) =>
        btn.setButtonText(item.enabled ? 'Pause' : 'Resume').onClick(async () => {
          await this.plugin.scheduler.updateItem(item.id, { enabled: !item.enabled });
          refresh();
        }),
      );

      if (item.lastThreadId && this.plugin.manager.getThread(item.lastThreadId)) {
        actions.addButton((btn) =>
          btn.setButtonText('Open last run').onClick(() => {
            void this.plugin.openThreadInChatView(item.lastThreadId as string);
          }),
        );
      }

      actions.addButton((btn) =>
        btn.setButtonText('Delete').setWarning().setTooltip('Delete scheduled work').onClick(async () => {
          await this.plugin.scheduler.deleteItem(item.id);
          refresh();
        }),
      );

      renderRunHistory(content, item.runHistory ?? []);
    }
  }

  private renderScheduledMetadata(
    containerEl: HTMLElement,
    label: string,
    value: string,
    code = false,
  ): void {
    const row = containerEl.createDiv({ cls: 'ct-scheduled-meta-row' });
    row.createEl('span', { text: label, cls: 'ct-scheduled-meta-label' });
    row.createEl(code ? 'code' : 'span', { text: value, cls: 'ct-scheduled-meta-value' });
  }

  // ── Remote ──────────────────────────────────────────────────────────────

  private renderRemoteTab(containerEl: HTMLElement): void {
    const ra = this.plugin.settings.remoteAccess;

    // Managed policy (mobileRemoteAccess=false): shown off and locked. settings.remoteAccess (room, pairing) is NOT
    // touched, so relaxing the policy resumes the existing pairing.
    const mobileManaged = !mobileRemoteAccessAllowed(this.plugin.managedPolicy?.peek());
    new Setting(containerEl)
      .setName('Enable remote access')
      .setDesc(mobileManaged
        ? 'Managed by your administrator: mobile remote access is turned off. Existing pairings are kept and resume if this is relaxed.'
        : 'Let Obsidian Mobile connect to this desktop via a relay server and control sessions in real time.')
      .addToggle((toggle) =>
        toggle.setValue(mobileManaged ? false : ra.enabled).setDisabled(mobileManaged).onChange(async (value) => {
          ra.enabled = value;
          if (value && !ra.roomId) {
            ra.roomId = generateRoomId();
          }
          await this.plugin.saveSettings();
          if (value) {
            this.plugin.initDesktopRelayClient();
          } else {
            this.plugin.relayClient?.disconnect();
            this.plugin.relayClient = null;
          }
          this.display(); // Refresh to show/hide controls
        }),
      );

    if (ra.enabled && ra.roomId && !mobileManaged) {
      const maskedId = '••••••••-••••••••-••••••••-' + ra.roomId.slice(-8).toUpperCase();

      new Setting(containerEl)
        .setName('Room ID')
        .setDesc(`Your device pairing identifier. ${maskedId}`)
        .addButton((btn) =>
          btn
            .setButtonText('Show pairing QR code')
            .setCta()
            .onClick(() => {
              new PairingModal(this.app, this.plugin).open();
            }),
        )
        .addButton((btn) =>
          btn
            .setButtonText('Rotate room ID')
            .setWarning()
            .onClick(async () => {
              ra.roomId = generateRoomId();
              ra.pairingCode = null;
              ra.pairingExpiresAt = null;
              await this.plugin.saveSettings();
              this.plugin.relayClient?.disconnect();
              this.plugin.relayClient = null;
              if (ra.enabled) {
                this.plugin.initDesktopRelayClient();
              }
              this.display();
            }),
        );

      const isConnected = this.plugin.relayClient?.isConnected() ?? false;
      new Setting(containerEl)
        .setName('Connection status')
        .setDesc(isConnected ? 'Mobile relay connected' : 'Mobile relay not connected');

      new Setting(containerEl)
        .setName('Relay URL')
        .setDesc('WebSocket relay server URL. Change only if self-hosting.')
        .addText((text) =>
          text
            .setPlaceholder('wss://relay.claude-threads.rbcodelabs.com')
            .setValue(ra.relayUrl)
            .onChange(async (value) => {
              ra.relayUrl = value || 'wss://relay.claude-threads.rbcodelabs.com';
              await this.plugin.saveSettings();
            }),
        );
    }

    this.renderRemoteDaemonsSection(containerEl);
  }

  // ── Remote daemons ──────────────────────────────────────────────────────

  private renderRemoteDaemonsSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('Remote daemons').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'Run threads on an agent-threads daemon on another machine (for example a homelab box). They keep running there when this app is closed, and reconnect to the live stream when you return. Reach the daemon over Tailscale; see docs/remote-daemon.md.',
    });
    const remoteBlock = daemonUseDenial(this.plugin.managedPolicy?.peek(), { kind: 'remoteDaemon' });
    if (remoteBlock?.includes('administrator')) {
      containerEl.createEl('p', { cls: 'setting-item-description ct-managed-note is-visible', text: `Managed by your administrator: ${remoteBlock}`, attr: { role: 'status' } });
    }
    this.renderLocalDaemonBlock(containerEl);
    const daemons = this.plugin.settings.remoteDaemons ?? (this.plugin.settings.remoteDaemons = []);
    const visible = visibleDaemons(daemons, Platform.isMobile);
    for (const daemon of visible) {
      const state = this.plugin.daemonRegistry?.stateOf(daemon.id);
      const pill = connectionPill(state, daemon.name);
      const managed = daemon.managed === 'local-container';
      const row = new Setting(containerEl)
        .setName(daemon.name)
        .setDesc(managed
          ? `${daemon.url} · managed by Agent Threads (Local daemon above)`
          : `${daemon.url}${daemon.defaultCwdRoot ? ` · default folder ${daemon.defaultCwdRoot}` : ''}`);
      const reported = this.plugin.daemonMcpStatus.get(daemon.id)?.servers;
      if (reported) renderMcpServerStatus(row.descEl.createDiv({ cls: 'ct-remote-mcp-status' }), reported);
      row.nameEl.createSpan({ cls: `ct-remote-pill ct-remote-pill--${pill.kind} ct-remote-daemon-status`, text: pill.label, attr: { title: pill.title } });
      row.addButton((btn) => btn.setButtonText('Test').onClick(async () => {
        btn.setDisabled(true).setButtonText('Testing…');
        const outcome = await this.testDaemon(daemon, undefined);
        btn.setDisabled(false).setButtonText('Test');
        new Notice(outcome.text, outcome.tone === 'ok' ? 4000 : 9000);
      }));
      // A managed entry's address and token belong to the Local daemon block; editing them here would break it.
      if (!managed) row.addButton((btn) => btn.setButtonText('Edit').onClick(() => this.openDaemonModal(daemon)));
      row.addButton((btn) => btn.setButtonText('Remove').setWarning().onClick(async () => {
        if (managed) {
          const controller = this.plugin.localDaemon;
          if (!controller) return;
          if (!await promptConfirm(this.app, { message: DESCRIBE_REMOVE, confirmLabel: 'Remove', danger: true })) return;
          try {
            await controller.remove({ removeData: true });
            const pruned = pruneRunOnPriority(this.plugin.settings.runOnPriority, daemon.id);
            if (pruned !== this.plugin.settings.runOnPriority) {
              this.plugin.settings.runOnPriority = pruned;
              await this.plugin.saveSettings();
            }
          } catch (err) { new Notice(`Could not remove the local daemon: ${err instanceof Error ? err.message : String(err)}`, 9000); }
          this.display();
          return;
        }
        const inUse = this.plugin.manager.getThreads().filter((t) => t.remote?.daemonId === daemon.id && t.status !== 'archived').length;
        if (inUse > 0 && !window.confirm(`${inUse} thread${inUse === 1 ? '' : 's'} run on "${daemon.name}". They stay in your list but cannot continue until a daemon with this id is configured again. Remove it?`)) return;
        this.plugin.settings.remoteDaemons = daemons.filter((d) => d.id !== daemon.id);
        this.plugin.settings.runOnPriority = pruneRunOnPriority(this.plugin.settings.runOnPriority, daemon.id);
        await this.plugin.remoteSecretPush?.reconcile();
        this.app.secretStorage.setSecret(secretStorageKey(daemon.tokenSecretName), '');
        this.app.secretStorage.setSecret(secretStorageKey(adminTokenSecretNameFor(daemon.id)), '');
        this.app.secretStorage.setSecret(secretStorageKey(remoteOAuthTokenSecretNameFor(daemon.id)), '');
        await this.plugin.saveSettings();
        this.plugin.daemonRegistry?.refresh();
        this.display();
      }));
    }
    if (visible.length > 0) {
      this.renderRunOnPrioritySection(containerEl, visible);
    }
    new Setting(containerEl)
      .setName('Add a remote daemon')
      .setDesc('You need the daemon address (wss://… through `tailscale serve`) and a token from `agent-threads token create` on that machine.')
      .addButton((btn) => {
        btn.setButtonText('Add daemon').setCta().onClick(() => this.openDaemonModal(null));
        // Advisory: when no remote daemon may be registered at all, say so instead of letting Save fail.
        if (remoteBlock && !this.plugin.managedPolicy?.peek()?.remoteDaemon?.hosts) { btn.setDisabled(true); btn.setTooltip(remoteBlock); }
      });
    applySecretStorageCopy(this.app, containerEl.createEl('p', { cls: 'setting-item-description' }), (storage) => `${storage} The token never appears in data.json.`);
  }

  /** Settings -> Remote -> Default Run on priority: ordered fallback list for new conversations. */
  private renderRunOnPrioritySection(containerEl: HTMLElement, visible: RemoteDaemonConfig[]): void {
    const { active, excluded } = normalizeRunOnPriority(
      this.plugin.settings.runOnPriority,
      visible,
      Platform.isMobile,
    );
    const daemonById = new Map(visible.map((d) => [d.id, d]));

    const savePriority = async (next: string[] | undefined): Promise<void> => {
      this.plugin.settings.runOnPriority = next;
      await this.plugin.saveSettings();
      this.plugin.warmRunOnPriorityDaemons();
      this.display();
    };

    const header = new Setting(containerEl)
      .setName('Default Run on priority')
      .setDesc('New conversations pick the highest-priority reachable target automatically until you choose one manually. Targets excluded below are skipped during automatic fallback.');
    if (this.plugin.settings.runOnPriority !== undefined) {
      header.addButton((btn) => btn.setButtonText('Reset to default').onClick(() => {
        void savePriority(undefined);
      }));
    }

    const section = containerEl.createDiv({ cls: 'ct-run-on-priority' });
    const listEl = section.createDiv({ cls: 'ct-run-on-priority-list' });
    active.forEach((targetId, index) => {
      const daemon = targetId === RUN_ON_LOCAL_TARGET ? undefined : daemonById.get(targetId);
      const rowEl = listEl.createDiv({ cls: 'ct-run-on-priority-row' });
      rowEl.createSpan({ cls: 'ct-run-on-priority-rank', text: String(index + 1) });
      const labelEl = rowEl.createDiv({ cls: 'ct-run-on-priority-label' });
      labelEl.createSpan({
        cls: 'ct-run-on-priority-name',
        text: targetId === RUN_ON_LOCAL_TARGET ? 'This computer' : (daemon?.name ?? targetId),
      });
      if (daemon) {
        const pill = connectionPill(this.plugin.daemonRegistry?.stateOf(daemon.id), daemon.name);
        labelEl.createSpan({
          cls: `ct-remote-pill ct-remote-pill--${pill.kind} ct-remote-daemon-status`,
          text: pill.label,
          attr: { title: pill.title },
        });
      }
      const actionsEl = rowEl.createDiv({ cls: 'ct-run-on-priority-actions' });
      const upBtn = actionsEl.createEl('button', {
        cls: 'ct-run-on-priority-btn',
        text: '↑',
        attr: { type: 'button', 'aria-label': 'Move up', title: 'Move up' },
      });
      upBtn.disabled = index === 0;
      upBtn.addEventListener('click', () => { void savePriority(moveRunOnPriority(active, index, -1)); });

      const downBtn = actionsEl.createEl('button', {
        cls: 'ct-run-on-priority-btn',
        text: '↓',
        attr: { type: 'button', 'aria-label': 'Move down', title: 'Move down' },
      });
      downBtn.disabled = index === active.length - 1;
      downBtn.addEventListener('click', () => { void savePriority(moveRunOnPriority(active, index, 1)); });

      const excludeBtn = actionsEl.createEl('button', {
        cls: 'ct-run-on-priority-btn',
        text: 'Exclude',
        attr: { type: 'button', title: 'Exclude from automatic fallback' },
      });
      excludeBtn.disabled = active.length <= 1;
      excludeBtn.addEventListener('click', () => { void savePriority(excludeRunOnPriority(active, targetId)); });
    });

    if (excluded.length > 0) {
      section.createDiv({ cls: 'ct-run-on-priority-excluded-heading', text: 'Excluded from automatic fallback' });
      const excludedListEl = section.createDiv({ cls: 'ct-run-on-priority-list ct-run-on-priority-list--excluded' });
      for (const targetId of excluded) {
        const daemon = targetId === RUN_ON_LOCAL_TARGET ? undefined : daemonById.get(targetId);
        const rowEl = excludedListEl.createDiv({ cls: 'ct-run-on-priority-row ct-run-on-priority-row--excluded' });
        const labelEl = rowEl.createDiv({ cls: 'ct-run-on-priority-label' });
        labelEl.createSpan({
          cls: 'ct-run-on-priority-name',
          text: targetId === RUN_ON_LOCAL_TARGET ? 'This computer' : (daemon?.name ?? targetId),
        });
        if (daemon) {
          const pill = connectionPill(this.plugin.daemonRegistry?.stateOf(daemon.id), daemon.name);
          labelEl.createSpan({
            cls: `ct-remote-pill ct-remote-pill--${pill.kind} ct-remote-daemon-status`,
            text: pill.label,
            attr: { title: pill.title },
          });
        }
        const actionsEl = rowEl.createDiv({ cls: 'ct-run-on-priority-actions' });
        const includeBtn = actionsEl.createEl('button', {
          cls: 'ct-run-on-priority-btn',
          text: 'Include',
          attr: { type: 'button', title: 'Include in automatic fallback' },
        });
        includeBtn.addEventListener('click', () => { void savePriority(includeRunOnPriority(active, targetId)); });
      }
    }
  }

  /** Settings -> Remote -> Local daemon: one-click managed daemon in a container on this Mac. Desktop only. */
  private renderLocalDaemonBlock(containerEl: HTMLElement): void {
    const controller = this.plugin.localDaemon;
    if (Platform.isMobile || !controller) return;
    const setting = new Setting(containerEl).setName('Local daemon').setClass('ct-local-daemon-setting');
    const showAfter = (fn: () => Promise<unknown>) => async (): Promise<unknown> => {
      const result = await fn();
      // Set up / Remove / Update change the Remote daemons list below; redraw it.
      this.display();
      return result;
    };
    // Resources apply when the container is (re)created: the status then offers Update.
    const saveResources = async (patch: { memory?: string; cpus?: number; maxConcurrentTurns?: number; maxLiveSessions?: number; folders?: string[]; shareProjectFolders?: boolean; optionalTools?: string[]; allowSyncedStdio?: boolean; watchdog?: boolean }): Promise<void> => {
      const current = this.plugin.settings.localDaemon ?? { enabled: false, port: 7433 };
      this.plugin.settings.localDaemon = { ...current, ...patch };
      await this.plugin.saveSettings();
    };
    new Setting(containerEl)
      .setName('Local daemon: live sessions')
      .setDesc('Threads the container keeps open at once, a whole number from 1 to 256; blank uses the daemon default (8). Past it, the least-recently-used idle thread is closed to make room (its history stays and it resumes on the next message); a thread that is running or waiting on you is never closed. Applies when the container is next created: choose Update in the block above.')
      .addText((text) => text
        .setPlaceholder('8')
        .setValue(this.plugin.settings.localDaemon?.maxLiveSessions ? String(this.plugin.settings.localDaemon.maxLiveSessions) : '')
        .onChange(async (value) => { await saveResources({ maxLiveSessions: /^\s*\d+\s*$/.test(value) && Number(value) >= 1 && Number(value) <= 256 ? Number(value) : undefined }); }));
    const memorySetting = new Setting(containerEl)
      .setName('Local daemon memory')
      .setDesc('Memory limit of the local daemon container, e.g. 4G or 2048M (default 4G). Invalid values fall back to 4G. Applies when the container is next created: choose Update in the block above.')
      .addText((text) => text
        .setPlaceholder('4G')
        .setValue(this.plugin.settings.localDaemon?.memory ?? '')
        .onChange(async (value) => { await saveResources({ memory: value.trim() || undefined }); }));
    const projectFoldersSetting = new Setting(containerEl)
      .setName('Local daemon: share all Project folders')
      .setDesc('Automatically share READ-WRITE every Project\'s working folder that is outside your vault (the folder set in the Project\'s settings), at /work/<folder name>, so you do not have to list them below. New Projects are included. An agent there can edit or delete anything in them. Applies when the container is next created: choose Update in the block above.')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.localDaemon?.shareProjectFolders === true)
        .onChange(async (on) => { await saveResources({ shareProjectFolders: on || undefined }); }));
    const foldersSetting = new Setting(containerEl)
      .setName('Local daemon shared folders')
      .setDesc('Folders on this Mac to share READ-WRITE with the local daemon, one absolute path per line (for example a repository outside your vault). They appear in the daemon at /work/<folder name>; pick one under "Run on" when you start a thread. An agent there can edit or delete anything in them. Applies when the container is next created: choose Update in the block above.')
      .addTextArea((ta) => ta
        .setPlaceholder('/Users/me/projects/my-repo')
        .setValue((this.plugin.settings.localDaemon?.folders ?? []).join('\n'))
        .onChange(async (value) => {
          const folders = value.split('\n').map((l) => l.trim()).filter(Boolean);
          await saveResources({ folders: folders.length ? folders : undefined });
        }));
    const syncedStdioSetting = new Setting(containerEl)
      .setName('Local daemon: allow MCP servers that start programs')
      .setDesc('Lets you run a Settings MCP server that starts a program (stdio) inside the local daemon container (Settings, MCP, "Runs on"). The program runs as the daemon user with access to everything the daemon can see. Off by default; http and sse servers do not need it. Applies when the container is next created: choose Update in the block above.')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.localDaemon?.allowSyncedStdio === true)
        .onChange(async (on) => { await saveResources({ allowSyncedStdio: on || undefined }); }));
    const watchdogSetting = new Setting(containerEl)
      .setName('Local daemon: restart automatically when it stops answering')
      .setDesc('Checks the daemon every 30 seconds and force-restarts it after three failed checks in a row, at most three times per 30 minutes. Never acts on a daemon you stopped yourself.')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.localDaemon?.watchdog !== false)
        .onChange(async (on) => { await saveResources({ watchdog: on ? undefined : false }); }));
    // Tools that write, schedule or touch secrets on this Mac, which every daemon is denied by default.
    const optionalSettings: Setting[] = [];
    {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const opt = require('./localDaemon/optionalTools') as typeof import('./localDaemon/optionalTools');
      const head = new Setting(containerEl).setName('Local daemon: tools that act on this Mac').setDesc(`Off by default. ${opt.OPTIONAL_TOOLS_WARNING} Takes effect for the next thread session you open.`);
      head.settingEl.addClass('ct-local-daemon-optional-head');
      optionalSettings.push(head);
      for (const group of opt.OPTIONAL_TOOL_GROUPS) {
        const row = new Setting(containerEl)
          .setName(group.label)
          .setDesc(`Lets a thread on the daemon ${group.description}. (${group.tools.join(', ')})`)
          .addToggle((toggle) => toggle
            .setValue(opt.normalizeOptionalGroups(this.plugin.settings.localDaemon?.optionalTools).includes(group.id))
            .onChange(async (on) => {
              const current = new Set(opt.normalizeOptionalGroups(this.plugin.settings.localDaemon?.optionalTools));
              if (on) current.add(group.id); else current.delete(group.id);
              await saveResources({ optionalTools: opt.normalizeOptionalGroups([...current]) });
            }));
        row.settingEl.addClass('ct-local-daemon-optional-row');
        optionalSettings.push(row);
      }
    }
    const cpusSetting = new Setting(containerEl)
      .setName('Local daemon CPUs')
      .setDesc('CPU count of the local daemon container, a whole number from 1 to 64 (default 4). Applies when the container is next created.')
      .addText((text) => text
        .setPlaceholder('4')
        .setValue(this.plugin.settings.localDaemon?.cpus ? String(this.plugin.settings.localDaemon.cpus) : '')
        .onChange(async (value) => { await saveResources({ cpus: /^\s*\d+\s*$/.test(value) ? Number(value) : undefined }); }));
    // The admin token is minted inside the container and never reaches this app (credsPusher.ts), so the cap is set like
    // CPUs: saved here and passed to the container as an environment variable when it is next created.
    const limitsSetting = new Setting(containerEl)
      .setName('Local daemon: concurrent turns')
      .setDesc('Loading…')
      .addText((text) => text
        .setPlaceholder('default')
        .setValue(this.plugin.settings.localDaemon?.maxConcurrentTurns ? String(this.plugin.settings.localDaemon.maxConcurrentTurns) : '')
        .onChange(async (value) => { await saveResources({ maxConcurrentTurns: /^\s*\d+\s*$/.test(value) && Number(value) >= 1 && Number(value) <= 64 ? Number(value) : undefined }); }));
    const limitsHint = 'Whole number from 1 to 64; blank uses the daemon default. Applies when the container is next created: choose Update in the block above. ';
    limitsSetting.setDesc(limitsHint);
    void this.plugin.remoteLimits?.get(LOCAL_DAEMON_ID).then((load) => {
      limitsSetting.setDesc(limitsHint + (load.ok ? `Now: ${load.value.maxConcurrentTurns}, ${load.value.turnsInFlight} running.` : ''));
      // The help icon copied the "Loading…" text into its tooltip when the row was built; keep it in step with the real text.
      const icon = limitsSetting.settingEl.querySelector<HTMLElement>('.ct-help-icon');
      const text = limitsSetting.descEl.textContent?.trim() ?? '';
      if (icon && text) { icon.setAttribute('title', text); icon.setAttribute('aria-label', `Help: ${text}`); }
    });
    renderLocalDaemonPanel(setting.descEl, {
      isMobile: Platform.isMobile,
      pluginVersion: this.plugin.manifest.version,
      managedBlock: () => daemonUseDenial(this.plugin.managedPolicy?.peek(), { kind: 'localDaemon' }),
      snapshot: () => controller.snapshot(),
      snapshotQuick: () => controller.snapshot({ quick: true }),
      subscribe: (listener) => controller.subscribe(listener),
      setVisible: (visible) => { for (const s of [setting, memorySetting, cpusSetting, limitsSetting, projectFoldersSetting, syncedStdioSetting, watchdogSetting, foldersSetting, ...optionalSettings]) s.settingEl.style.display = visible ? '' : 'none'; },
      confirm: (message) => promptConfirm(this.app, { message, confirmLabel: 'Continue', danger: false }),
      cancel: () => controller.cancel(),
      openUrl: (url) => { try { window.open(url, '_blank'); } catch { /* the panel keeps a link */ } },
      signIn: (handlers) => controller.signIn(handlers),
      signInHarness: (harness, handlers) => controller.signInHarness(harness, handlers),
      setHarnesses: (harnesses) => controller.setHarnesses(harnesses),
      run: (id, opts, preview) => {
        switch (id) {
          case 'setup': return showAfter(() => controller.setUp(opts))();
          case 'start': return controller.start(opts);
          case 'stop': return controller.stop(opts);
          case 'restart': return controller.restart(opts);
          case 'kill': return controller.kill(opts);
          case 'update': return showAfter(() => controller.update(opts))();
          case 'update-harnesses': return preview ? controller.updateHarnesses(preview, opts) : Promise.resolve();
          case 'reset': return controller.reset(opts);
          case 'remove': return showAfter(() => controller.remove({ ...opts, removeData: true }))();
        }
      },
    });
  }

  private async testDaemon(daemon: RemoteDaemonConfig, typedToken: string | undefined): Promise<DaemonTestOutcome> {
    // Managed policy, read fresh: a probe is a connection, so it is refused like any other use of a disallowed daemon.
    const denied = daemonUseDenial(await this.plugin.managedPolicy?.read(), policyTargetOfDaemon(daemon, LOCAL_DAEMON_ID));
    if (denied) return { tone: 'error', text: denied };
    const token = typedToken?.trim() || this.app.secretStorage.getSecret(secretStorageKey(daemon.tokenSecretName)) || '';
    if (!token) return { tone: 'error', text: 'No token is stored for this daemon yet.' };
    const result = await probeDaemon({
      url: daemonWsUrl(daemon.url),
      token,
      createSocket: createPluginWebSocketFactory(),
      clientVersion: this.plugin.manifest.version,
      listWorkspaces: true,
      ...(daemon.vaultMapping ? { checkPath: daemon.vaultMapping.remoteRoot } : {}),
    });
    return {
      ...describeTest(result, daemon.vaultMapping?.remoteRoot),
      ...(result.ok && result.workspaces ? { discovery: result.workspaces } : {}),
    };
  }

  /** Saves a daemon's host-tool choices the way the daemon editor does, so new threads on it pick them up. */
  private proxiedAvailabilityHost(): AvailabilityHost {
    return {
      daemons: () => visibleDaemons(this.plugin.settings.remoteDaemons ?? [], Platform.isMobile),
      save: async () => {
        await this.plugin.saveSettings();
        this.plugin.daemonRegistry?.refresh();
      },
    };
  }

  /**
   * Names the daemon editor may offer to send. Whether a keychain secret has a value is checked here and the value is
   * dropped at once; only names reach the editor.
   */
  private pushableSecretSources(): PushableSecretSources {
    const settings = this.plugin.settings;
    const envNames = Object.entries(parseExtraEnv(effectiveExtraEnv(settings))).filter(([, v]) => v !== '').map(([k]) => k);
    const keychain = (settings.secretEnvKeys ?? [])
      .filter((name) => !!this.app.secretStorage.getSecret(secretStorageKey(name)))
      .map((name) => ({ name, projectIds: settings.secretEnvScopes?.[name] ?? [] }));
    const projects = settings.projects ?? [];
    return { envNames, keychain, projectName: (id) => projects.find((p) => p.id === id)?.name };
  }

  private openDaemonModal(existing: RemoteDaemonConfig | null): void {
    new RemoteDaemonModal(this.app, existing, this.plugin.settings.remoteDaemons ?? [], this.plugin.manager.vaultRoot ?? '', {
      test: (candidate, token) => this.testDaemon(candidate, token),
      mcpStatus: (id) => this.plugin.daemonMcpStatus.get(id)?.servers,
      proxiedServers: () => proxiedServerNames(this.plugin.settings),
      ownServers: () => listMcpServers(this.plugin.settings).servers.map((x) => x.name),
      pushableSecrets: () => this.pushableSecretSources(),
      hostExecEnabled: hostExecState(this.plugin.managedPolicy?.peek()).enabled,
      ...(this.plugin.remoteRepos ? { repos: this.plugin.remoteRepos } : {}),
      ...(this.plugin.remoteLimits ? { limits: this.plugin.remoteLimits } : {}),
      save: async (config, token, adminToken) => {
        // Managed policy, read fresh: no registration (or edit) of a daemon the administrator disallowed.
        const denied = daemonUseDenial(await this.plugin.managedPolicy?.read(), policyTargetOfDaemon(config, LOCAL_DAEMON_ID));
        if (denied) throw new Error(denied);
        const list = this.plugin.settings.remoteDaemons ?? (this.plugin.settings.remoteDaemons = []);
        const index = list.findIndex((d) => d.id === config.id);
        if (index >= 0) list[index] = config; else list.push(config);
        if (token) this.app.secretStorage.setSecret(secretStorageKey(config.tokenSecretName), token);
        if (adminToken) this.app.secretStorage.setSecret(secretStorageKey(adminTokenSecretNameFor(config.id)), adminToken);
        await this.plugin.saveSettings();
        this.plugin.daemonRegistry?.refresh();
        // An edited allowlist takes effect now: dropped names are re-pushed away (or the kind deleted).
        void this.plugin.remoteSecretPush?.reconcile();
        this.display();
      },
    }).open();
  }

  // ── Skills ───────────────────────────────────────────────────────────────

  private renderSkillsTab(containerEl: HTMLElement): void {
    let localFolder = this.plugin.settings.localSkillsFolder ?? 'Skills';
    new Setting(containerEl)
      .setName('Local skills folder')
      .setDesc('Vault-relative folder for authored skills. Changes apply to new sessions; existing files are not moved. Installs and imports keep their current location.')
      .addText(text => text.setValue(localFolder).onChange(value => { localFolder = value; }))
      .addButton(button => button.setButtonText('Apply').onClick(async () => {
        try {
          await this.plugin.setLocalSkillsFolder(localFolder);
          new Notice('Local skills folder saved. Skills are available in new sessions.');
        } catch (error) { new Notice(String(error)); }
      }));
    containerEl.createEl('h2', { text: 'Skill Sources' });
    new Setting(containerEl)
      .setName('Auto-update GitHub skill sources')
      .setDesc('Fetch and fast-forward GitHub skill sources in the background on launch and every 6 hours. Updated skills apply to new threads. Skills are instructions your agents follow, so only enable this for repos you trust.')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoUpdateSkillSources !== false).onChange(async (v) => {
          this.plugin.settings.autoUpdateSkillSources = v;
          await this.plugin.saveSettings();
        }),
      );
    const sourceCount = (this.plugin.settings.skillSources ?? []).length;
    new Setting(containerEl)
      .setName('Skill sources')
      .setDesc(`${describeSkillSourceCount(sourceCount)} Add, update and remove GitHub repos and local skill folders in the Skills Manager.`)
      .addButton((btn) =>
        btn.setButtonText('Open Skills Manager').setCta().onClick(() => {
          void this.plugin.activateSkillsView();
        }),
      );
  }

  // ── MCP ─────────────────────────────────────────────────────────────────

  /** Rows the user has opened in Settings, MCP; kept across redraws so a toggle inside a row does not collapse it. */
  private mcpOpenRows = new Set<string>();

  private renderMcpTab(containerEl: HTMLElement): void {
    const MAIL_CALENDAR_DESC = {
      gmail: 'Agents can read, send, and delete mail, and download attachments to disk. Requires reconnecting your account in Google Docs Sync to grant the Gmail scopes.',
      calendar: 'Agents can read, create, change, and delete events. Requires reconnecting your account in Google Docs Sync to grant the Calendar scopes.',
      tasks: 'Agents can read, create, change, and delete Google Tasks. Requires reconnecting your account in Google Docs Sync to grant the Tasks scope.',
    } as const;
    const daemons = () => visibleDaemons(this.plugin.settings.remoteDaemons ?? [], Platform.isMobile);

    // Presence check only: the settings UI never reads secret values out of the keychain.
    // A name registered under Settings, Secrets counts as resolvable.
    const knownEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
    for (const key of this.plugin.settings.secretEnvKeys ?? []) knownEnv[key] = 'set';

    // ── header: title, health, the one Add button ──
    const head = containerEl.createDiv({ cls: 'ct-mcp-head' });
    const titleWrap = head.createDiv();
    titleWrap.createEl('h2', { text: 'MCP Servers' });
    const healthEl = titleWrap.createDiv({ cls: 'ct-mcp-health', attr: { 'aria-live': 'polite' } });
    head.createEl('button', { cls: 'mod-cta ct-mcp-add', text: '+ Add server', attr: { type: 'button' } })
      .addEventListener('click', () => new McpServerModal(this.app, this.plugin, null, () => refreshAll()).open());

    const listSec = containerEl.createDiv({ cls: 'ct-mcp-section' });
    const quickSec = containerEl.createDiv({ cls: 'ct-mcp-section' });

    const runsOnHost: RunsOnHost | null = this.plugin.mcpSync ? {
      app: this.app,
      engine: this.plugin.mcpSync,
      daemons,
      reported: (id) => this.plugin.daemonMcpStatus?.get(id)?.servers,
      rerender: () => renderList(),
    } : null;

    const refreshAll = () => { renderList(); renderQuick(); };

    const removeCustom = async (name: string) => {
      if (!await promptConfirm(this.app, { message: `Remove "${name}"? New threads will no longer get this server. Threads already running are not affected.`, confirmLabel: 'Remove' })) return;
      const result = deleteMcpServer(this.plugin.settings, name);
      if (!result.ok) { new Notice(`Could not remove "${name}": ${result.error}`); return; }
      void this.plugin.saveSettings();
      this.plugin.onMcpSyncInputsChanged?.();
      new Notice(`Removed MCP server "${name}".`);
      refreshAll();
    };
    const disconnectOAuth = async (name: string) => {
      if (!await promptConfirm(this.app, { message: `Disconnect "${name}"? This revokes its tokens and stops the local proxy. You will need to sign in again to reconnect.`, confirmLabel: 'Disconnect' })) return;
      await this.plugin.oauthMcpRegistry?.disconnect(name);
      new Notice(`Disconnected "${name}".`);
      refreshAll();
    };
    const removeInvalid = (name: string) => {
      deleteMcpServer(this.plugin.settings, name);
      void this.plugin.saveSettings();
      new Notice(`Removed invalid MCP entry "${name}".`);
      refreshAll();
    };

    const renderRow = (ul: HTMLElement, row: McpRowModel, customByName: Map<string, McpServerEntry>) => {
      const open = this.mcpOpenRows.has(row.id);
      const li = ul.createEl('li', {
        cls: `ct-mcp-row${row.attention ? ' is-attention' : ''}${open ? ' is-open' : ''}`,
        attr: { 'data-server': row.name, 'data-source': row.source },
      });
      const detailId = `ct-mcp-detail-${row.source}-${row.name.replace(/[^a-z0-9_-]/gi, '_')}`;
      const main = li.createDiv({ cls: 'ct-mcp-row-main' });
      const toggle = main.createEl('button', {
        cls: 'ct-mcp-row-toggle',
        attr: { type: 'button', 'aria-expanded': String(open), 'aria-controls': detailId },
      });
      toggle.createSpan({ cls: `ct-mcp-ico ct-mcp-ico--${row.kind}`, text: { oauth: '🔐', http: '🌐', sse: '🌐', stdio: '⌘', invalid: '⚠' }[row.kind], attr: { 'aria-hidden': 'true' } });
      const meta = toggle.createSpan({ cls: 'ct-mcp-meta' });
      meta.createEl('b', { text: row.name });
      meta.createSpan({ cls: `ct-mcp-sum${row.kind === 'stdio' ? ' ct-mcp-mono' : ''}`, text: row.summary, attr: { title: row.summary } });
      toggle.addEventListener('click', () => {
        li.toggleClass('is-open', !li.hasClass('is-open'));
        const isOpen = li.hasClass('is-open');
        toggle.setAttribute('aria-expanded', String(isOpen));
        if (isOpen) this.mcpOpenRows.add(row.id); else this.mcpOpenRows.delete(row.id);
      });

      main.createSpan({ cls: `ct-mcp-chip ct-mcp-chip--${row.chip.kind}`, text: row.chip.text });

      // Where it runs, at a glance; the checkboxes themselves live in the open row.
      const customEntry = row.source === 'custom' ? customByName.get(row.name) : undefined;
      if (row.kind !== 'invalid' && daemons().length > 0) {
        const remote = daemons().filter((d) => row.source === 'oauth'
          ? isServerOn(d.hostTools, row.name)
          : this.plugin.mcpSync?.entryOf(d.id, row.name)?.enabled === true).length;
        main.createSpan({ cls: 'ct-mcp-pill', text: describeRunsOn(remote) });
      }

      const reauthorize = (btn: ProgressButton) =>
        reauthorizeFromSettings(this.plugin.oauthMcpRegistry, row.name, btn, 'Re-authorize', refreshAll);
      const progress = (el: HTMLButtonElement): ProgressButton => ({
        setDisabled: (d) => { el.disabled = d; },
        setButtonText: (t) => { el.setText(t); },
      });

      if (row.primaryAction === 'reauthorize') {
        const b = main.createEl('button', { cls: 'mod-cta ct-mcp-primary', text: 'Re-authorize', attr: { type: 'button' } });
        b.addEventListener('click', () => void reauthorize(progress(b)));
      } else if (row.primaryAction === 'fix-secrets') {
        const b = main.createEl('button', { cls: 'mod-cta ct-mcp-primary', text: 'Fix in Secrets', attr: { type: 'button' } });
        b.addEventListener('click', () => this.plugin.openSecretsSettings?.());
      }

      const kebab = main.createEl('button', {
        cls: 'clickable-icon ct-mcp-kebab', text: '⋯',
        attr: { type: 'button', 'aria-label': `Actions for ${row.name}`, 'aria-haspopup': 'menu' },
      });
      const edit = () => { if (customEntry) new McpServerModal(this.app, this.plugin, customEntry, () => refreshAll()).open(); };
      const actions: { title: string; run: () => void; danger?: boolean }[] = row.kind === 'invalid'
        ? [{ title: 'Remove…', run: () => removeInvalid(row.name), danger: true }]
        : row.source === 'oauth'
          ? [{ title: 'Re-authorize', run: () => void reauthorize({ setDisabled: () => undefined, setButtonText: () => undefined }) },
             { title: 'Disconnect…', run: () => void disconnectOAuth(row.name), danger: true }]
          : [{ title: 'Edit', run: edit }, { title: 'Remove…', run: () => void removeCustom(row.name), danger: true }];
      kebab.addEventListener('click', (ev) => {
        const menu = new Menu();
        for (const a of actions) menu.addItem((item) => item.setTitle(a.title).onClick(a.run));
        menu.showAtMouseEvent(ev);
      });

      // ── detail ──
      const detail = li.createDiv({ cls: 'ct-mcp-row-detail', attr: { id: detailId } });
      if (row.message) detail.createDiv({ cls: `ct-mcp-alert ct-mcp-alert--${row.chip.kind === 'warn' ? 'warn' : 'bad'}`, text: row.message, attr: { role: 'status' } });
      const dl = detail.createEl('dl', { cls: 'ct-mcp-dl' });
      const field = (label: string, value: string, mono = true) => {
        dl.createEl('dt', { text: label });
        dl.createEl('dd', { text: value, cls: mono ? 'ct-mcp-mono' : '' });
      };
      if (row.source === 'oauth') {
        const entry = (this.plugin.settings.oauthMcpServers ?? {})[row.name];
        field('Type', 'OAuth' + (entry?.grantType === 'client_credentials' ? ' · client credentials' : ' · authorization code'), false);
        if (entry?.url) field('URL', entry.url);
        if (entry?.scopes) field('Scopes', entry.scopes);
        field('Tokens', 'OS keychain', false);
        // An OAuth server signs in through this computer, so it cannot be synced to a daemon; it can be proxied from here.
        if (daemons().length > 0) {
          renderHostToolsAvailability(detail, this.proxiedAvailabilityHost(), row.name,
            row.primaryAction === 'reauthorize' ? { unavailableReason: 'Re-authorize this server before making it available.' } : {});
        }
        const acts = detail.createDiv({ cls: 'ct-mcp-row-actions' });
        const rb = acts.createEl('button', { text: 'Re-authorize', attr: { type: 'button' } });
        rb.addEventListener('click', () => void reauthorize(progress(rb)));
        acts.createEl('button', { text: 'Disconnect…', cls: 'mod-warning', attr: { type: 'button' } })
          .addEventListener('click', () => void disconnectOAuth(row.name));
      } else if (customEntry) {
        field('Type', customEntry.type === 'stdio' ? 'Local command' : `Remote · ${customEntry.type.toUpperCase()}`, false);
        if (customEntry.type === 'stdio') {
          field('Command', customEntry.command ?? '');
          if (customEntry.args?.length) field('Arguments', customEntry.args.join(' '));
          // Names only: a value may be a literal secret.
          field('Environment', Object.keys(customEntry.env ?? {}).join(', ') || 'None', Object.keys(customEntry.env ?? {}).length > 0);
        } else {
          field('URL', customEntry.url ?? '');
          field('Headers', Object.keys(customEntry.headers ?? {}).join(', ') || 'None', Object.keys(customEntry.headers ?? {}).length > 0);
        }
        const ev = this.plugin.mcpSync?.evaluate(row.name);
        if (ev && runsOnHost) renderMcpRunsOn(detail, runsOnHost, ev);
        const acts = detail.createDiv({ cls: 'ct-mcp-row-actions' });
        acts.createEl('button', { text: 'Edit', attr: { type: 'button' } }).addEventListener('click', edit);
        acts.createEl('button', { text: 'Remove…', cls: 'mod-warning', attr: { type: 'button' } })
          .addEventListener('click', () => void removeCustom(row.name));
      } else {
        detail.createEl('button', { text: 'Remove…', cls: 'mod-warning', attr: { type: 'button' } })
          .addEventListener('click', () => removeInvalid(row.name));
      }
    };

    const renderList = () => {
      listSec.empty();
      const { servers, invalid } = listMcpServers(this.plugin.settings);
      const registry = this.plugin.oauthMcpRegistry;
      const { rows, attention } = buildMcpRows({
        custom: servers,
        invalid,
        oauth: this.plugin.settings.oauthMcpServers ?? {},
        oauthStatus: (name) => {
          const state = registry?.status(name);
          const d = describeOAuthMcpStatus(state);
          return { ...d, ...(state && state.status !== 'connected' && state.errorMessage ? { errorMessage: state.errorMessage } : {}) };
        },
        unresolved: (server) => findUnresolvedPlaceholders(server, knownEnv),
      });
      const health = describeMcpHealth(rows.length, attention);
      healthEl.empty();
      if (health) {
        healthEl.createSpan({ cls: `ct-mcp-health-dot ct-mcp-health-dot--${health.tone}` });
        healthEl.createSpan({ text: health.text, cls: health.tone === 'warn' ? 'ct-mcp-health-warn' : '' });
      }
      listSec.createDiv({ cls: 'ct-mcp-sec-title', text: 'Your servers' });
      if (rows.length === 0) {
        const empty = listSec.createDiv({ cls: 'ct-mcp-empty' });
        empty.createEl('strong', { text: 'No servers yet' });
        empty.createDiv({ cls: 'ct-mcp-sub', text: 'Connect a service in one click below, or add your own. Agents can use them in new threads.' });
        empty.createEl('button', { cls: 'mod-cta', text: '+ Add server', attr: { type: 'button' } })
          .addEventListener('click', () => new McpServerModal(this.app, this.plugin, null, () => refreshAll()).open());
        return;
      }
      const customByName = new Map(servers.map((s) => [s.name, s]));
      const ul = listSec.createEl('ul', { cls: 'ct-mcp-rows' });
      for (const row of rows) renderRow(ul, row, customByName);
    };

    const runPresetConnect = async (preset: OAuthMcpPreset, credentials?: { clientId: string; clientSecret?: string }) => {
      const registry = this.plugin.oauthMcpRegistry;
      if (!registry) return { success: false, message: 'OAuth MCP registration is unavailable in this context.' };
      const result = await connectOAuthMcpServer(registry, {
        name: preset.name,
        url: preset.url,
        ...(preset.scopes ? { scopes: preset.scopes } : {}),
        ...(preset.redirectUri ? { redirectUri: preset.redirectUri } : {}),
        ...(credentials?.clientId ? { clientId: credentials.clientId } : preset.clientId ? { clientId: preset.clientId } : {}),
      }, credentials?.clientSecret);
      if (result.success) new Notice(`Connected OAuth MCP server "${preset.name}".`);
      else new Notice(result.message || 'Could not connect this OAuth MCP server.');
      return result;
    };

    const renderQuick = () => {
      quickSec.empty();
      const presets = unconnectedPresets(OAUTH_MCP_PRESETS, this.plugin.settings.oauthMcpServers);
      if (presets.length === 0) return;
      const title = quickSec.createDiv({ cls: 'ct-mcp-sec-title', text: 'Quick connect' });
      title.createSpan({ cls: 'ct-mcp-sec-note', text: 'One-click sign-in. Tokens stay in the OS keychain.' });
      const grid = quickSec.createDiv({ cls: 'ct-mcp-cards' });
      for (const preset of presets) {
        const needsCreds = preset.requiresClientId || preset.requiresClientSecret;
        const card = grid.createEl('button', { cls: 'ct-mcp-card', attr: { type: 'button', 'data-preset': preset.id } });
        card.createEl('b', { text: preset.label });
        card.createSpan({ cls: 'ct-mcp-sub', text: needsCreds ? 'Needs your own client ID' + (preset.requiresClientSecret ? ' and secret' : '') : stripScheme(preset.url) });
        card.createSpan({ cls: 'ct-mcp-card-go', text: needsCreds ? 'Set up →' : 'Connect →' });
        card.addEventListener('click', async () => {
          if (needsCreds) {
            new OAuthPresetCredentialsModal(this.app, preset, async (credentials) => {
              const result = await runPresetConnect(preset, credentials);
              if (result.success) refreshAll();
              return result;
            }).open();
            return;
          }
          card.disabled = true;
          card.querySelector<HTMLElement>('.ct-mcp-card-go')?.setText('Connecting…');
          const result = await runPresetConnect(preset);
          if (result.success) refreshAll(); else { card.disabled = false; card.querySelector<HTMLElement>('.ct-mcp-card-go')?.setText('Connect →'); }
        });
      }
    };

    refreshAll();
    // The engine reports progress (synced, failed, needs an admin token) as it learns it; redraw the list when it does.
    this.mcpSyncUnsub?.();
    this.mcpSyncUnsub = this.plugin.mcpSync?.onChange(() => { if (listSec.isConnected) renderList(); }) ?? null;
    // Which daemons need an admin token is learned by asking (harmlessly) once each is connected.
    if (this.plugin.mcpSync) {
      for (const d of daemons()) void this.plugin.mcpSync.probeAdmin(d.id);
    }

    // ── Google Workspace: one compact, collapsed group ──
    const gwSec = containerEl.createDiv({ cls: 'ct-mcp-section' });
    gwSec.createDiv({ cls: 'ct-mcp-sec-title', text: 'Google Workspace' });
    const gw = gwSec.createEl('details', { cls: 'ct-mcp-gw' });
    const services = [['docs', 'Google Docs'], ['drive', 'Google Drive'], ['sheets', 'Google Sheets'], ['slides', 'Google Slides'], ['gmail', 'Gmail'], ['calendar', 'Google Calendar'], ['tasks', 'Google Tasks']] as const;
    const onCount = () => services.filter(([s]) => this.plugin.settings.googleWorkspaceMcp?.[s] === true).length;
    const gwSummary = gw.createEl('summary');
    gwSummary.createEl('b', { text: 'Google tools' });
    const gwCount = gwSummary.createSpan({ cls: 'ct-mcp-sub', text: `${onCount()} of ${services.length} on` });
    const googleStatus = gw.createDiv({
      cls: 'ct-mcp-sub',
      text: this.plugin.googleWorkspaceMcp?.status() ?? 'Google Workspace requires desktop Google Docs Sync with a connected account.',
    });
    const gwGrid = gw.createDiv({ cls: 'ct-mcp-gw-grid' });
    for (const [service, label] of services) {
      const setting = new Setting(gwGrid).setName(label);
      if (service === 'gmail') setting.setDesc(MAIL_CALENDAR_DESC.gmail);
      if (service === 'calendar') setting.setDesc(MAIL_CALENDAR_DESC.calendar);
      if (service === 'tasks') setting.setDesc(MAIL_CALENDAR_DESC.tasks);
      if (this.plugin.settings.googleWorkspaceMcp?.[service] === true && daemons().length > 0) {
        setting.settingEl.addClass('ct-mcp-has-runson');
        renderHostToolsAvailability(setting.settingEl, this.proxiedAvailabilityHost(), `google-${service}`);
      }
      setting.addToggle(toggle => toggle
        .setValue(this.plugin.settings.googleWorkspaceMcp?.[service] === true)
        .onChange(async enabled => {
          this.plugin.settings.googleWorkspaceMcp = { ...this.plugin.settings.googleWorkspaceMcp, [service]: enabled };
          await this.plugin.saveSettings();
          await this.plugin.googleWorkspaceMcp?.configure(this.plugin.settings.googleWorkspaceMcp);
          googleStatus.setText(this.plugin.googleWorkspaceMcp?.status() ?? 'Google Workspace requires desktop Google Docs Sync with a connected account.');
          gwCount.setText(`${onCount()} of ${services.length} on`);
        }));
    }
    gw.createDiv({ cls: 'ct-mcp-sub', text: 'Uses your Google Docs Sync connection. Selected services apply to new threads, including scheduled ones. Disabling a service revokes existing Google connections. After reconnecting or changing auth hosts, start a new thread. Requires Google Workspace Developer Preview enrollment and the service APIs.' });

    // ── how it works: the long explanations, out of the way ──
    const help = containerEl.createEl('details', { cls: 'ct-mcp-help' });
    help.createEl('summary', { text: 'How MCP servers are used' });
    help.createEl('p', { text: 'Servers here are merged into every new thread this plugin starts, on both the Claude and Codex harnesses. They are kept in this plugin\'s own data.json and injected at runtime; they are not written to ~/.claude/, so the claude CLI does not see them. Changes apply to new threads only.' });
    help.createEl('p', { text: 'Use ${VAR_NAME} in a header, URL, or env value to reference a secret, then register that name under Settings → Secrets. A server whose placeholders cannot be resolved is skipped rather than started with blank values.' });
    help.createEl('p', { text: 'OAuth tokens are kept in the OS keychain. Disconnect revokes them and stops the local proxy. An agent can also connect a server by calling mcp_register_server.' });
  }

  // ── Mobile ──────────────────────────────────────────────────────────────

  /** Minimal settings shown on mobile (desktop-only settings are omitted). */
  private renderMobileOnlySettings(containerEl: HTMLElement): void {
    const ra = this.plugin.settings.remoteAccess;
    const isConnected = this.plugin.relayClient?.isConnected() ?? false;

    // Connection status banner
    const statusEl = containerEl.createDiv({ cls: 'ct-mobile-status' });
    statusEl.createEl('p', {
      text: isConnected ? 'Connected to desktop.' : 'Not connected to desktop.',
      cls: isConnected ? 'ct-mobile-status-ok' : 'ct-mobile-status-disconnected',
    });

    new Setting(containerEl).setName('Pair with desktop').setHeading();
    containerEl.createEl('p', {
      text: 'On your desktop, open Settings > Agent Threads > Remote, enable remote access, then tap "Show pairing QR code". Scan that QR code with your phone camera — your phone will ask to open Obsidian, which will connect automatically.',
      cls: 'ct-settings-desc',
    });

    let manualRoomId = '';
    new Setting(containerEl)
      .setName('Pairing code')
      .setDesc('If the QR scan does not work, paste the code shown on desktop.')
      .addText((text) => {
        text
          .setPlaceholder('XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX')
          .setValue(ra.roomId ? formatRoomIdAsCode(ra.roomId) : '')
          .onChange((val) => { manualRoomId = val.trim(); });
        return text;
      })
      .addButton((btn) =>
        btn.setButtonText('Connect').setCta().onClick(async () => {
          // Accept both the formatted code (XXXX-XXXX-...) and raw hex
          const raw = manualRoomId.replace(/-/g, '').toLowerCase();
          if (!/^[0-9a-f]{32}$/.test(raw)) {
            new Notice('Invalid pairing code. Copy the code exactly from desktop Settings.');
            return;
          }
          ra.roomId = raw;
          ra.enabled = true;
          await this.plugin.saveSettings();
          this.plugin.initMobileRelayClient();
          new Notice('Connecting to desktop…');
          this.display(); // Refresh status
        }),
      );

    // Show current room ID if paired
    if (ra.roomId) {
      const maskedId = '••••••••-••••••••-••••••••-' + ra.roomId.slice(-8).toUpperCase();
      new Setting(containerEl)
        .setName('Paired room')
        .setDesc(maskedId)
        .addButton((btn) =>
          btn.setButtonText('Disconnect').setWarning().onClick(async () => {
            this.plugin.relayClient?.disconnect();
            this.plugin.relayClient = null;
            ra.roomId = '';
            ra.enabled = false;
            await this.plugin.saveSettings();
            this.display();
          }),
        );
    }

    // ── Safe Reload ───────────────────────────────────────────────────────────
    new Setting(containerEl).setName('Plugin').setHeading();

    new Setting(containerEl)
      .setName('Reload plugin')
      .setDesc(
        'Reload Agent Threads. If any threads are currently running you will be warned before the plugin restarts.',
      )
      .addButton((btn) =>
        btn
          .setButtonText('Reload…')
          .onClick(() => {
            this.plugin.safeReloadPlugin().catch(console.error);
          }),
      );

    new Setting(containerEl).setName('Advanced').setHeading();

    new Setting(containerEl)
      .setName('Relay URL')
      .setDesc('WebSocket relay server. Change only if self-hosting.')
      .addText((text) =>
        text
          .setPlaceholder('wss://claude-threads-relay.rbcodelabs.workers.dev')
          .setValue(ra.relayUrl)
          .onChange(async (value) => {
            ra.relayUrl = value || 'wss://claude-threads-relay.rbcodelabs.workers.dev';
            await this.plugin.saveSettings();
          }),
      );
  }
}
