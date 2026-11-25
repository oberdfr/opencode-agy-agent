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
| Continuity | Claude session id + transcript checkpoints/forks | agy conversation id + user-message prefix; bounded transcript checkpoint on divergence | Normal turns yes; no native fork |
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
5. The prompt always explains `call_mcp_tool` and lists the tools with their
   schemas. agy sometimes also registers the tools natively as
   `mcp_opencode_<tool>` (eager loading races server startup, so it cannot be
   relied on); both routes reach the gateway.

## Remaining differences

1. **Base prompt text.** Claude Agent keeps Claude Code's preset while turning
   off its skills and settings. agy cannot do both: its native prompt is only
   available together with ambient skills, rules and plugin MCP servers. Isolation
   matches Claude's behavior more closely, so OpenCode's own base prompt is used
   in its place. `nativePrompt: true` restores Antigravity's prompt (and its
   ambient skills).
2. **Tool catalog in the prompt.** Claude sends tools as native definitions.
   agy's eager registration is unreliable, so the catalog is also in the prompt.
   Token cost is similar to sending tool schemas.
3. **Reasoning text.** Not exposed by agy.
4. **Native fork.** No agy transcript fork API; edited/undone history starts a
   fresh agy conversation from a bounded checkpoint.
5. **Harness tools.** `call_mcp_tool`, `list_resources`, `read_resource` and
   `manage_task` remain; they are not work tools and their steps are hidden.
6. **Usage.** Approximated from per-response step usage and the turn result.
7. **Hot reload of an old version.** A server that loaded a version before the
   shared gateway keeps its broken per-instance gateway until restarted.

## Verification

- `tsc --noEmit` clean; 21 Bun tests pass (agent files, prompt structure,
  utility prompt, tool-result conversion, gateway HTTP round trip, shared
  gateway, `mcp_config.json` migration and foreign-entry refusal).
- Live, isolated mode:
  - `shell` executed by OpenCode (`providerExecuted: false`), step `tool-calls`,
    exact file content returned.
  - `HAS_AGY_SKILLS=no`; `skill` loaded `graphify`, followed by `read`.
  - Input tokens ~14.8k vs ~29.5k before isolation.
  - Plan agent refused to write; no file created.
  - Title generated through the isolated utility agent ("Test file").
  - Long-lived `opencode serve`: bridge works before and after a plugin hot
    reload; on shutdown no agy processes remain.
