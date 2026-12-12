/** @vitest-environment jsdom */
import '../setup/obsidian-dom';
import { describe, it, expect, vi } from 'vitest';

// Disconnect asks first; the dialog itself is covered by the browser spec, so answer yes here.
vi.mock('../../src/confirmModal', async (orig) => ({ ...(await orig<typeof import('../../src/confirmModal')>()), promptConfirm: vi.fn(async () => true) }));
import { App } from 'obsidian';
import { OAUTH_MCP_PRESETS } from '../../src/oauthMcpPresets';
import { mcpRegistrationSchema } from '../../src/mcpServerStore';
import { McpServerModal, ClaudeThreadsSettingTab } from '../../src/SettingsTab';
import type ClaudeThreadsPlugin from '../../src/main';

/** The entry the form would build for a preset, with a placeholder where the user must supply a client ID. */
function entryFor(p: (typeof OAUTH_MCP_PRESETS)[number]) {
  return {
    name: p.name,
    type: 'oauth' as const,
    url: p.url,
    ...(p.scopes ? { scopes: p.scopes } : {}),
    ...(p.redirectUri ? { redirectUri: p.redirectUri } : {}),
    ...(p.clientId ? { clientId: p.clientId } : {}),
    ...(p.requiresClientId && !p.clientId ? { clientId: 'user-supplied-client-id' } : {}),
  };
}

// The shared obsidian mock's Setting renders nothing and Modal.open() is a no-op;
// this file needs both to produce DOM, so it overrides just those two.
vi.mock('obsidian', async importOriginal => {
  const actual = await importOriginal<typeof import('obsidian')>();
  class DomButton {
    buttonEl = document.createElement('button');
    setButtonText(text: string) { this.buttonEl.textContent = text; return this; }
    setWarning() { return this; }
    setCta() { return this; }
    setDisabled(disabled: boolean) { this.buttonEl.disabled = disabled; return this; }
    onClick(cb: () => unknown) { this.buttonEl.addEventListener('click', () => { void cb(); }); return this; }
  }
  class DomSetting {
    settingEl: HTMLElement; nameEl: HTMLElement; descEl: HTMLElement; controlEl: HTMLElement;
    constructor(container: HTMLElement) {
      this.settingEl = container.createDiv('setting-item');
      const info = this.settingEl.createDiv('setting-item-info');
      this.nameEl = info.createDiv('setting-item-name');
      this.descEl = info.createDiv('setting-item-description');
      this.controlEl = this.settingEl.createDiv('setting-item-control');
    }
    setName(name: string) { this.nameEl.textContent = name; return this; }
    setDesc(desc: string) { this.descEl.textContent = desc; return this; }
    setHeading() { return this; }
    addButton(cb: (btn: DomButton) => void) { const b = new DomButton(); this.controlEl.appendChild(b.buttonEl); cb(b); return this; }
    // Components the MCP tab uses but these tests don't inspect: chainable no-ops.
    private loose(cb: (c: unknown) => void) {
      const c: unknown = new Proxy(function () {}, { get: (_t, prop) => (prop === 'inputEl' || prop === 'selectEl' ? document.createElement('input') : () => c) });
      cb(c); return this;
    }
    addToggle(cb: (c: unknown) => void) { return this.loose(cb); }
    addText(cb: (c: unknown) => void) { return this.loose(cb); }
    addTextArea(cb: (c: unknown) => void) { return this.loose(cb); }
    addDropdown(cb: (c: unknown) => void) { return this.loose(cb); }
    addExtraButton(cb: (c: unknown) => void) { return this.loose(cb); }
  }
  class DomModal extends actual.Modal {
    override open() { document.body.appendChild(this.contentEl); (this as unknown as { onOpen?: () => void }).onOpen?.(); }
  }
  return { ...actual, Setting: DomSetting, Modal: DomModal };
});

describe('OAUTH_MCP_PRESETS data', () => {
  it('has unique ids and names', () => {
    expect(new Set(OAUTH_MCP_PRESETS.map(p => p.id)).size).toBe(OAUTH_MCP_PRESETS.length);
    expect(new Set(OAUTH_MCP_PRESETS.map(p => p.name)).size).toBe(OAUTH_MCP_PRESETS.length);
  });

  it.each(OAUTH_MCP_PRESETS.map(p => [p.id, p] as const))('%s passes the shared registration schema', (_id, p) => {
    const parsed = mcpRegistrationSchema.safeParse(entryFor(p));
    expect(parsed.success, parsed.success ? '' : parsed.error.issues[0]?.message).toBe(true);
  });

  it('uses https URLs and cites a source for each preset', () => {
    for (const p of OAUTH_MCP_PRESETS) {
      expect(p.url.startsWith('https://')).toBe(true);
      expect(p.source.startsWith('https://')).toBe(true);
    }
  });

  it('has a Compass preset that relies on Dynamic Client Registration with offline_access', () => {
    const compass = OAUTH_MCP_PRESETS.find(p => p.id === 'compass');
    expect(compass).toMatchObject({
      label: 'Compass', name: 'compass', url: 'https://compass.rbcodelabs.com/api/mcp',
      scopes: 'mcp:read mcp:write offline_access', source: 'https://compass.rbcodelabs.com/help/09-mcp-api',
    });
    expect(compass!.clientId).toBeUndefined();
    expect(compass!.requiresClientId).toBeUndefined();
    expect(compass!.notes).toContain('offline_access');
  });

  it('never ships a client ID for presets that require the user\'s own', () => {
    for (const p of OAUTH_MCP_PRESETS.filter(x => x.requiresClientId)) {
      expect(p.clientId).toBeUndefined();
      expect(p.redirectUri).toBeTruthy();
    }
  });
});

describe('Quick connect section on the MCP settings screen', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  function render(opts: { connected?: Record<string, { url: string }>; registerServer?: ReturnType<typeof vi.fn> } = {}) {
    const registerServer = opts.registerServer ?? vi.fn(async () => ({ success: true, status: 'registered', message: 'ok' }));
    const reauthorize = vi.fn(async () => ({ success: true, status: 'registered', message: 'ok' }));
    const disconnect = vi.fn(async () => {});
    const plugin = {
      settings: { mcpServers: {}, oauthMcpServers: opts.connected ?? {}, oauthMcpState: {}, secretEnvKeys: [] },
      saveSettings: vi.fn(),
      oauthMcpRegistry: {
        registerServer, disconnect, reauthorize,
        status: () => ({ serverName: 'x', clientId: 'c', asMetadataUrl: 'u', proxyPort: 1, status: 'connected', hasRefreshToken: true }),
      },
    } as unknown as ClaudeThreadsPlugin;
    const tab = new ClaudeThreadsSettingTab(new App(), plugin);
    const el = document.createElement('div');
    document.body.appendChild(el);
    (tab as unknown as { renderMcpTab(el: HTMLElement): void }).renderMcpTab(el);
    const cards = () => [...el.querySelectorAll('.ct-mcp-card')] as HTMLElement[];
    const cardFor = (label: string) => cards().find(c => c.querySelector('b')?.textContent?.startsWith(label))!;
    const rowFor = (name: string) => el.querySelector(`.ct-mcp-row[data-server="${name}"]`) as HTMLElement;
    const button = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].find(b => b.textContent === text)!;
    return { el, registerServer, disconnect, reauthorize, cards, cardFor, rowFor, button };
  }

  it('renders a Quick connect heading and one card per preset with its host', () => {
    const { el, cards } = render();
    expect([...el.querySelectorAll('.ct-mcp-sec-title')].map(h => h.firstChild?.textContent)).toContain('Quick connect');
    expect(cards()).toHaveLength(OAUTH_MCP_PRESETS.length);
    for (const [i, p] of OAUTH_MCP_PRESETS.entries()) {
      expect(cards()[i]!.textContent).toContain(p.label);
      if (!p.requiresClientId && !p.requiresClientSecret) expect(cards()[i]!.textContent).toContain(p.url.replace(/^https?:\/\//, '').replace(/\/$/, ''));
      expect(cards()[i]!.querySelector('.ct-mcp-card-go')!.textContent).toMatch(/^(Connect|Set up)/);
    }
  });

  it('only offers presets that are not connected yet', () => {
    const { cards, cardFor } = render({ connected: { linear: { url: 'https://mcp.linear.app/mcp' } } });
    expect(cards()).toHaveLength(OAUTH_MCP_PRESETS.length - 1);
    expect(cardFor('Linear')).toBeUndefined();
  });

  it('connects a preset with no extra requirements in one click, with the merged config', async () => {
    const { cardFor, registerServer } = render();
    cardFor('Linear').click();
    await flush();
    expect(registerServer).toHaveBeenCalledTimes(1);
    expect(registerServer.mock.calls[0]![0]).toMatchObject({ name: 'linear', url: 'https://mcp.linear.app/mcp' });
  });

  it('connects Compass in one click with its scopes and no client ID', async () => {
    const { cardFor, registerServer } = render();
    cardFor('Compass').click();
    await flush();
    expect(registerServer).toHaveBeenCalledTimes(1);
    const cfg = registerServer.mock.calls[0]![0];
    expect(cfg).toMatchObject({ name: 'compass', url: 'https://compass.rbcodelabs.com/api/mcp', scopes: 'mcp:read mcp:write offline_access' });
    expect(cfg.clientId).toBeUndefined();
  });

  it('prompts for a Client ID and secret before connecting a requiresClientId preset', async () => {
    const { cardFor, registerServer } = render();
    cardFor('Asana').click();
    await flush();
    expect(registerServer).not.toHaveBeenCalled();
    const modal = document.body.textContent ?? '';
    expect(modal).toContain('Client ID (required)');
    expect(modal).toContain('Client secret');
  });

  it('does not render preset chips in the Add MCP server modal any more', () => {
    const plugin = { settings: { mcpServers: {}, oauthMcpServers: {}, oauthMcpState: {} }, saveSettings: vi.fn(), oauthMcpRegistry: { registerServer: vi.fn() } } as unknown as ClaudeThreadsPlugin;
    const modal = new McpServerModal(new App(), plugin, null, vi.fn());
    modal.close = () => {};
    modal.onOpen();
    [...modal.contentEl.querySelectorAll('button')].find(b => b.textContent === 'OAuth')!.click();
    expect(modal.contentEl.querySelector('.ct-modal-preset-row')).toBeNull();
    const labels = [...modal.contentEl.querySelectorAll('button')].map(b => b.textContent);
    for (const p of OAUTH_MCP_PRESETS) expect(labels).not.toContain(p.label);
  });

  it('lists a connected preset as a server row with a status chip, and disconnects through the registry', async () => {
    const { rowFor, button, disconnect } = render({ connected: { linear: { url: 'https://mcp.linear.app/mcp' } } });
    const row = rowFor('linear');
    expect(row.querySelector('.ct-mcp-chip--ok')!.textContent).toBe('Connected');
    button(row, 'Disconnect…').click();
    await flush();
    expect(disconnect).toHaveBeenCalledWith('linear');
  });

  it('offers Re-authorize on a connected preset and runs it through the registry', async () => {
    const { rowFor, button, reauthorize } = render({ connected: { linear: { url: 'https://mcp.linear.app/mcp' } } });
    button(rowFor('linear'), 'Re-authorize').click();
    await flush();
    expect(reauthorize).toHaveBeenCalledWith('linear');
  });
});

describe('OAuth servers in the MCP server list', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const state = (over: Record<string, unknown> = {}) => ({
    serverName: 'x', clientId: 'c', asMetadataUrl: 'u', proxyPort: 1, status: 'connected', hasRefreshToken: true, ...over,
  });

  function render(opts: { st: Record<string, unknown>; reauthorize?: ReturnType<typeof vi.fn> }) {
    const reauthorize = opts.reauthorize ?? vi.fn(async () => ({ success: true, status: 'registered', message: 'ok' }));
    const plugin = {
      settings: { mcpServers: {}, oauthMcpServers: { hiptrip: { url: 'https://mcp.hiptrip.test/' } }, oauthMcpState: {}, secretEnvKeys: [] },
      saveSettings: vi.fn(),
      oauthMcpRegistry: { registerServer: vi.fn(), disconnect: vi.fn(), reauthorize, status: () => state(opts.st) },
    } as unknown as ClaudeThreadsPlugin;
    const tab = new ClaudeThreadsSettingTab(new App(), plugin);
    const el = document.createElement('div');
    document.body.appendChild(el);
    (tab as unknown as { renderMcpTab(el: HTMLElement): void }).renderMcpTab(el);
    const row = el.querySelector('.ct-mcp-row[data-server="hiptrip"]') as HTMLElement;
    const buttons = () => [...row.querySelectorAll('button')];
    const button = (text: string) => buttons().find(b => b.textContent === text)!;
    return { el, row, button, buttons, reauthorize };
  }

  /** Regression: the status once ran into the name ("hiptripExpires soon"). It is now its own chip beside the name block. */
  it('keeps the status in its own chip, out of the server name', () => {
    const { row } = render({ st: { accessTokenExpiresAt: Date.now() + 5 * 60_000 } });
    expect(row.querySelector('.ct-mcp-meta b')!.textContent).toBe('hiptrip');
    const chip = row.querySelector('.ct-mcp-chip')!;
    expect(chip.textContent).toBe('Expires soon');
    expect(chip.classList.contains('ct-mcp-chip--warn')).toBe(true);
  });

  it('shows a Re-authorize button beside Disconnect, calling the registry with the server name', async () => {
    const { button, reauthorize } = render({ st: { accessTokenExpiresAt: Date.now() + 3 * 3600_000 } });
    expect(button('Disconnect…')).toBeDefined();
    button('Re-authorize').click();
    await flush();
    expect(reauthorize).toHaveBeenCalledWith('hiptrip');
  });

  it('shows the failure reason and re-enables the button when re-authorization fails', async () => {
    const reauthorize = vi.fn(async () => ({ success: false, status: 'cancelled', message: 'denied' }));
    const { row, button } = render({ st: { status: 'needs-auth', errorMessage: 'refresh token revoked' }, reauthorize });
    // A server that needs attention leads with Re-authorize on the collapsed row.
    const btn = row.querySelector('.ct-mcp-primary') as HTMLButtonElement;
    expect(btn.textContent).toBe('Re-authorize');
    btn.click();
    expect(btn.disabled).toBe(true);
    await flush();
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Re-authorize');
    expect(button('Re-authorize')).toBeDefined();
  });

  it('surfaces the recorded reason on a needs-auth row', () => {
    const { row } = render({ st: { status: 'needs-auth', errorMessage: 'refresh token revoked' } });
    expect(row.querySelector('.ct-mcp-alert')!.textContent).toBe('refresh token revoked');
    expect(row.querySelector('.ct-mcp-chip')!.textContent).toBe('Needs re-authorization');
  });
});
