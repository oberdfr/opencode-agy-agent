# Claude Agent vs. Antigravity (agy): parity analysis

The reference is OpenCode's built-in Claude Agent provider
(`packages/core/src/plugin/provider/claude-agent/`). This plugin aims for the
same OpenCode-visible behavior: system prompt contents, tool execution,
permissions, step boundaries, session continuity, titles, and cleanup.

## Side-by-side

| Concern | Claude Agent | agy provider | Parity |
| --- | --- | --- | --- |
| Registration | Provider, model catalog, integration with external login | Provider `agy-agent`, `agy models` catalog with effort variants, external login method | Yes |
| Authentication | Existing `claude` login, no token handling | Existing `agy` login, no token handling | Yes |
| Harness isolation | `settingSources: []`, `skills: []`, `tools: []`, hooks off, `strictMcpConfig` | Per-session custom agent with `excludeDefaultComponents: true`, `tools: []`: no Antigravity built-in tools, ambient skills, rules or subagents | Yes (verified: 0 Antigravity skills visible) |
| System prompt | Claude Code preset + runtime note + OpenCode role + instruction sources (minus date/environment) | Runtime note + OpenCode base prompt + OpenCode role + the same instruction sources + OpenCode's environment source | Same structure; base text differs (see below) |
| Skills | OpenCode `skill` tool, catalog from `event.system` | Same | Yes |
| OpenCode tools | In-process MCP server `opencode`, normal (non-provider-executed) tool calls | MCP server `opencode` (stdio client → shared localhost gateway), normal tool calls | Yes |
| Tool boundary | `readStep` returns `"tools"`; next request carries the result | `AgyProcess.readStep` returns `"tools"`; agy is parked; next request releases the MCP call | Yes |
| Parallel tools | Pending map, all results next request | Gateway batches calls (15 ms), resolves all next request | Yes |
| Long tool calls | `MCP_TOOL_TIMEOUT` cleared (subagents, permission prompts) | MCP entry `timeoutSeconds: 86400`, gateway timeout 24 h | Yes |
| Permissions | OpenCode executes every tool | Same; `mcp(opencode/*)` allowed in agy; nothing else can run | Yes |
| Plan mode | OpenCode Plan role + tool set | Same (no agy `--mode plan`) | Yes (verified: write refused) |
| Process registry | Process-wide registry shared by plugin instances | Process-wide gateway; each instance stops only the sessions it owns | Yes |
| Idle | 5 min; `idle()` on `session.execution.*` for parked turns | 5 min; same events arm the timer for parked turns | Yes |
| Titles / compaction / generate | Utility call: request's system messages as system prompt, no tools | Throwaway agy process with an isolated, tool-less agent whose prompt is the request's system messages | Yes |
| Retry | Disabled | Disabled | Yes |
| Continuity | Claude session id + transcript checkpoints/forks | agy conversation id + user-message prefix; native `--conversation` across model/effort switches; opaque per-turn conversation-file snapshots for undo/edit/regenerate rewind (preserves prompt cache); spillover `prepareCheckpoint` fallback on fork/directory change | Rewind & model switch yes (cache hit); fork uses checkpoint fallback |
| Provider switch (catch-up) | `sync/catch-up`: turns answered by another provider are sent once inside `<conversation-checkpoint>` before the new message, same Claude session | Same: state keeps keys of what agy has seen (its reply texts, its own tool-call ids, turns caught up before); unseen assistant/tool messages after the last user message agy received are sent once inside `<conversation-checkpoint>` in the same `--conversation`; over 48k chars the conversation is rebuilt losslessly via `prepareCheckpoint` | Yes (verified live: agy → DeepSeek with `read` → agy knew the file content and that reply; next agy turn no repeat) |
| Accounts | One `claude` login | System `agy` login plus any number of added accounts; automatic switch on quota, same conversation | Beyond Claude Agent |
| Quota in OpenChamber | Built-in Claude usage provider | `ext-agy` usage extension reading agy's own `/quota` for every account | Yes |
| Reasoning text | Summarized thinking shown | agy only reports `thinking_tokens` | No (agy limitation) |
| Cleanup | Registry, idle, `session.deleted`, reaper | Same, plus agent-file removal and a 30-min parked-turn reaper | Yes |

## How the bridge works

1. Each OpenCode session gets `~/.gemini/config/agents/opencode-agy-<session>-<hash>.md`
   (`tools: []`, `excludeDefaultComponents: true`). Its body is the system
   prompt. A prompt or tool change changes the hash and restarts the process.
2. `~/.gemini/config/mcp_config.json` has one stable entry `opencode` running
   `src/mcp-client.mjs` with an absolute `node` path, `forceAllToolsEager` and
   `timeoutSeconds: 86400`. It holds no address or secret. Each agy process the
   plugin starts gets `OPENCODE_AGY_GATEWAY/TOKEN/SESSION` in its environment;
   other agy sessions see the server with no tools.
3. The client forwards `tools/list` / `tools/call` to a localhost gateway
   (random port, random bearer token). The gateway is **one per server process**
   (`globalThis`), shared by every location's plugin instance and kept across
   hot reloads. A per-instance gateway was closed under running agy processes
   when an instance was disposed, leaving agy with no tools.
4. A call emits a normal OpenCode tool call, ends the step with `tool-calls`,
   and parks agy. OpenCode runs the tool with its own permission prompts; the
   next request releases the waiting MCP call and agy continues the same turn.
5. The prompt explains `call_mcp_tool` and carries the complete tool catalog
   (full descriptions and JSON schemas, never shortened). For a custom agent,
   agy 1.5.x exposes MCP tools only through `call_mcp_tool` and lists none of
   them; see "Native tool definitions" below. If a future agy also declares
   them as `mcp_opencode_<tool>`, both routes reach the gateway.

## Remaining differences

1. **Base prompt text.** Claude Agent keeps Claude Code's preset while turning
   off its skills and settings. agy cannot do both: its native prompt is only
   available together with ambient skills, rules and plugin MCP servers. Isolation
   matches Claude's behavior more closely, so OpenCode's own base prompt is used
   in its place. `nativePrompt: true` restores Antigravity's prompt (and its
   ambient skills).
2. **Native tool definitions.** Claude sends tools as native definitions. In
   agy 1.5.20 that is possible only without isolation. Measured with
   `agy acp --stdio` and a session MCP server:
   - default agent (no `--agent`): all tools declared natively as
     `mcp_<server>_<tool>`, `call_mcp_tool` absent; but Antigravity's own
     `read_file`, `write_file`, `edit_file`, `run_command`, `search_web`,
     subagent and swarm tools are declared too and run outside OpenCode;
   - any custom agent (with or without `excludeDefaultComponents`, with
     `mcpServers: [{name, eager: true, enabledTools: [...]}]`, on the first
     or a later turn): MCP tools only through `call_mcp_tool`, none listed;
   - `session/new` with `disableBuiltInTools` (top level or under
     `_meta.antigravity`): ignored; `permissions.deny` rules (`command(*)`,
     ...) in the settings file: ignored by `agy acp`; answering `deny` to an
     ACP permission request ends the whole turn.
   So isolation keeps the `call_mcp_tool` route and the prompt carries the
   complete catalog. It is content-addressed and stable between turns, so it
   is served from agy's prompt cache after the first turn.
3. **Reasoning text.** Not exposed by agy.
4. **Rewind, model switch, and fork.** agy's `/rewind` is an interactive TUI
   picker and `/fork` is disabled in print mode. However:
   - **Model & effort switches** resume the same `--conversation <id>` natively
     (verified across effort levels and even Gemini ↔ Claude) with no replay.
   - **Undo, edit, regenerate, and post-abort retry** restore an opaque per-turn
     snapshot of `conversations/<id>.*` (excluding `-shm`, without reading or
     modifying SQLite/protobuf internals) for the longest matching strict
     user-message prefix, then resume `--conversation <id>` with only the new
     or edited message — verified to keep ~85%+ prompt cache hit on rewind.
   - **Cross-session fork / directory change / unknown agy storage layout**
     gracefully falls back to `prepareCheckpoint()` (keeping recent turns,
     compaction summary, and the new message inline under agy's ~24k-token
     `<USER_REQUEST>` truncation limit, with the complete lossless transcript
     saved to disk).
5. **Harness tools.** `call_mcp_tool`, `list_resources`, `read_resource` and
   `manage_task` remain; they are not work tools and their steps are hidden.
6. **Usage.** Approximated from per-response step usage and the turn result.
7. **Hot reload of an old version.** A server that loaded a version before the
   shared gateway keeps its broken per-instance gateway until restarted.

## Verification

- `tsc --noEmit` clean; 26 Bun tests pass, 40 runs in a row (agent files,
  prompt structure, full tool catalog, full history replay, `/quota`
  parsing, quota-switch end to end with a stand-in `agy`, account HOME
  links, utility prompt, tool-result conversion, gateway HTTP round trip,
  shared gateway, `mcp_config.json` migration and foreign-entry refusal).
- Live: `opencode run --standalone` → OpenCode `shell` ran `echo LIVE_42`.
- Live: `ext-agy` registered in OpenChamber; `/api/quota/ext-agy` returned
  the four windows from `agy -p /quota`.
- Live: a conversation created under the real HOME was loaded and recalled
  under a different HOME that links the shared conversations directory.
- Live: a new-account sign-in starts agy's own Google sign-in with a
  `localhost` loopback redirect; cancelling removes the account HOME.
- Live, isolated mode:
  - `shell` executed by OpenCode (`providerExecuted: false`), step `tool-calls`,
    exact file content returned.
  - `HAS_AGY_SKILLS=no`; `skill` loaded `graphify`, followed by `read`.
  - Input tokens ~14.8k vs ~29.5k before isolation.
  - Plan agent refused to write; no file created.
  - Title generated through the isolated utility agent ("Test file").
  - Long-lived `opencode serve`: bridge works before and after a plugin hot
    reload; on shutdown no agy processes remain.
