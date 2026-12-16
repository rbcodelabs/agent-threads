# Agent Threads

**Run many Claude Code, Codex, OpenCode and Antigravity agents in parallel, right inside your notes. A free, open-source plugin for Geode and Obsidian.**
Every thread is its own agent session with streaming replies, visible tool calls and inline permission prompts, and everything stays local in your vault.

[![Latest release](https://img.shields.io/github/v/release/rbcodelabs/agent-threads?label=release)](https://github.com/rbcodelabs/agent-threads/releases)
[![License: MIT](https://img.shields.io/github/license/rbcodelabs/agent-threads)](LICENSE)
[![Stars](https://img.shields.io/github/stars/rbcodelabs/agent-threads?style=flat)](https://github.com/rbcodelabs/agent-threads/stargazers)
[![Docs](https://img.shields.io/badge/docs-usage%20guide-blue)](docs/usage.md)

[![Agent Threads in action: open a thread, stream a reply with tool calls, follow sub-agents, see the Agent Board](docs/images/agent-threads-hero.gif)](docs/images/agent-threads-hero.mp4)

## Why Agent Threads

- **Parallel by default.** Run as many sessions as you like at once. The Agents List shows what each thread is doing and whether it needs you.
- **Bring your own agent.** Claude Code, OpenAI Codex, OpenCode or Google Antigravity drive a thread, picked per install in Settings.
- **Agent Board.** See every thread as a card, grouped by status or by project, from idle to running to waiting to done.
- **Sub-agents you can follow.** A pill in the composer counts background agents. Open the tree and read any agent's activity timeline.
- **You stay in control.** Claude and Codex ask before they write files or run commands, inline in the conversation. Plan Mode lets you approve a plan first.
- **Codex network access has a shared default and thread overrides.** The local Codex default starts Off; each thread can choose **Use default**, **On**, or **Off**. Existing explicit choices are preserved. The filesystem sandbox stays in place and Plan mode stays network-disabled.
- **Local-first, in your vault.** Threads live next to your notes and link to them. No account, no hosted service in the middle.
- **Goals, loops and schedules.** Pin a goal with `/goal`, or re-run a prompt with `/loop 10m <prompt>`.

## Quick start

Agent Threads runs in [Geode](https://geode.rbcodelabs.com) and in Obsidian. You also need at least one agent CLI installed and signed in, see [Prerequisites](#prerequisites).

**In Geode (easiest).** Agent Threads is in Geode's supported-plugin catalog.

```bash
brew install --cask rbcodelabs/geode/geode
```

Open a vault. On the first-run onboarding screen, the **Recommended: Agent Threads** card installs and enables it with one click. Later, go to **Settings → Community plugins**, find Agent Threads in the supported catalog and choose **Install**.

**In Obsidian, via [BRAT](https://github.com/TfTHacker/obsidian42-brat).**

1. Install BRAT from Community Plugins.
2. In BRAT settings choose **Add Beta Plugin** and enter `rbcodelabs/agent-threads`.
3. Enable **Agent Threads** in Settings → Community Plugins.

**Manual install.**

1. Download the latest release from [GitHub Releases](https://github.com/rbcodelabs/agent-threads/releases).
2. Extract it into `<vault>/.obsidian/plugins/claude-threads/` for Obsidian, or `<vault>/.geode/plugins/claude-threads/` for Geode.
3. Enable **Agent Threads** in Settings → Community Plugins.

> **Upgrade compatibility:** the repository, plugin ID, install folder, saved command IDs, workspace view types, and `claude_threads` MCP namespace retain their historical names so existing installations, hotkeys, layouts, and automations continue to work.

**Set up the local daemon (recommended, desktop).** On a first run, Agent Threads offers a short guided setup: it prepares a sandboxed container on your Mac, starts the daemon, and signs you in to Claude once. Agents run there by default, so they keep working when you close the app. In Geode it is also the first step under **Agent Threads** in the Getting Started checklist, and you can reopen it any time from the command palette (**Set up the local daemon**). Raw container output is tucked behind **Show details**. Macs that cannot run it (Intel, older macOS) are not offered it.

Then open the **Agents List**, press **New thread**, type what you want and hit Enter.

## What you get

| | |
|---|---|
| **Conversations** | Streaming Markdown, tool-call pills and groups, persistent sessions, auto-named tabs, thread summaries, compressed view |
| **Many agents at once** | Agents List, Agent Board, sub-agent tree, Projects with shared context, message queue |
| **Control** | Inline permission cards, Plan Mode, cancel and restore, Always Allow rules (this session or every session, from one compact Always menu), MCP elicitation |
| **Vault integration** | `@` file mentions, clickable wikilinks, chat about or watch a note, edited-files focus, Skills Manager |
| **Automation** | `/goal`, `/loop`, scheduled runs, Claude Code skills and slash commands, MCP servers (including OAuth ones) |
| **Reach** | Remote daemons, a local container daemon, mobile remote access, push-to-talk voice input, an agent browser, and Web Viewer viewport presets (`Fill`, `Desktop`, `Tablet`, `Mobile`) with **Pick**-to-Thread element feedback (Geode desktop) |

The complete list is in the [feature reference](docs/features.md).

<p align="center">
  <img src="docs/images/screenshot-main.png" width="800" alt="Main view: a thread with an expanded tool call, and the Agents list with thread summaries" />
</p>

<p align="center">
  <img src="docs/images/screenshot-board.png" width="800" alt="Agent Board with Working, New and Done columns, each holding thread cards" />
</p>

<p align="center">
  <img src="docs/images/screenshot-permission.png" width="800" alt="Inline permission request: Deny, Allow or an Always menu (this session or every session) before the agent edits a file" />
</p>

## Prerequisites

- Geode, or Obsidian v1.0.0+.
- At least one agent harness, installed and signed in:
  - [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (auto-detected in the usual install locations; Amazon Bedrock is supported).
  - [OpenAI Codex CLI](https://developers.openai.com/codex/cli/): select **OpenAI Codex** in Settings → Agent → Agent harness.
  - [OpenCode](https://opencode.ai) (desktop only), with a provider configured: select **OpenCode** in the same setting.
  - [Antigravity CLI](https://antigravity.google) (`agy`, desktop only), signed in once: select **Antigravity** in the same setting.

Sign-in, Bedrock and per-harness details are in [Prerequisites and harness setup](docs/prerequisites.md). For Codex running in the managed container, see [Local daemon harnesses](docs/remote-daemon.md#local-daemon-this-mac-in-a-container) for the installed version and update controls.

## Documentation

| Guide | What is in it |
|---|---|
| [Usage guide](docs/usage.md) | Tabs, slash commands, Agents List, Agent Board, permissions, MCP, remote access, projects |
| [Feature reference](docs/features.md) | Every feature, in detail |
| [Settings reference](docs/settings.md) | Every setting |
| [Agent tools reference](docs/agent-tools.md) | The MCP tools agents can call, and the peer-plugin API |
| [Agent workspace](docs/agent-workspace.md) | Sub-agents, capability matrix and recovery behavior |
| [Building and releasing](docs/development.md) | Build from source, tests, release process |

Vote on upcoming features at the [public roadmap](https://compass.rbcodelabs.com/portal/rbcodelabs/claude-threads/roadmap).

## Contributing

Issues and PRs are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [Building and releasing](docs/development.md) to build from source. Good places to start are open issues labeled [`good first issue`](https://github.com/rbcodelabs/agent-threads/labels/good%20first%20issue).

If Agent Threads is useful to you, a star helps other people find it.

## License

[MIT](LICENSE)
