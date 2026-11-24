# Claude Agent vs. Antigravity (agy): parity analysis

This is the comparison that drove the refactor. The Claude Agent provider is the
reference implementation in `packages/core/src/plugin/provider/claude-agent/`.
The agy provider is a local OpenCode v2 plugin at
`~/.config/opencode/opencode-agy-agent`.

The goal is behavioral parity, not source-level identity: agy is a different
harness with a different native prompt and a JSON stream instead of an SDK.
"Identical" below means the same OpenCode-visible behavior: system prompt
contents, tool execution, permissions, step boundaries, session continuity,
titles, and cleanup.

## Side-by-side

| Concern | Claude Agent | agy provider now | Parity |
| --- | --- | --- | --- |
| Registration | Provider `claude-agent`, model catalog, integration with an external login method | Provider `agy-agent`, `agy models` catalog with effort variants, integration with an external login method | Yes |
| Authentication | Existing `claude` login; no token handling in the plugin | Existing `agy` login; no token handling in the plugin | Yes |
| Native base prompt | Claude Code's own system prompt (`preset: "claude_code"`) | Antigravity's own system prompt (the custom agent does **not** use `excludeDefaultComponents`) | Architecture yes; text differs by harness |
| OpenCode role/instructions | Appended to the Claude system prompt on every process start | Appended in the per-session custom agent Markdown body; a body change creates a new agent name and restarts the process | Yes |
| Skills | OpenCode's `skill` tool; catalog from `event.system`, full body loaded on demand | Same `skill` tool through the MCP bridge; catalog from `event.system` | Yes |
| OpenCode tools | In-process MCP server (`tools/server.ts`) exposing `request.tools`; normal, non-provider-executed tool calls | Localhost HTTP gateway plus the stdio client `src/mcp-client.mjs`; normal, non-provider-executed tool calls | Yes |
| Tool boundary | `ClaudeSession.readStep` returns `"tools"`; the OpenCode step ends and the next request carries the result | `AgyProcess.readStep` returns `"tools"`; the gateway parks agy; the next request releases the MCP call | Yes |
| Parallel tools | Pending calls keyed by tool id; the next prompt resolves all of them | Gateway batches calls for 15 ms, emits all, and resolves all from the next prompt | Yes |
| Permissions | Claude Code `permissionMode: "dontAsk"`; only `mcp__opencode__*` allowed; OpenCode executes the tool | `tools: []` removes native file/shell tools; `permissions.allow` adds `mcp(opencode-agy-tools/*)`; OpenCode executes the tool | Yes |
| Plan mode | OpenCode Plan agent's role/instructions and tool set | Same role/instructions in the agent body; no automatic `agy --mode plan`; OpenCode's tools/prompt enforce the plan | Yes |
| Native tools | Disabled (`tools: []`, `settingSources: []`, hooks off) | File/shell/edit/browser/subagent tools disabled by `tools: []`; harness tools (`call_mcp_tool`, `manage_task`, `list_resources`, permission tools) remain but are hidden from the stream | Yes for work tools; harness tools are harmless |
| Session process | One warm Claude process per OpenCode session; 5-minute idle | One warm agy process per OpenCode session; 5-minute idle | Yes |
| Conversation resume | Claude session id plus transcript checkpoints/forks | agy conversation id plus OpenCode user-message prefix; a bounded transcript checkpoint on divergence | Yes for normal turns; no native agy fork |
| Undo / fork / edited history | Forks the Claude transcript, rewrites checkpoint ids | Starts a fresh agy conversation from a bounded transcript checkpoint | Approximate: no agy fork API |
| Tool result errors/aborts | `ToolResult.convert` handles text/json/content/images and `toolError`/`toolAborted` flags | `convertToolResult` handles the same output types; reads error/abort flags from any provider options | Yes for standard outputs |
| Titles | OpenCode title agent runs through the provider; the model process generates the title | Same path. The old local title shortcut was removed. Live check saved the title "File count" | Yes |
| Compaction | Throwaway copy of the chat with the chat prompt/tools for cache reuse | One-shot `runAgyOnce` with the flattened compaction prompt; no tool bridge | Result parity; internal/cache differs |
| Generate | Provider one-shot | Provider one-shot | Yes |
| Usage | Per-step usage mapped to OpenCode | Per-response step usage on tool steps; final turn usage on the last step; cost 0 (subscription) | Approximate but consistent |
| Reasoning text | Claude summarized thinking is displayed | agy only reports thinking token counts; no reasoning text | Inherent agy limitation |
| Web search | Claude provider's native websearch path | OpenCode's `websearch` tool through the MCP bridge | Capability yes; path differs |
| Retry | Disabled so a turn is not replayed | Disabled so a turn is not replayed | Yes |
| Errors | Claude error classification | `classifyAgyFailure` (auth/quota/model/permission/exit), stderr surfaced on `ERROR` results | Yes |
| Cleanup | Session registry, idle, `session.deleted`, reaper | Same, plus agent-file removal and a 30-minute parked-turn reaper | Yes |
| Remote workspaces | Runs where the OpenCode server can spawn Claude Code | Runs where the OpenCode server can spawn agy | Same constraint |

## How the agy bridge works

1. `AgyRunner` builds a per-session custom agent at
   `~/.gemini/config/agents/opencode-agy-<session>-<body>.md`.
   - Frontmatter: `tools: []`, `mainAgent: true`, `subagent: false`.
   - Body: OpenCode host note, selected agent role, `AGENTS.md`/skill/MCP
     instruction sources, and a catalog of every `request.tools` entry with its
     JSON input schema.
   - The body hash is in the name, so an instruction/tool change generates a new
     agent and forces a process restart.
2. A stable global MCP entry `opencode-agy-tools` runs
   `src/mcp-client.mjs`. The entry contains no credentials and no gateway URL;
   each agy process inherits `OPENCODE_AGY_GATEWAY`, `OPENCODE_AGY_TOKEN`,
   `OPENCODE_AGY_SESSION`, and `OPENCODE_AGY_SERVER` from the plugin.
3. The MCP client forwards `tools/list` and `tools/call` to the plugin's
   localhost gateway. The gateway is bound to `127.0.0.1`, has a random token,
   and is authorized per request.
4. A tool call emits a normal OpenCode `tool-call` part with
   `providerExecuted: false`, closes the model step with reason `tool-calls`, and
   parks the agy process. OpenCode executes the tool with its normal permission
   machinery. The next model request contains the tool result; the gateway
   resolves the blocked MCP call and agy continues.
5. The global entry is deliberately kept across plugin shutdowns. Multiple
   OpenCode servers share it; removing it from one server would break another's
   warm session. Outside an OpenCode-spawned agy process the client has no env
   and reports an empty tool list.

## Remaining differences (and why)

1. **Native prompt text.** Claude Agent keeps Claude Code's base prompt; agy
   keeps Antigravity's. Both append OpenCode's role/instructions. Replacing
   Antigravity's prompt would require `excludeDefaultComponents: true`, which
   also discards the native harness behavior. The architecture matches; the
   harness text cannot.
2. **Reasoning text.** The agy stream exposes `thinking_tokens` but no
   summarized reasoning. OpenCode therefore shows usage only, not a thinking
   block.
3. **Native fork/history sync.** Claude Agent forks a Claude Code transcript
   and rewrites checkpoint ids. agy has no transcript fork API. Normal resume,
   tool-result continuation, and undo-as-checkpoint work; a true agy fork does
   not.
4. **Compaction internals.** Claude runs compaction on a throwaway chat copy
   with the chat's tools/prompt. agy runs a one-shot with the compaction prompt.
   The summary result is the same; cache behavior and tool use during
   compaction differ.
5. **MCP transport.** Claude uses an in-process SDK MCP server. agy uses a
   localhost HTTP gateway and a tiny stdio child. The OpenCode-visible tool
   behavior is the same; one extra process per agy process is the cost.
6. **Harness tools.** agy still offers `call_mcp_tool`, `manage_task`,
   `list_resources`, and permission tools because `tools: []` only removes the
   work tools. The agent body directs all work to the OpenCode bridge, and the
   stream hides those harness steps.
7. **Global MCP visibility.** Other agy sessions see an
   `opencode-agy-tools` server with zero tools. That is intentional and safe;
   remove the entry only if uninstalling the plugin.
8. **Usage accounting.** agy reports per-response step usage and a turn result;
   the final delta is approximated from the last step. Claude reports per-step
   SDK usage. The displayed numbers are close but not byte-identical.
9. **Image tool results.** The gateway passes MCP image content through. Image
   handling in agy's model path was not exercised as thoroughly as text.

## Verification performed

- `tsc --noEmit` clean; 17 Bun unit tests pass.
- Live private server and the user's live server:
  - `shell` tool part with `providerCall.executed: false`, first step
    `reason: "tool-calls"`, next step `COUNT=2`.
  - `skill` tool loaded `graphify`; `read` tool used.
  - Plan agent refused to write; file absent.
  - Cross-process session recall returned `PLAIN_OK`.
  - Session title saved as `File count`.
- Agent files and the global MCP entry are created and cleaned up; the entry
  survives server shutdown by design.
