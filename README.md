# opencode-agy-agent

Use Google Antigravity's `agy` CLI as a first-class model provider in OpenCode v2 and OpenChamber — with OpenCode's own tools, permissions, skills, and agent prompts, matching the built-in Claude Agent provider.

This plugin **spawns the real `agy` binary** and relays its `stream-json` output. It does not proxy, wrap, or impersonate Antigravity's HTTP API, does not read or rewrite OAuth tokens, and does not need an API key. Inference, login, and plan access stay inside the user's Antigravity CLI.

> **Terms of service.** Section 6 of the [Antigravity terms](https://antigravity.google/terms/) (updated 1 December 2026) forbids using Antigravity credentials such as OAuth tokens directly in third-party software and repurposing Antigravity as a raw model proxy for another agent loop. It explicitly permits *"running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party UI (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode"*. This plugin takes the permitted route: `agy` itself authenticates, runs the agent loop, and talks to Google; OpenCode only speaks to `agy`. No token is read and no model HTTP request is made. Rotating several of your own accounts to keep working when one reaches its quota is still your entitlement's grey area: use accounts you can afford to lose.

```
OpenCode / OpenChamber
        │  model request (prompt, tools, agent role, instructions)
        ▼
opencode-agy-agent
        │  stream-json                     MCP stdio
        ├──────────────▶ agy ◀──────────── mcp-client.mjs
        │                 │                      │
        │                 └── call_mcp_tool ─────┘
        │                                        │ localhost HTTP (random token)
        │                                        ▼
        │                              OpenCode tool gateway
        │                                        │
        └────────── normal OpenCode tool call ───┘
                    (OpenCode executes it, permissions included)
```

## Requirements

- OpenCode v2 (tested with 2.4.1) or OpenChamber built on it.
- `agy` installed and signed in on the same machine:

  ```bash
  agy --version
  agy models
  ```

  If `agy models` fails, run `agy` once in a terminal and complete the Google sign-in.
- `node` on `PATH` for the tiny MCP client (or set `nodeBinary`).
- The first run creates a global MCP entry in `~/.gemini/config/mcp_config.json` and a disposable custom agent per OpenCode session. See [Files it writes](#files-it-writes).

## Install

The plugin is a local OpenCode v2 plugin. Keep it next to the other local plugins, or move it anywhere and point OpenCode at the directory.

```jsonc title="~/.config/opencode/opencode.json"
{
  "plugins": [
    {
      "package": "file:///home/you/.config/opencode/opencode-agy-agent",
      "options": {}
    }
  ]
}
```

Restart the OpenCode server (or OpenChamber). A plugin edit needs a clean
server start: a hot reload can leave a warm `agy` process holding the previous
tool set and MCP configuration.

The provider is called **Antigravity (agy)**. Pick it in the model picker:

```
agy-agent/gemini-4-neon
agy-agent/gemini-4-carbon
agy-agent/gemini-4-hydrogen
agy-agent/claude-opus-5-5
agy-agent/claude-sonnet-5-5
```

Effort tiers are collapsed into variants:

```
gemini-4-neon#low
gemini-4-neon#medium
gemini-4-neon#high   (default)
gemini-4-hydrogen#xhigh
```

## What to expect

- **First turn:** a few seconds once the account is signed in. The plugin runs agy with an isolated `.gemini/config`, so personal Antigravity plugins and external MCP servers do not delay every cold start (measured on agy 1.5.20: first step ~2 s, total ~6 s, versus ~25 s with the full personal config). `nativePrompt: true` goes back to the full config and its slower starts.
- **Later turns:** the plugin keeps one `agy` process per OpenCode session. Turns reuse it, so they are much faster. After 5 idle minutes the process is stopped (a turn waiting on a tool gets its idle timer once OpenCode stops running the session); the next turn resumes the saved agy conversation.
- **New chat:** each OpenCode session gets its own agy conversation and its own custom-agent file.
- **Changed history:** every prompt group (user turn, assistant message, tool result) is fingerprinted, as in Claude Agent. When the history still extends what agy has, the same agy conversation continues; turns another provider answered are caught up in a `<conversation-checkpoint>`. When a plugin or the user rewrote earlier history (DCP prune or compress, an edit, an undo), agy branches from an opaque snapshot of its conversation taken at the last unchanged boundary and receives the rest; with no such snapshot the whole prompt goes into an empty conversation (the session's genesis snapshot, so the prompt cache stays). Text a plugin only adds to one of agy's own replies (DCP's `@N@` message ids) is delivered as a short note instead.
- **Long tool results:** agy keeps a tool result in context only up to about 10 KB. Longer OpenCode results are saved whole under the media directory; agy gets their beginning and the path and pages through the rest with its scoped `read_file`.
- **Titles:** OpenCode's title agent runs through the normal model path. A title costs one agy process, exactly as it costs one Claude process in the built-in provider.
- **Compaction / transient generation:** one-shot `agy` runs, so they never pollute the chat conversation.
- **Interrupt:** stops the agy process. The next turn resumes the saved conversation, including the partial turn.

## Tools and permissions

The plugin gives agy an isolated custom agent (`tools: []`, `excludeDefaultComponents: true`): no Antigravity built-in tools, and none of Antigravity's ambient skills, rules, or subagents, the same isolation Claude Agent applies to Claude Code. In their place it exposes **OpenCode's full tool set** through an MCP server named `opencode`.

- OpenCode executes every tool call. Its permission prompts, Plan agent restrictions, `skill` tool, `read`/`write`/`edit`, `shell`, `websearch`, `task`, `todo`, and MCP tools all apply exactly as they do for other providers.
- Tool calls are ordinary OpenCode parts (`providerExecuted: false`), not `agy_*` provider-executed parts.
- A tool call ends the current model step with reason `tool-calls`. The plugin parks agy, waits for OpenCode's tool result, releases the waiting MCP call, and continues the same agy turn. This is the same step/continuation model as Claude Agent.
- The agent's system prompt follows Claude Agent's structure: a runtime note, OpenCode's base prompt (in place of the harness preset), the selected agent role, the `AGENTS.md`/skill/MCP instruction sources, OpenCode's environment block, and how to call the OpenCode tools (`call_mcp_tool`, with a catalog of their schemas). It is written to a per-session custom agent file; an instruction or tool change creates a new agent name and restarts the process. Set `nativePrompt: true` to keep Antigravity's own prompt instead (its ambient skills come back with it).
- Title, compaction, and generate requests run in a throwaway agy process with an isolated, tool-less agent whose prompt is the request's own system messages, like Claude Agent's utility calls.
- The harness still has `call_mcp_tool`, `manage_task`, `list_resources`, and permission tools. They are not work tools; the agent prompt directs all work through the OpenCode bridge, and the stream hides those harness steps.

The plugin adds this entry to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "opencode": {
      "command": "/usr/bin/node",
      "args": ["/path/to/opencode-agy-agent/src/mcp-client.mjs"],
      "disabled": false,
      "forceAllToolsEager": true,
      "timeoutSeconds": 86400
    }
  }
}
```

It holds no address or secret; each agy process the plugin starts passes the gateway to the client through its environment. The 24-hour timeout lets subagents and permission prompts run as long as they need (Claude Agent clears its MCP timeout for the same reason). The entry is kept across plugin shutdowns because multiple OpenCode servers share it; in any other agy session the server has no tools. An entry from older versions (`opencode-agy-tools`) is migrated, and the plugin refuses to replace an `opencode` server it did not create. Remove it with `agy mcp remove opencode` if you uninstall the plugin.

The tool gateway is a localhost listener with a random token, **one per OpenCode server process**, shared by every project location's plugin instance and kept across hot reloads, so a reload never cuts a running agy process off from its tools.

### Files it writes

| Path | Purpose | Cleanup |
| --- | --- | --- |
| `~/.local/share/opencode-agy-agent/config/mcp_config.json` | Stable `opencode` MCP entry in the plugin's isolated Antigravity config. A one-time backup of the user's file is written as `mcp_config.json.agy-agent-backup` when that config is used instead. | Kept by design; remove manually on uninstall. |
| `~/.local/share/opencode-agy-agent/config/agents/opencode-agy-*.md` | Per-session custom agent (system prompt and tool catalog); short-lived `opencode-agy-util-*` agents for titles/compaction. Mode `0600`, marker inside the file. | Removed on `session.deleted`/session end; stale marked files older than 24h are removed on startup. |
| `~/.local/share/opencode-agy-agent/accounts.json`, `quota.json` | Added accounts (id, email) and the last quota reading per account. No secrets. | `agy-accounts remove <id>`. |
| `~/.local/share/opencode-agy-agent/accounts/<id>/home` | HOME of an added account; agy keeps that account's sign-in here. Links conversations, brain and settings to the shared Antigravity data and `.gemini/config` to the isolated config above. | Removed with the account. |
| `~/.local/share/opencode-agy-agent/snapshots/<session>/<conversation>/<key>/` | Opaque copies of agy's `conversations/<id>.*` files at turn boundaries (branch points). Never parsed. | Only the ones the session's record still references are kept (max 20 plus the genesis); removed with the session; 30-day prune. |
| `/tmp/opencode/agy-agent/<session>/` (`AGY_AGENT_MEDIA_DIR`) | Attached images/files, long tool results (`tool-<id>.txt`) and saved transcripts that agy's scoped `read_file` may open. | Temporary directory. |

With `nativePrompt: true` the plugin uses the user's real `~/.gemini/config` instead (and with it the personal plugins and external MCP servers, which slows cold starts). The same two rows then move under `~/.gemini/config/`.

No OAuth tokens or credentials are copied, read or written by the plugin.

## Multiple accounts and quota

The account selected in OpenCode/OpenChamber (Settings → Providers → Antigravity accounts) is used first. If it runs out of quota for the selected model, the turn continues on the next account that has quota, **in the same agy conversation**, without an error in OpenCode. Only when no account has been added is the system sign-in of `agy`/the Antigravity app used.

Add an account:

- **OpenChamber / OpenCode:** connect the *Antigravity (agy)* integration and choose **Add another Antigravity account**. A Google sign-in opens; agy completes it on this machine. Removing that connection removes the account.
- **Terminal:** `node bin/agy-accounts.mjs add` (also `list`, `remove <id>`, `disable <id>`, `enable <id>`, `use <id>`).

How it works, and why it survives agy updates:

- Each added account runs agy with its own `HOME` and with the D-Bus session bus disabled, so agy cannot see the shared system keyring and stores that account's sign-in in its own file storage. agy runs the sign-in itself (`agy acp` → `authenticate`, Google's loopback redirect); the plugin only shows the URL. It relies only on documented behavior: HOME, the keyring fallback, `agy acp`, and `agy -p /quota`.
- The account HOME links conversations, brain and settings to the shared Antigravity data, so `--conversation <id>` resumes the same conversation under another account. Its `.gemini/config` points at the plugin's isolated config, so adding an account never changes the user's personal Antigravity setup.
- Quota comes from agy's read-only `/quota` command (one record per line: group, window, remaining %, reset time), read per account at most every 10 minutes while you work, and after a quota error.
- On `Individual quota reached` (or any quota / rate-limit error) the account is marked out of quota for that model group (Gemini, or Claude/GPT) until the reset time in the error, and the next account takes the turn. If nothing was shown yet, the request is sent again with a short note; otherwise agy is told to continue where it stopped.
- Cached quota only chooses which account to try first. Once an account actually fails, **every other enabled account is tried before the turn can fail**, even if an earlier reading or a different model had marked it exhausted. A quota error without an explicit reset time cools that account down for two minutes, not an hour, so a broad or stale mark can never lock a healthy account out.

### Quota in OpenChamber

`openchamber-extension/` is an OpenChamber usage extension (`ext-agy`). Its windows are the **current** account's limits (5-hour and weekly, Gemini and Claude/GPT), which is what the sidebar shows. Every other account is reported as a "model" entry (`<email> · Gemini 5h`, or `<email> · Needs Google verification`), so all accounts appear in **Settings → Usage → Antigravity CLI**; there you can also toggle individual entries into the sidebar. The sidebar shows only selected models, so set a selection for `ext-agy` once (for example `"usageSelectedModels": {"ext-agy": ["current-account-only"]}` via `PUT /api/config/settings`, keeping the other providers' entries) or toggle the entries off in Settings. An added account that is the same Google account as the system sign-in is ignored, and the system account is labelled with its email. Install it once from **Settings → Extensions → install from path** (choose that folder) and allow its `service` capability, or:

```bash
curl -X POST -H 'content-type: application/json' --data "{\"path\":\"$PWD/openchamber-extension\"}" http://127.0.0.1:<openchamber-port>/api/guests
curl -X PUT -H 'content-type: application/json' --data '{"granted":["service"]}' http://127.0.0.1:<openchamber-port>/api/guests/agy/capabilities
```

## Configuration

Settings can live in the provider block or in the plugin entry's `options`. Provider settings win when both are set.

```jsonc title="~/.config/opencode/opencode.json"
{
  "plugins": [
    {
      "package": "file:///home/you/.config/opencode/opencode-agy-agent",
      "options": {
        "bridge": true
      }
    }
  ],
  "providers": {
    "agy-agent": {
      "settings": {
        "binary": "/usr/bin/agy",
        "nodeBinary": "node",
        "idleMinutes": 5,
        "timeoutMinutes": 30,
        "permissions": {
          "deny": ["command(sudo)", "write_file(.git/)"],
          "ask": ["command(*)"]
        }
      }
    }
  }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `binary` | `AGY_BIN` or `agy` | Path to the Antigravity CLI. |
| `nodeBinary` | `AGY_AGENT_NODE` or `node` | Runtime used for the MCP client. |
| `bridge` | `true` | Use the OpenCode custom agent + MCP tool bridge. Set `false` for the legacy native-tools mode (no OpenCode tool execution). |
| `nativePrompt` | `false` | Keep Antigravity's own prompt and the user's real `~/.gemini/config` (ambient skills/rules plus personal plugins and MCP servers) instead of the isolated OpenCode prompt/config. |
| `mode` | agy's own default | `plan`, `accept-edits`, or `auto`. This is agy's own mode; OpenCode Plan is enforced by the OpenCode agent/tool set. |
| `permissions` | none | agy `permissions` object (`allow`, `ask`, `deny`) passed as `--settings`. The bridge adds `mcp(opencode/*)` to `allow`. |
| `settings` | none | Arbitrary `settings.json` keys passed with `--settings`. |
| `agent` | none | Antigravity custom agent, used only when `bridge` is `false`. In bridge mode the per-session OpenCode agent file wins. |
| `idleMinutes` | `5` | Minutes before an idle agy process is stopped. |
| `timeoutMinutes` | `30` | Maximum wall time for one turn before it is killed. |
| `startupTimeoutSeconds` | `45` | How long a freshly spawned agy process may take to emit its first event before the turn fails clearly. |
| `includeHost` | `true` | Include OpenCode's agent role and project instructions in the custom-agent prompt. |

Environment overrides: `AGY_BIN`, `AGY_AGENT_NODE`, `AGY_AGENT_IDLE_MINUTES`, `AGY_AGENT_TIMEOUT_MINUTES`, `AGY_AGENT_STARTUP_TIMEOUT_SECONDS`, `AGY_AGENT_DEBUG=1` (agent-file/gateway/outcome traces), `AGY_AGENT_MEDIA_DIR` (where attached images are written; default `/tmp/opencode/agy-agent`).

## How it works

1. `setup` registers the `agy-agent` provider and its model catalog, plus the `agy-agent` integration (`/connect` shows "Run `agy` in a terminal and sign in").
2. `agy models` is discovered and cached for 24 hours; the built-in list is a fallback.
3. `setup` starts a localhost-only tool gateway with a random per-process token and ensures the stable `opencode` MCP entry.
4. Each OpenCode session gets one long-lived `agy --input-format stream-json --output-format stream-json` process. A turn is written as one user event; `init`, `step_update`, and `result` NDJSON events are parsed.
5. Text deltas become normal AI SDK text parts. Tool steps from the harness are hidden; real OpenCode tool calls come from the MCP gateway with normal tool parts.
6. A tool call parks the turn (`readStep` returns `"tools"`). The next model request resolves the pending MCP calls from the tool results in the prompt and continues the same agy process.
7. The OpenCode session ↔ agy conversation mapping, the fingerprints of every prompt group agy has (with the snapshots that can restore it at a boundary) and the last usage are stored in plugin storage. `src/sync.ts` decides continue / catch-up / changed / fresh exactly like Claude Agent's `sync/decide.ts`; see [PARITY.md](./PARITY.md#continuity-engine-srcsyncts).
8. On `session.deleted`, the agy process is stopped, the session agent file is removed, and the mapping is deleted. A reaper backs up missed events and stops turns parked on a missing tool result after 30 minutes.

No HTTP proxy is created. The gateway carries only local tool calls between the plugin and its own agy processes; model inference stays in `agy`.

## Feature parity with Claude Agent

See [`PARITY.md`](./PARITY.md) for the full comparison. Short version:

| Feature | Claude Agent | agy-agent |
| --- | --- | --- |
| Runs the local CLI | yes | yes |
| Uses the existing login | yes | yes |
| Harness isolation (no ambient skills/rules) + OpenCode role/instructions | yes | yes (OpenCode base prompt replaces the harness preset) |
| OpenCode executes tools | yes | yes, through the MCP bridge |
| OpenCode permission prompts | yes | yes |
| Skills (full body loaded on demand) | yes | yes |
| Plan agent restrictions | yes | yes |
| Session continuity (fingerprints, catch-up, branch on changed history) | yes | yes; branches restore conversation snapshots |
| Context plugins (DCP prune / compress / markers) | yes | yes; pruned or compressed context leaves agy's conversation, markers arrive as notes |
| Tool-call step boundaries | yes | yes |
| Titles / compaction | model calls | model calls; compaction is one-shot |
| Reasoning text | yes | no — `agy` reports reasoning tokens only |
| Native transcript fork | yes | no agy fork API; snapshot branch, or rebuild from the prompt |
| Usage / context / cost | yes | usage yes; cost shown as 0 (plan-covered) |
| Web search | provider | OpenCode's `websearch` tool through the bridge |
| Proxy / API impersonation | no | no |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Antigravity CLI was not found` | Install `agy` or set `binary` / `AGY_BIN`. |
| `Antigravity CLI is not signed in` | Run `agy` in a terminal and sign in. |
| `Antigravity CLI is out of quota` | Wait for the limit to reset or pick another model. |
| First turn is slow | Expected: agy warms a conversation in 20–30s. Later turns reuse the process. |
| Every turn is slow | The process may be dying between turns, or `idleMinutes` is too low. Check the OpenCode server log. |
| `unknown agent "opencode-agy-…"` | The per-session agent file was removed. Restart the turn; the plugin rewrites it. Check `~/.gemini/config/agents/` and the server log. |
| Tools never run / turn hangs | Check `AGY_AGENT_DEBUG=1` output. The MCP entry must exist; `node` must be on `PATH`; `mcp(opencode/*)` must be allowed. The gateway releases a call after 24 hours. |
| `opencode` appears in an interactive `agy` session | Expected: it has no tools outside OpenCode. Remove it with `agy mcp remove opencode` if you uninstall the plugin. |
| After editing the plugin, the model sees only `manage_task` or old tools | Restart the server. A warm agy process keeps the tool/MCP configuration from its startup; a hot reload can leave it behind. |
| Model missing from the picker | `opencode reload`, then check `opencode models \| grep agy-agent`. |
| `agy` needs a different working directory | Sessions run in the OpenCode project location; use OpenCode's worktree/session feature to change it. |

## Development

```bash
cd ~/.config/opencode/opencode-agy-agent
npm install
npm run typecheck
npm test          # 61 tests: sync engine, runner continuity, accounts, gateway, snapshots
```

Live smoke test:

```bash
agy models
bun -e '
  import { AgyProcess } from "./src/agy.ts"
  const p = new AgyProcess({ cwd: "/tmp", model: "gemini-4-neon-low" })
  const r = await p.turn("Reply with exactly: ok", { timeoutMs: 120000 })
  console.log(r.status, r.response)
  await p.stop()
'
```

Full bridge smoke test in a scratch directory:

```bash
opencode run --standalone --model 'agy-agent/gemini-4-neon#low' --auto \
  'Use the shell tool to count the files here, then reply COUNT=<number>.'
```

## License

MIT
