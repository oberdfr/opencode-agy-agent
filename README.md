# opencode-agy-agent

Use Google Antigravity's `agy` CLI as a first-class model provider in OpenCode v2 and OpenChamber.

This plugin **spawns the real `agy` binary** and relays its `stream-json` output. It does not proxy, wrap, or impersonate Antigravity's HTTP API, does not read or rewrite OAuth tokens, and does not need an API key. Inference, login, tools, and permissions all stay inside the user's Antigravity CLI, just as the built-in Claude Agent provider keeps them inside `claude`.

```
OpenCode / OpenChamber
        │  model request
        ▼
opencode-agy-agent  ──stdio stream-json──▶  agy (your login, your plan)
        │  text + provider-executed tool parts
        ▼
OpenCode session history
```

## Requirements

- OpenCode v2 (tested with 2.4.1) or OpenChamber built on it.
- `agy` installed and signed in on the same machine:

  ```bash
  agy --version
  agy models
  ```

  If `agy models` fails, run `agy` once in a terminal and complete the Google sign-in.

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

Reload OpenCode or restart the server:

```bash
opencode reload
# or restart OpenCode / OpenChamber
```

The provider is called **Antigravity (agy)**. Pick it in the model picker:

```
agy-agent/gemini-3.8-flash
agy-agent/gemini-4-hydrogen
agy-agent/claude-sonnet-4-6
agy-agent/claude-opus-4-6-thinking
agy-agent/gpt-oss-120b-medium
```

Effort tiers are collapsed into variants:

```
agy-agent/gemini-3.8-flash#low
agy-agent/gemini-3.8-flash#medium
agy-agent/gemini-3.8-flash#high   (default)
agy-agent/gemini-4-hydrogen#xhigh
```

## What to expect

- **First turn:** roughly 20–30 seconds while `agy` warms up its conversation.
- **Later turns:** the plugin keeps one `agy` process per OpenCode session. Turns reuse it, so they are much faster. After 10 idle minutes the process is stopped; the next turn resumes the saved agy conversation.
- **New chat:** each OpenCode session gets its own agy conversation.
- **Edited / undone history:** if the OpenCode history no longer extends what agy has seen, the plugin starts a fresh agy conversation and seeds it with a bounded checkpoint of the transcript.
- **Titles:** generated locally from the first prompt. No agy process is spent on titles.
- **Compaction / transient generation:** one-shot `agy` runs, so they never pollute the chat conversation.
- **Interrupt:** stops the agy process. The next turn resumes the saved conversation, including the partial turn.

## Tools and permissions — the one real gap

`agy` runs its own tools: `run_command`, `view_file`, `write_to_file`, `replace_file_content`, and the rest. It has **no host tool-call passthrough**, so OpenCode cannot substitute its own tools or enforce OpenCode's permission prompts.

The plugin surfaces agy's tool activity as **provider-executed tool parts** named `agy_*`, for example:

```
agy_run_command   { CommandLine: "ls -la" }
agy_write_file    { Path: "/project/file.ts", ... }
```

They appear in the OpenCode transcript with their input and output, but they are marked as already executed by the provider. OpenCode does not run them, and its permission system does not see them.

Control agy with its own permission model instead:

- `mode`: `plan`, `accept-edits`, or `auto` (see below).
- `permissions`: agy's `allow` / `ask` / `deny` rules, passed with `--settings`.
- OpenCode's **Plan** agent maps to `agy --mode plan`, which blocks writes and state-changing commands.

There is no `--dangerously-skip-permissions` by default. The provider runs agy in the OpenCode session directory, so agy can edit the project. Use a worktree or `mode: "plan"` when you want a read-only run.

## Configuration

Settings can live in the provider block or in the plugin entry's `options`. Provider settings win when both are set.

```jsonc title="~/.config/opencode/opencode.json"
{
  "plugins": [
    {
      "package": "file:///home/you/.config/opencode/opencode-agy-agent",
      "options": {
        "mode": "auto"
      }
    }
  ],
  "providers": {
    "agy-agent": {
      "settings": {
        "binary": "/usr/bin/agy",
        "mode": "auto",
        "permissions": {
          "deny": ["command(sudo)", "write_file(.git/)"],
          "ask": ["command(*)"]
        },
        "idleMinutes": 10,
        "timeoutMinutes": 30
      }
    }
  }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `binary` | `AGY_BIN` or `agy` | Path to the Antigravity CLI. |
| `mode` | agy's own default | `plan` (read-only), `accept-edits` (edits auto-approved, commands still handled by agy), or `auto`. |
| `permissions` | none | agy `permissions` object (`allow`, `ask`, `deny`) passed as `--settings`. |
| `settings` | none | Arbitrary `settings.json` keys passed with `--settings`. |
| `agent` | none | Antigravity custom agent, passed as `--agent`. |
| `idleMinutes` | `10` | Minutes before an idle agy process is stopped. |
| `timeoutMinutes` | `30` | Maximum wall time for one turn before it is killed. |
| `includeHost` | `true` | Send OpenCode's agent role and project instructions on a new conversation. |

Environment overrides: `AGY_BIN`, `AGY_AGENT_IDLE_MINUTES`, `AGY_AGENT_TIMEOUT_MINUTES`, `AGY_AGENT_DEBUG=1` (raw stream logging), `AGY_AGENT_MEDIA_DIR` (where attached images are written; default `/tmp/opencode/agy-agent`).

## How it works

1. `setup` registers the `agy-agent` provider and its model catalog, plus the `agy-agent` integration (`/connect` shows "Run `agy` in a terminal and sign in").
2. `agy models` is discovered and cached for 24 hours; the built-in list is a fallback.
3. Each OpenCode session gets one long-lived `agy --input-format stream-json --output-format stream-json` process. The plugin writes one user event per turn and reads `init`, `step_update`, and `result` NDJSON events.
4. Text deltas become normal AI SDK text parts. Tool steps become provider-executed tool calls/results. Usage is converted from agy's cumulative counters into per-turn deltas.
5. The OpenCode session ↔ agy conversation mapping is stored in plugin storage. Prefix matching decides whether to continue the same conversation or start a fresh one with a checkpoint.
6. On `session.deleted`, the agy process is stopped and the mapping is removed.

No HTTP proxy is created. The only network traffic is `agy`'s own.

## Feature parity with Claude Agent

| Feature | Claude Agent | agy-agent |
| --- | --- | --- |
| Runs the local CLI | yes | yes |
| Uses the existing login | yes | yes |
| Model discovery | from Claude | from `agy models` |
| Effort variants | yes | yes |
| Streaming text | yes | yes |
| Reasoning text | yes | no — `agy` reports reasoning tokens only |
| Tool activity in the transcript | OpenCode tools | agy tools, provider-executed |
| OpenCode executes tools | yes | no (agy has no passthrough) |
| OpenCode permission prompts | yes | no |
| Session continuity | yes | yes |
| Switching models mid-session | yes | starts a new agy conversation |
| Usage / context / cost | yes | usage yes; cost shown as 0 (plan-covered) |
| Titles / compaction | model calls | local title; one-shot compaction |
| Web search provider | yes | not yet |
| Proxy / API impersonation | no | no |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Antigravity CLI was not found` | Install `agy` or set `binary` / `AGY_BIN`. |
| `Antigravity CLI is not signed in` | Run `agy` in a terminal and sign in. |
| `Antigravity CLI is out of quota` | Wait for the limit to reset or pick another model. |
| First turn is slow | Expected: agy warms a conversation in 20–30s. Later turns reuse the process. |
| Every turn is slow | The process may be dying between turns, or `idleMinutes` is too low. Check the OpenCode server log. |
| Model missing from the picker | `opencode reload`, then check `opencode models \| grep agy-agent`. |
| `agy` needs a different working directory | Sessions run in the OpenCode project location; use OpenCode's worktree/session feature to change it. |

## Development

```bash
cd ~/.config/opencode/opencode-agy-agent
npm install
npm run typecheck
npm test          # unit tests; no agy process
```

Live smoke test:

```bash
agy models
bun -e '
  import { AgyProcess } from "./src/agy.ts"
  const p = new AgyProcess({ cwd: "/tmp", model: "gemini-3.8-flash-low" })
  const r = await p.turn("Reply with exactly: ok", { timeoutMs: 120000 })
  console.log(r.status, r.response)
  await p.stop()
'
```

## License

MIT
