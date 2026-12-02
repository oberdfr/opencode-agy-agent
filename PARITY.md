# Claude Agent vs. Antigravity (agy): parity analysis

The reference is OpenCode's built-in Claude Agent provider
(`packages/core/src/plugin/provider/claude-agent/`). This plugin aims for the
same OpenCode-visible behavior: system prompt contents, tool execution,
permissions, step boundaries, session continuity, titles, and cleanup. Every
OpenCode feature and every other plugin must work with agy exactly as with
Claude Agent; the [compatibility matrix](#compatibility-matrix) lists each one
with its evidence.

## Side-by-side

| Concern | Claude Agent | agy provider | Parity |
| --- | --- | --- | --- |
| Registration | Provider, model catalog, integration with external login | Provider `agy-agent`, `agy models` catalog with effort variants, external login method | Yes |
| Authentication | Existing `claude` login, no token handling | Existing `agy` login, no token handling | Yes |
| Harness isolation | `settingSources: []`, `skills: []`, `tools: []`, hooks off, `strictMcpConfig` | Per-session custom agent with `excludeDefaultComponents: true`: no Antigravity built-in tools, ambient skills, rules or subagents | Yes |
| System prompt | Claude Code preset + runtime note + OpenCode role + instruction sources | Runtime note + OpenCode base prompt + OpenCode role + the same instruction sources + OpenCode's environment source | Same structure; base text differs (see below) |
| OpenCode tools | In-process MCP server `opencode` | MCP server `opencode` (stdio client → shared localhost gateway) | Yes |
| Tool boundary | `readStep` returns `"tools"`; next request carries the result | Same: agy is parked; next request releases the MCP call | Yes |
| Tool error / cancel flags | `context` hook flags `toolError`/`toolAborted` | Same hook (`index.ts`), the gateway answers agy's call with them | Yes |
| Long tool results | Claude sees them inline (up to OpenCode's own limits) | agy keeps an MCP result in context only up to ~10 KB; longer results are saved whole under the media directory and agy gets the start plus the path, which its scoped `read_file` pages through | Different form, same content reachable (see below) |
| Continuity | Fingerprint every prompt group; continue / catch-up / changed (fork from the last matching message, or rebuild) | Same fingerprints and decisions (`sync.ts`); branch = restore an opaque conversation snapshot taken at a turn boundary; rebuild = the session's genesis snapshot or a new conversation | Yes (snapshot granularity differs, see below) |
| Text a plugin adds to agy's reply | A change: Claude forks before it and replays the reply | Recognized as an annotation of agy's own reply (same tool calls, recorded text kept as prefix or suffix): agy keeps its conversation and gets the added text in a note | Same information in context; far cheaper (see below) |
| Provider switch | `sync/catch-up`: missed turns in `<conversation-checkpoint>` | Same text, same conversation | Yes |
| Retry | Disabled | Disabled | Yes |
| Titles / compaction / generate | Utility process with the request's system messages | Throwaway agy process with an isolated, tool-less agent | Yes |
| Idle / cleanup | 5 min idle, `idle()` for parked turns, registry, `session.deleted` | Same, plus agent-file removal and a parked-turn reaper | Yes |
| Accounts | One `claude` login | System `agy` login plus added accounts with quota failover | Beyond Claude Agent |
| Reasoning text | Summarized thinking shown | agy only reports `thinking_tokens` | No (agy limitation) |

## Continuity engine (`src/sync.ts`)

The record of a session is the list of fingerprints of every prompt group agy
has in its conversation (a submitted user input, an assistant message, a tool
message with the media OpenCode split from it), exactly as Claude Agent's
`sync/fingerprint.ts` computes them (reasoning and provider options do not
count). agy's own reply is recorded as the assistant message OpenCode stores
for it (streamed text, then the tool calls the gateway emitted); verified live:
without annotations every following turn is a plain `continue`.

On each request, `decide()` (Claude Agent's `sync/decide.ts`):

- **continue**: all recorded groups match, only user messages follow → send them;
- **catch-up**: other groups follow (another provider's turns, an aborted tool
  result) → `<conversation-checkpoint>` with them, then the user messages, same
  conversation;
- **annotation**: a recorded agy reply differs only by text added before or
  after it (DCP's `@N@` message ids, a nudge), with the same tool calls →
  treated as matching; agy gets `<opencode-annotations>` with the added text at
  the start of the next message, keeping its conversation, process and cache;
- **changed**: a recorded group was rewritten (DCP prune or compress, an edited
  or undone message, a removed nudge) → branch from the last checkpoint whose
  groups all still match and that is not between a tool call and its result:
  stop agy, put that checkpoint's conversation snapshot back, resume
  `--conversation` with everything after it (plus any annotation the snapshot
  predates);
- **fresh**: nothing matches (compaction, a fork, another directory) → the
  whole prompt into an empty conversation. A session that already had a
  conversation restarts from its **genesis snapshot** (an empty conversation
  opened once), so the conversation id and its prompt cache stay.

Delivery: up to 16k characters of unseen history ride inline with the user
message. More is sent first as history turns of at most ~46k characters (agy
truncates one message past ~24k tokens), each answered `OK` with tools
disabled; the boundary each completes gets a snapshot, so a later change does
not resend it. Beyond 8 such turns the oldest part is saved to a transcript
file the first part points at.

Snapshots are opaque copies of `conversations/<id>.*` (never parsed), keyed by
the fingerprints up to their boundary, and only those the record references are
kept (max 20 per session, plus the genesis).

## Compatibility matrix

Evidence key: **live** = run against the real agy 1.5.20 through a disposable
`opencode serve` (OpenCode 2.4.3) with every installed plugin loaded;
**test** = Bun test; **n/a** = the feature does not involve the provider.

| Feature / plugin | Status | Evidence |
| --- | --- | --- |
| OpenCode tools (`read`, `write`, `edit`, `shell`, `glob`, `grep`, `webfetch`, `websearch`) | Works | live: `read`, `shell` (PERM_OK), `todowrite`, `skill`, `subagent`, `question`, `execute`, `compress` all executed by OpenCode (`executed: false`) |
| Long tool results | **Fixed** | live: a 28 KB `read` result was invisible to agy before ("NOT SEEN"); agy inlines MCP results only up to ~10 KB (10,087 B kept, 11,011 B spilled to its own brain dir, which the read_file scope cannot reach). Now saved under the media dir; agy answered line 450 of the file correctly |
| Permission prompts (ask / approve / reject) | Works / **fixed** | live: `shell` ask → approved once → `PERM_OK`; second call rejected → next turn agy says the command did not run. The tool-error/abort flags were never set before (no `context` hook); now set like Claude Agent's |
| `question` tool | Works | live: form answered `BLUE` through the API → agy replied `BLUE` |
| Todos (`todowrite`) | Works | live: two todos created |
| Skills (`skill`) | Works | live: `graphify` loaded, reply `graphify|2` |
| Subagents (`subagent`, background) | Works | live: child session on agy, background result woke the parent, agy replied `KIWI` |
| Code mode `execute` + MCP servers (rea, playwright, browse) | Works | live: `execute` called the `browse` MCP status tool ("no browser connected") |
| Compaction | Works | live: after `/compact`, fresh conversation from the summary (genesis), recalled `A=7` |
| Titles | Works | live: "Remember the fruit MANGO" |
| DCP message-id markers on agy's replies | **Fixed** | live: `@N@` added to agy's last reply each turn → `continue` + annotation note, same conversation, cached ~10–12k tokens per turn. Before: tolerated by a regex and never shown to agy |
| DCP compress | **Fixed** | live: compress tool ran; the rewritten prompt rebuilt agy's conversation; agy's context 19,711 → 12,896 tokens |
| DCP prune (`/dcp sweep`, dedup inside compress) | **Fixed** | live: `/dcp sweep 2` → branch/rebuild; agy's context 25,885 → 12,954 tokens; agy then answered "PRUNED" for the pruned output |
| DCP nudges | Works | a nudge added to agy's reply is an annotation; added to other messages or removed later it is a change (unit tests on both paths) |
| Undo / revert | Works | live: undo of the second turn → snapshot restore, agy answered `A=7,B=NONE` |
| Edit / regenerate | Works | test: edited user message branches from the snapshot before it |
| Provider switch round trip | Works | live: agy → opencode/seaglass-alpha-free (`read notes.txt`) → agy: `catch-up` in the same conversation, reply `MANGO|hello agy live test` |
| Model / effort switch | Works | live (effort low → medium) and test: same `--conversation`, new process |
| Fork | Works (rebuild) | live: fork answered `MANGO` from a fresh conversation with the whole history |
| Abort / cancel | Works | live: interrupt mid-answer → next turn `continue` (agy owns its partial reply), reply `RESUMED` |
| Image / file attachments | Works | live: attached PNG → "Red" |
| Token usage (context-inspector, live-tps) | Works | live: per-response `tokens.input` / `cache.read` on every assistant message; agy's `result.usage` is cumulative per process, the plugin reports per-response step usage |
| Retries | Works | OpenCode's retry hook disabled, as for Claude Agent |
| Quota failover (multi-account) | Works / **fixed** | test: quota error moves the turn to the next account in the same conversation. live: injected quota error is classified, the account marked until the reset, and with no other distinct account the error surfaces as `provider.rate-limit` after one attempt (before the fix the turn was rebuilt and failed again). This machine has one distinct Google account (the added one is the same login), so a two-account live switch was not possible |
| Quota extension (`ext-agy`), opencode-quota | Works | unchanged code paths (`/quota` parsing tests) |
| opencode-remote-ssh, opencode-models-discovery, opencode-context, opencode-cmd-provider | n/a | loaded in the live server with the plugin; they do not touch the provider's prompt or tools |
| OpenChamber tools (`openchamber_render`, `_image`, `_secret`) | Works | ordinary OpenCode tools: same gateway path as the tools above (not loaded in the disposable server, which runs without OpenChamber's managed plugins) |

## Remaining differences

1. **Base prompt text.** Claude Agent keeps Claude Code's preset while turning
   off its skills and settings. agy cannot do both: its native prompt is only
   available together with ambient skills, rules and plugin MCP servers. Isolation
   matches Claude's behavior more closely, so OpenCode's own base prompt is used
   in its place. `nativePrompt: true` restores Antigravity's prompt.
2. **Native tool definitions.** In agy 1.5.20 a custom agent sees MCP tools only
   through `call_mcp_tool` (measured with `agy acp --stdio` and a session MCP
   server: the default agent declares them natively but also Antigravity's own
   file, shell, web and subagent tools, which run outside OpenCode;
   `disableBuiltInTools` and `permissions.deny` are ignored by `agy acp`;
   answering `deny` to an ACP permission request ends the whole turn). So the
   plugin keeps print mode with an isolated agent, and the prompt carries the
   complete tool catalog (content-addressed, served from the prompt cache).
   These measurements are from agy 1.5.20, the installed version; ACP was not
   re-measured in this revision.
3. **Long tool results.** agy shows the first ~6 KB and the saved file's path
   instead of the whole result; the model pages through the rest with
   `read_file` when it needs it.
4. **Branch granularity.** Claude forks at any message. agy has no fork, so a
   branch restores a snapshot taken when agy was idle: at the end of a turn, at
   a delivered history part, or the genesis. A change inside the latest turn
   replays that turn as a checkpoint. A change on a group agy produced but
   annotated (not rewritten) costs only a note.
5. **Annotations.** Claude sees the added text inline in its earlier reply;
   agy sees its reply unchanged plus a note with the added text. The model gets
   the same information (for example the `@N@` id DCP's `compress` needs).
6. **Reasoning text.** Not exposed by agy.
7. **Usage.** Approximated from per-response step usage and the turn result.

## Verification

- `npx tsc --noEmit` clean; `bun test`: 61 tests (fingerprints, decide,
  annotations, branch points, snapshot `missing` notes, history packing, the
  runner with a stateful stand-in agy for fresh / continue / catch-up /
  annotation / edit / prune / compaction / genesis / history parts / model
  switch, quota failover, gateway, long-result staging).
- Live runs: see the compatibility matrix; debug traces (`AGY_AGENT_DEBUG=1`)
  print each request's decision (`[agy-agent] sync {"kind": ..., "mismatch":
  ..., "restore": ...}`).
