# Codex over ACP: gap matrix (spike, Workstream B)

Status: spike evidence, 2026-12-02. Branch `spike/codex-acp-transport`. Nothing here ships on by default.

## What was measured, and how

Both transports were driven through the same scripted prompts by `scripts/spikes/codex-transport-probe.mts`, which spawns
the real binaries and captures raw JSON wire traffic. The real `CodexAcpSession` was also driven live against the real
`codex-acp` (`scripts/spikes/codex-acp-session-smoke.ts`).

| Item | Value |
|---|---|
| App-server transport | `/opt/homebrew/bin/codex` 0.170.0, launched as `codex app-server --stdio` (what `src/CodexSession.ts` launches) |
| ACP transport (primary) | `@agentclientprotocol/codex-acp` **2.13.0**, installed to `/tmp/codex-acp-spike2/node_modules/.bin/codex-acp` (outside the repo, not committed) |
| ACP transport (deprecated line) | `@zed-industries/codex-acp` 0.16.0 at `/tmp/codex-acp-spike/node_modules/.bin/codex-acp` (Rust). npm marks it deprecated: "replaced by @agentclientprotocol/codex-acp" |
| Codex the ACP agent ran | 0.172.0, the copy bundled inside codex-acp 2.x (its `userAgent` says so), not the 0.170.0 on PATH |
| Account | ChatGPT Free, model `gpt-6-luna` at low effort (cheapest on offer) |
| Isolation | throwaway `CODEX_HOME` with only an `auth.json` symlink and an empty `config.toml`, so the user's own Codex config (MCP servers, hooks) never leaks into captures |

Key discovery that shapes everything below: **codex-acp 2.x is itself a TypeScript adapter over `codex app-server`**
(its README: "It starts the Codex App Server, translates ACP requests into Codex operations"; its adapter log shows
`item/commandExecution/requestApproval`, `thread/start`, `turn/start` etc. underneath). ACP therefore can never carry more
than the app-server does, and every feature is a lossy re-encoding of an app-server feature. The deprecated Rust 0.16.0 is a
different, incompatible program (see "Two codex-acp lines").

Score definitions: **supported** = standard ACP methods carry it with parity. **sidebanded** = only via codex-acp
extensions, `_meta`, config options, launch flags or an out-of-band channel. **missing** = no way.

Everything below was observed on the wire unless marked **UNOBSERVED**.

## Summary

| # | Area | Score | One-line reason |
|---|---|---|---|
| 1 | Permission modes, sandbox, network opt-in (`setNetworkAccessEnabled`) | **sidebanded** | Modes and approvals are standard; per-thread network exists only as a user-authored Codex permission profile selected as a mode |
| 2 | Plan vs default collaboration mode | **sidebanded** | `collaboration_mode` config option plus a `switch_mode` permission request; no structured plan event, shared mapper would auto-approve it |
| 3 | Context usage, `/context` | **supported** | `usage_update {used,size}` maps with the existing base code |
| 4 | Usage, rate limits, compaction | **missing** | Token totals yes; no structured rate-limit channel; compaction is a generic "think" tool call |
| 5 | Subagent (collab-agent) cards | **sidebanded** | `subagent_update` and `session_message` on child session ids, opt-in capability; the base does not model child sessions |
| 6 | Session resume | **supported** | `session/load`, `session/resume`, `session/list`; ids are portable across transports |
| 7 | Host-tool injection and MCP servers | **sidebanded** | `mcpServers` (stdio and http) is standard and worked; host tools must ride an HTTP MCP bridge, no dynamic-tool method |
| 8 | Structured questions | **supported** | `elicitation/create` form with `oneOf`; needs a Codex-specific parser (written) |
| 9 | Images | **supported** | Image content block accepted; model described the image |
| 10 | Interrupt behavior | **supported** | `session/cancel` then `stopReason: cancelled` in 8 ms; cancelled tool calls are never settled by the agent |

4 supported, 5 sidebanded, 1 missing.

## Per-area evidence

Fixture names are in `test/fixtures/codex-acp/`. App-server captures are summarized here and kept in
`/tmp/codex-probe-captures/app-server/` (scratch, not committed).

### 1. Permission modes, sandbox, network opt-in: sidebanded

- App-server: `thread/start {approvalPolicy, sandbox}`, `thread/settings/update {sandboxPolicy}`, approvals as server
  requests `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`. Network is
  `sandboxPolicy.networkAccess`. Observed: `networkAccess:false` gives `curl: (6) Could not resolve host`, `true` gives
  HTTP 200 (app-server `k_network_off` / `k_network_on`). The plugin's `setNetworkAccessEnabled` flips this live.
- ACP: four modes in `session/new.modes` (`read-only`, `workspace-write`, `agent` = Auto review, `agent-full-access`),
  switched with `session/set_mode` or `session/set_config_option {configId:"mode"}`. Approvals are
  `session/request_permission` with `allow_once` / `allow_always` / `reject_once` (`b_shell`, `b_edit`).
  Mapping used: `default` and `plan` to `read-only`, edit-accepting and unattended modes to `workspace-write` (sandbox
  preserved, the session answers the approvals), never `agent` or `agent-full-access`.
  The plugin's `default` = app-server `untrusted` has no ACP preset; `read-only` is the nearest.
- Network has no ACP method. Probes: `session/set_config_option` with an unknown id returns `-32602` (`handshake`); the
  advertised config options are only `model`, `reasoning_effort`, `mode`, `collaboration_mode`. The built-in modes hard-code
  `networkAccess:false` (verified in the 2.13.0 source and by `k_network_off`). `-c sandbox_workspace_write.network_access=true`
  on argv is ignored by 2.x (`k_network_on`: still DNS failure; argv is only inspected for `--version`, `login`, `cli`).
  `CODEX_CONFIG` env JSON `{"sandbox_workspace_write":{"network_access":true}}` is also ineffective for the built-in modes
  (`k_network_env`: DNS failure). **What works**: a user-defined Codex permission profile in the Codex `config.toml`
  (`default_permissions = "netdev"`, `[permissions.netdev] extends = ":workspace"`, `[permissions.netdev.network] enabled = true`)
  is offered by codex-acp as the mode `permission-profile:netdev`; selecting it gave HTTP 200 (`k_network_profile`).
  `[permissions.x]` without `default_permissions` made `session/new` fail with "failed to load workspace requirements".
- Code needed (done in the spike, `CodexAcpSession.setNetworkAccessEnabled`): select `permission-profile:agent-threads-network`
  when the user has defined it, else warn. Gap that remains: the opt-in is per-thread in the plugin but the profile is static
  user config, so the plugin cannot grant network by itself, and a user who never defines the profile silently gets no network.
- Network-approval flow (`networkApprovalContext` on a command approval, "ask before accessing the network" in the
  `workspace-write` mode description): **UNOBSERVED**. In the probe the curl simply failed to resolve, no approval was raised.

### 2. Plan vs default collaboration mode: sidebanded

- App-server: `thread/settings/update {collaborationMode:{mode:"plan",settings:{model,...}}}` or per-turn
  `turn/start.collaborationMode`; the plan is an `item/started`/`item/completed` of `type:"plan"` plus `item/plan/delta`
  (50 deltas in `c_plan`). `CodexSession` turns it into `onPlanReady` and an approve/reject card.
- ACP: not a mode. It is the config option `collaboration_mode` (`default` | `plan`), set with
  `session/set_config_option` (`c_plan`, `handshake`). The plan text arrives as ordinary `agent_message_chunk` text. The
  approval to implement arrives as `session/request_permission` with `toolCall.kind:"switch_mode"`, `title:"Implement this plan?"`,
  `rawInput.plan`, options `implement_plan` / `revise_plan`. A `plan` session update (todo list) was not emitted: **UNOBSERVED** for `update_plan`.
- Trap found: `resolveAcpPermission` lists `switch_mode` among read-only kinds and returns `allow`, so the shared
  mapper would approve "Implement this plan?" without asking. The profile overrides it (tested, mutation-checked).
- Cosmetic: the plan-review call is only ever announced by a `tool_call_update` with no kind, so the base shows a generic
  `tool` card for it (seen live in the smoke run).
- Code needed: the spike surfaces the plan as an `ExitPlanMode` permission card (works live, `codex-acp-session-smoke`).
  Real parity needs a base hook that maps `switch_mode` onto `callbacks.onPlanReady` plus the continuation turn.

### 3. Context usage, `/context`: supported

- App-server: `thread/tokenUsage/updated {total,last,modelContextWindow}`.
- ACP: `session/update usage_update {used:17008,size:258400}` after each step (`b_shell`, `j_long`).
  `acpContextUsage` already maps it; `getContextUsage()` returned `maxTokens: 258400` in the replay test.
  Both transports give only totals, so the `/context` category breakdown is equally coarse.

### 4. Usage, rate limits, compaction: missing

- Tokens (supported part): ACP `session/prompt` result carries `usage {totalTokens,inputTokens,cachedReadTokens,thoughtTokens}`
  and `_meta.quota.token_count` / `model_usage` (`a_text`). Maps to `acpTurnTokens`.
- Rate limits: app-server pushes `account/rateLimits/updated {primary.usedPercent,windowDurationMins,resetsAt,credits,rateLimitReachedType}`
  after every usage update and answers `account/rateLimits/read` and `account/usage/read`. ACP has **no equivalent on any
  recorded frame** (a test pins this: no `rateLimit`/`usedPercent`/`resetsAt` string in the fixtures). The only place the
  numbers appear is the `/status` slash command, as markdown text ("codex Weekly limit: 97% left (resets ...)", `j_compact`),
  which is not a structured channel.
- Compaction: app-server emits `contextCompaction` item and `thread/compacted`. ACP `/compact` shows up as
  `tool_call {kind:"think", title:"Compact conversation"}` then completed, nothing machine-distinguishable (`j_compact`).
  Automatic compaction was never triggered: **UNOBSERVED**.
- Workaround, not a score change: a second `codex app-server` could be spawned only to read rate limits, which defeats the point
  of the migration.

### 5. Subagent (collab-agent) cards: sidebanded

- App-server: `collabAgentToolCall` and `subAgentActivity` items on the parent thread (`i_subagent`), which `CodexSession` maps
  to task cards (`announcedSubagents`, `onTaskUpdated`).
- ACP: with `clientCapabilities.subagents: {}` the agent sent `subagent_update` (title, `capabilities.cancel`, `state` running
  then idle with `stopReason`), `session_message` (parent to child and back, final text `"a.txt contains: alpha file"`), and the
  child's own `tool_call` updates under the child session id `<parent>:subagent:<child>` (`i_subagent`). The README says ACP v2
  makes this standard; on v1 it is an opt-in extension.
- Code needed: `AcpSession` drops updates for session ids it does not own (the replay test confirms the parent turn completes and no card
  appears). A real migration needs child-session tracking hooks in the base plus mapping to `onTaskUpdated`. Cancelling a child
  via `session/cancel` on the child id: **UNOBSERVED**.

### 6. Session resume: supported

- App-server: `thread/resume {threadId, ...}` (`g_resume_2`), unknown id returns `no rollout found for thread id` as an error.
- ACP: `session/load` replays history as `user_message_chunk` / `agent_message_chunk` BEFORE the response, then answers; the
  model recalled the number (`g_resume_2_load`). `session/resume` resumes without replay (`g_resume_3_resume`). `session/list`
  worked. An unknown id is a JSON-RPC error `-32603 no rollout found` (`g_resume_4_unknown`), unlike `agy` which silently
  starts fresh; the base already falls back to `session/new` plus `resumeFallbackHistory` (tested).
- Portability: ACP session ids and Codex thread ids are the same ids over the same `CODEX_HOME`. An app-server thread loaded over
  ACP and an ACP session resumed over the app-server both remembered the number (`g_cross`, app-server `g_cross`). So the flag
  needs no thread migration, and flipping it back and forth is safe for existing threads.

### 7. Host-tool injection and MCP servers: sidebanded

- App-server: `thread/start.config.mcp_servers` for external MCP, `thread/start.dynamicTools` plus server request `item/tool/call`
  for host tools (`e_mcp`: `dynamicToolCall host_echo` answered inline by the client, no server process).
- ACP: `session/new.mcpServers` took a stdio server and an HTTP server; both received `initialize`, `tools/list`, `tools/call`
  and both calls appeared as `tool_call {kind:"execute", rawInput:{server,tool,arguments}, _meta:{is_mcp_tool_call:true}}`
  (`e_mcp`, server-side logs recorded in the capture). There is no dynamic-tool method, so host tools must go through the
  existing loopback HTTP MCP bridge (`OpenCodeHostToolsBridge`, same as Antigravity). That bridge path was NOT exercised live
  here (no real host tools registered); only external MCP servers were. MCP calls carry no `name`, so the base's
  `isBridgedHostTool` never matches; the spike overrides it (`rawInput.server`), unit-tested.
- `mcpCapabilities.acp` (MCP over the ACP connection) was advertised `true` on one run and `false` on another, never used: **UNOBSERVED**.

### 8. Structured questions: supported

- App-server: server request `item/tool/requestUserInput {questions:[{id,header,question,options,isOther,isSecret}]}`.
- ACP: `elicitation/create` with `mode:"form"`, `requestedSchema.properties.language.oneOf[{const,title,description}]`, a trailing
  "None of the above" when `_meta.codex.isOther`, and a paired `language_note` string tagged `_meta.codex.role:"user_note"`
  (`h_question`). Advertising `clientCapabilities.elicitation.form` is what makes it use this instead of chat text.
- The Antigravity parser pairs `<key>_other` and would mis-read this as two questions, so a Codex parser was written
  (`parseCodexElicitation`, `buildCodexElicitationReply`) and replayed against the fixture end to end.

### 9. Images: supported

- App-server: `turn/start.input[{type:"image",url:"data:..."}]`. ACP: `session/prompt` content block
  `{type:"image",mimeType,data}`, `promptCapabilities.image: true`. Both answered "red" for a solid-red PNG (`d_image`, app-server `d_image`).
  Image generation output items (`ImageGeneration` in the README): **UNOBSERVED**.

### 10. Interrupt: supported

- App-server: `turn/interrupt {threadId,turnId}`, then `turn/completed {status:"interrupted"}` 6 ms later.
- ACP: `session/cancel` notification, then the pending `session/prompt` resolves `stopReason:"cancelled"` 8 ms later
  (`f_cancel`, command `sleep 40` interrupted after 2.5 s). The agent never sends a terminal update for the running tool
  call, so the client must settle it; the base already does (replay test asserts exactly one `toolResult`).

## What the thin profile covers, and does not

`src/CodexAcpProfile.ts` (pure, fixture-tested) and `src/CodexAcpSession.ts` (about 90 lines of state glue) give a working
Codex thread over ACP, verified live: text turn, a real shell approval card (`Codex (ACP): Bash | echo hi > smoke.txt`, approved,
file created), and a real plan card (`Codex (ACP): ExitPlanMode`). Not covered, by design: rate-limit and account usage,
compaction notices, subagent cards, structured plan card, host-tool bridge end to end, local skills, computer-use disabling
(`CodexSession` passes `config` overrides at thread start; whether `CODEX_CONFIG` env can do the same is **UNOBSERVED**),
the `authenticate` handshake (`authMethods` are advertised; `AcpSession` never calls `authenticate`, fine while `codex login`
exists, a hard failure otherwise: **UNOBSERVED**).

## Two codex-acp lines (supply-chain risk)

- `@zed-industries/codex-acp` 0.16.0 (Rust, deprecated): handshake works. Modes `read-only` / `auto` / `full-access`, no `collaboration_mode`
  option, argv `-c key=value` is its config channel. A prompt failed on this account with
  `The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account` (stale built-in model), so nothing beyond the
  handshake could be observed. Not usable; do not target it.
- `@agentclientprotocol/codex-acp` 2.13.0 (TypeScript, maintained): everything above. Ignores argv config; config is the `CODEX_CONFIG`
  env JSON and the user's `config.toml`. Ships a 400 MB `node_modules` tree because it bundles `@openai/codex` (0.172.0) and per-platform
  binaries. It runs ITS bundled Codex unless `CODEX_PATH` is set, so the Codex version is decided by the adapter, not the user's `codex`.

## Unobserved list

Automatic compaction; `update_plan` todo list; rate-limit exhaustion; network approval prompt; image generation output; MCP-over-ACP;
child-session cancel; `_session/steering`; the host-tool HTTP bridge against real Codex; `authenticate`; computer-use config via `CODEX_CONFIG`;
`ultra` effort / proactive native agents.

## Recommendation: NO-GO for replacing `CodexSession`; keep the hidden flag

ACP buys the Codex path nothing the app-server path lacks (it is the same engine behind a translation layer) and costs real
capability today. It does let Codex reuse `AcpSession` plumbing the other ACP harnesses already share, and the spike proves a
working thread costs about 350 lines of source plus tests. So: keep `codexTransport: 'acp'` hidden and off for experiments, do not migrate users.

Revisit when ALL of these hold: (a) a rate-limit/account-usage channel exists in codex-acp (or the plugin accepts a side
`app-server` just for it); (b) per-thread network opt-in works without user-authored Codex config; (c) `AcpSession` models ACP v2 child
sessions and a plan-ready hook; (d) a supported way to pin the bundled Codex version exists.

Top risks, in order:

1. **Silent security regression on network**: the plugin's per-thread network opt-in cannot be honored without a user-authored
   permission profile. Fail-closed (offline) is the current behaviour, but the user gets only a console warning.
2. **Plan approval semantics**: `switch_mode` was auto-approved by the shared mapper; the spike blocks it, but any new
   ACP harness reusing `resolveAcpPermission` has the same trap.
3. **Feature regression users will notice**: no rate-limit meter, no compaction notice, no subagent cards, generic `tool` card for plan review.
4. **Supply chain and version skew**: two incompatible `codex-acp` lines, the maintained one a 400 MB TypeScript wrapper that bundles its own
   Codex (0.172 vs the user's 0.170 here). The user must install it; no bundling or daemon-image pin was added.
5. **Wrapper drift**: ACP method and `_meta` names are codex-acp conventions (`collaboration_mode`, `permission-profile:*`, `subagent_update`),
   pinned only by fixtures recorded from 2.13.0.

## Reproduce

```
npm i --prefix /tmp/codex-acp-spike2 @agentclientprotocol/codex-acp
node scripts/spikes/codex-transport-probe.mts --transport acp --bin /tmp/codex-acp-spike2/node_modules/.bin/codex-acp \
  --scenario all --model 'gpt-6-luna[low]' --out /tmp/codex-probe-captures/acp-2.13
node scripts/spikes/codex-transport-probe.mts --transport app-server --bin codex --scenario all --out /tmp/codex-probe-captures/app-server
# network profile scenario needs a Codex config with the netdev profile (see area 1):
node scripts/spikes/codex-transport-probe.mts --transport acp --bin ... --scenario k_network_profile \
  --codex-home /tmp/probe-scratch/codex-home-net --config-toml $'default_permissions = "netdev"\n[permissions.netdev]\nextends = ":workspace"\n[permissions.netdev.network]\nenabled = true'
```

The probe writes scrubbed `.jsonl` (home dir, emails, account ids, tokens, credit balances). The committed ACP fixtures were
additionally trimmed (streaming chunks merged, repeated command/config updates dropped).
