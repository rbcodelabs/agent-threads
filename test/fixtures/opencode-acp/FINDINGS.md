# opencode acp (v2.0.32) wire findings

Recorded with `node scripts/probe-opencode-acp.mts all` against a sandboxed cwd/XDG dirs. Live model: `vercel/openai/gpt-4.1-mini` (subagent row: `vercel/anthropic/claude-haiku-4.5`). Fixtures are raw wire dumps or named response bundles (paths and user name scrubbed).

Classes: SUPPORTED (native ACP), SIDEBANDED (needs `_meta`, config file, extension), MISSING.

| # | Capability | Class | Evidence |
|---|---|---|---|
| 1 | Permission modes | SIDEBANDED | `session/new` returns only `{sessionId, configOptions}` (no `modes`/`models`). Only `build` and `plan` exist. Default `build` asks nothing (0 `request_permission`). Asking needs `permission:{edit:"ask",bash:"ask"}` in project `opencode.json` or XDG config (env `OPENCODE_PERMISSION` ignored). Options: once/always/reject. `reject` ends the turn with `stopReason:"cancelled"`. |
| 2 | Plan vs default | SUPPORTED | `session/set_mode {modeId:"plan"}` -> `{}`, no `current_mode_update`; state shows in `config_option_update`. `session/set_model` is -32601; use `session/set_config_option configId:"model"`. Plan mode blocks writes; no exit-plan handshake. |
| 3 | Context usage | SUPPORTED (no breakdown) | `usage_update {used,size,cost}` at turn end. `/context` is not a command. |
| 4 | Usage / rate limit / compaction | SUPPORTED via `_meta` | Prompt result `usage{input,output,total,cachedRead/Write}`. 429/503 retry: `session_info_update` `_meta["opencode/retry"]{attempt,nextRetryAt,error}`, retries indefinitely. Compaction: `/compact` command, `_meta["opencode/compaction"]{status,reason}`. |
| 5 | Subagents | SUPPORTED via `_meta` | `subagent` tool (kind think); child updates arrive on parent sessionId with `_meta["opencode/child-session"]{id,parentID,depth,title}`, toolCallId `<child>:<id>`. |
| 6 | Session resume | SUPPORTED | `loadSession:true`, caps list/resume/fork/close/delete. `session/load` replays user/agent chunks. Unknown id => -32602 "session not found". |
| 7 | Host tools + MCP | SUPPORTED http/stdio; MISSING sse + native host-tool injection | `mcpCapabilities {http:true,sse:false}`. Loopback streamable-HTTP server connected and tool called. MCP calls surface as generic `execute`/kind `other` with no tool name. **`OpenCodeHostTools.ts` cannot be removed** (still the only injection path and owns approval); only the legacy HTTP-transport usage in `OpenCodeSession.ts` could go if ACP replaces it. |
| 8 | Structured questions | SUPPORTED | Needs `clientCapabilities.elicitation.form`; agent sends `elicitation/create` form with `q0` oneOf; reply `{action:"accept",content:{q0:"..."}}`. |
| 9 | Images | SUPPORTED | `promptCapabilities.image:true`; PNG block answered correctly. |
| 10 | Interrupt | SUPPORTED | `session/cancel` => `cancelled` in ~9ms; a trailing chunk may arrive; agent sends `$/cancel_request` during pending permission; session reusable. |

Unverified: auto-compaction, session/close, session/delete, session/fork, deny permission config, reasoning chunks.
