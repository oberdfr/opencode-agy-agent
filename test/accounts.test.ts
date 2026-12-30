import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A stand-in for `agy`: the system sign-in and the first added account are out
// of Gemini quota, the second added account is not. Every invocation is logged
// for the assertions below.
const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs")
const match = /(acct-[a-z0-9]+)/.exec(process.env.DBUS_SESSION_BUS_ADDRESS === "disabled:" ? process.env.HOME : "")
const who = match ? match[1] : "system"
const added = who === "acct-test0002"
const args = process.argv.slice(2)
const log = (entry) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ who, home: process.env.HOME, args, ...entry }) + "\\n")
if (args[0] === "-p" && args[1] === "/quota") {
  log({ kind: "quota" })
  const gemini = added ? "100%" : "0%"
  process.stdout.write("Gemini Models\\tFive Hour Limit Remaining\\t" + gemini + "\\t2099-01-01T00:00:00Z\\n")
  process.stdout.write("Claude and GPT models\\tFive Hour Limit Remaining\\t100%\\t2099-01-01T00:00:00Z\\n")
  process.exit(0)
}
// Like agy: --agent must name a file in the config this HOME reads.
const agentAt = args.indexOf("--agent")
if (agentAt >= 0) {
  const name = args[agentAt + 1]
  if (!fs.existsSync(require("node:path").join(process.env.HOME, ".gemini", "config", "agents", name + ".md"))) {
    log({ kind: "unknown-agent", agent: name })
    process.stderr.write('error: unknown agent "' + name + '" (available: firestore-rules-author)\\n')
    process.exit(1)
  }
}
const index = args.indexOf("--conversation")
const conversation = index >= 0 ? args[index + 1] : "conv-1"
let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const text = JSON.parse(line).message.content[0].text
    log({ kind: "turn", conversation, text })
    const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
    out({ event: "init", conversation_id: conversation })
    if (!added && !args.includes("claude-system-ok")) {
      out({ event: "result", result: { conversation_id: conversation, status: "ERROR", error: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h26m1s.", usage: { input_tokens: 5 } } })
    } else {
      out({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hello from added" } })
      out({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "hello from added", usage: { input_tokens: 7, output_tokens: 3 } } })
    }
  }
})
process.stdin.on("end", () => process.exit(0))
`

let root = ""
let fake = ""
let log = ""
const saved: Record<string, string | undefined> = {}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agy-accounts-"))
  fake = join(root, "agy")
  log = join(root, "agy.log")
  await writeFile(fake, FAKE_AGY)
  await chmod(fake, 0o755)
  for (const key of ["AGY_AGENT_DATA_DIR", "ANTIGRAVITY_GEMINI_DIR", "FAKE_AGY_LOG"]) saved[key] = process.env[key]
  process.env.AGY_AGENT_DATA_DIR = join(root, "data")
  process.env.ANTIGRAVITY_GEMINI_DIR = join(root, "gemini")
  process.env.FAKE_AGY_LOG = log
  await mkdir(join(root, "data"), { recursive: true })
  await writeFile(
    join(root, "data", "accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        { id: "acct-test0001", email: "first@example.com", addedAt: 1 },
        { id: "acct-test0002", email: "second@example.com", addedAt: 2 },
      ],
    }),
  )
})

afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

async function entries(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

describe("multiple accounts", () => {
  test("an added account runs in its own HOME, linked to the shared Antigravity data", async () => {
    const core = await import("../src/accounts-core.mjs")
    const env = core.accountEnv("acct-test0001")
    expect(env.HOME).toBe(join(root, "data", "accounts", "acct-test0001", "home"))
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("disabled:")
    expect(core.accountEnv(core.SYSTEM_ACCOUNT)).toEqual({})
    expect(core.accountEnv(core.SYSTEM_ACCOUNT, { isolatedConfig: true })).toEqual({
      HOME: join(root, "data", "system-home"),
    })
    const home = await core.prepareHome("acct-test0001")
    const { readlink } = await import("node:fs/promises")
    // Isolated config: the account never loads the user's personal
    // Antigravity plugins or external MCP servers.
    expect(await readlink(join(home, ".gemini", "config"))).toBe(join(root, "data", "config"))
    await core.prepareHome("acct-test0001", { shareRealConfig: true })
    expect(await readlink(join(home, ".gemini", "config"))).toBe(join(root, "gemini", "config"))
    const system = await core.prepareSystemHome()
    expect(await readlink(join(system, ".gemini", "config"))).toBe(join(root, "data", "config"))
    expect(await readlink(join(system, ".gemini", "antigravity-cli"))).toBe(
      join(root, "gemini", "antigravity-cli"),
    )
    expect(await readlink(join(home, ".gemini", "antigravity-cli", "conversations"))).toBe(
      join(root, "gemini", "antigravity-cli", "conversations"),
    )
  })

  test("prepareSystemHome links the unified login marker only when present (and never for added accounts)", async () => {
    const core = await import("../src/accounts-core.mjs")
    const { lstat, readlink } = await import("node:fs/promises")
    const markerTarget = join(root, "gemini", "antigravity-unified-session")
    const system = core.systemHome()
    const systemMarker = join(system, ".gemini", "antigravity-unified-session")
    const added = await core.prepareHome("acct-test0001")
    const addedMarker = join(added, ".gemini", "antigravity-unified-session")

    // Missing marker: no dangling symlink created.
    await rm(markerTarget, { force: true })
    await core.prepareSystemHome()
    expect(await lstat(systemMarker).catch(() => undefined)).toBeUndefined()

    // Present marker (agy 1.6+ unified OAuth): linked in system-home, not in isolated account HOMEs.
    await writeFile(markerTarget, "")
    await core.prepareSystemHome()
    expect(await readlink(systemMarker)).toBe(markerTarget)
    await core.prepareHome("acct-test0001")
    expect(await lstat(addedMarker).catch(() => undefined)).toBeUndefined()

    // Removed marker: stale symlink is cleaned up.
    await rm(markerTarget, { force: true })
    await core.prepareSystemHome()
    expect(await lstat(systemMarker).catch(() => undefined)).toBeUndefined()
  })

  async function makeRunner(selected: string | undefined) {
    const { AgyRunner } = await import("../src/session-manager.ts")
    const { AgyToolGateway } = await import("../src/gateway.ts")
    const { SessionStore } = await import("../src/state.ts")
    const memory = new Map<string, unknown>()
    const storage = {
      get: async (key: string) => memory.get(key),
      set: async (key: string, value: unknown) => void memory.set(key, value),
      remove: async (key: string) => void memory.delete(key),
      scan: async () => ({ entries: [] }),
    }
    const gateway = new AgyToolGateway()
    await gateway.start()
    const ctx = { session: { get: async () => ({}) } } as never
    const settings = async () => ({
      binary: fake,
      idleMinutes: 1,
      timeoutMinutes: 1,
      includeHost: true,
      bridge: true,
      nodeBinary: "node",
      nativePrompt: false,
    })
    const runner = new AgyRunner(ctx, new SessionStore(storage), settings, gateway, true, async () => selected)
    return { runner, gateway }
  }

  function request(sessionID: string, events: string[]) {
    return {
      sessionID,
      model: "gemini-4-neon-high",
      prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "do the thing" }] }],
      directory: root,
      host: "",
      agentID: "build",
      base: "base",
      role: "",
      instructions: "",
      environment: "",
      plan: false,
      tools: [],
      kind: "primary" as const,
      onEvent: (event: { event: string; step_update?: { text_delta?: string } }) => {
        if (event.event === "step_update" && event.step_update?.text_delta) events.push(event.step_update.text_delta)
      },
    }
  }

  test("a quota failure moves the turn to the next account and keeps the conversation", async () => {
    const { runner, gateway } = await makeRunner("acct-test0001")
    const events: string[] = []
    try {
      const output = await runner.run(request("ses_quota", events) as never)
      expect(output.kind).toBe("result")
      expect(output.result?.status).toBe("SUCCESS")
      expect(events.join("")).toBe("hello from added")
      // Usage from the failed attempt is still reported.
      expect(output.usage.input).toBe(12)

      const turns = (await entries()).filter((entry) => entry.kind === "turn")
      // The selected account first, then the next added one; never the
      // system sign-in, which follows whatever account agy was switched to.
      expect(turns.map((entry) => entry.who)).toEqual(["acct-test0001", "acct-test0002"])
      expect(turns[1].args).toContain("--conversation")
      expect(turns[1].conversation).toBe("conv-1")
      // Nothing was shown yet, so the request is sent again with a note.
      expect(String(turns[1].text)).toContain("ran out of quota")
      expect(String(turns[1].text)).toContain("do the thing")

      const core = await import("../src/accounts-core.mjs")
      const cache = await core.readQuotaCache()
      expect(cache.active).toBe("acct-test0002")
      expect(cache.selected).toBe("acct-test0001")
      expect(core.accountAvailable(cache.accounts["acct-test0001"], "gemini-4-neon-high")).toBe(false)
      expect(core.accountAvailable(cache.accounts["acct-test0001"], "claude-opus-5-5-high")).toBe(true)
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })

  /**
   * A quota reading can be wrong or over-broad (a rate limit from one model,
   * a stale /quota answer, a generic 429). It must only steer which account is
   * tried first: once an account actually fails, every other enabled account
   * is still tried before the turn can fail.
   */
  async function markEveryAccountExhausted(): Promise<void> {
    const now = Date.now()
    const entry = {
      ok: true,
      fetchedAt: now,
      exhausted: { "Gemini Models": now + 60 * 60_000 },
      windows: [],
    }
    await writeFile(
      join(root, "data", "quota.json"),
      JSON.stringify({
        active: "acct-test0001",
        selected: "acct-test0001",
        accounts: { "acct-test0001": entry, "acct-test0002": entry },
      }),
    )
  }

  test("a stale quota cache never stops failover from trying the next account", async () => {
    await markEveryAccountExhausted()
    const before = (await entries()).length
    const { runner, gateway } = await makeRunner("acct-test0001")
    const events: string[] = []
    try {
      const output = await runner.run(request("ses_stale_cache", events) as never)
      expect(output.kind).toBe("result")
      expect(output.result?.status).toBe("SUCCESS")
      expect(events.join("")).toBe("hello from added")
      const turns = (await entries()).slice(before).filter((entry) => entry.kind === "turn")
      expect(turns.map((entry) => entry.who)).toEqual(["acct-test0001", "acct-test0002"])
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })

  test("a utility call (title/compaction) also fails over past a stale quota cache", async () => {
    await markEveryAccountExhausted()
    const before = (await entries()).length
    const { runner, gateway } = await makeRunner("acct-test0001")
    try {
      const utility = { ...request("ses_utility", []), kind: "title" as const }
      const output = await runner.run(utility as never)
      expect(output.result?.status).toBe("SUCCESS")
      const turns = (await entries()).slice(before).filter((entry) => entry.kind === "turn")
      expect(turns.map((entry) => entry.who)).toEqual(["acct-test0001", "acct-test0002"])
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })

  test("a quota error without a reset time cools down for minutes, not an hour", async () => {
    const core = await import("../src/accounts-core.mjs")
    await core.markExhausted("acct-test0001", "gemini-4-neon-high", "RESOURCE_EXHAUSTED")
    const cache = await core.readQuotaCache()
    const until = cache.accounts["acct-test0001"].exhausted["model:gemini"]
    expect(typeof until).toBe("number")
    expect(until - Date.now()).toBeLessThanOrEqual(2 * 60_000 + 1_000)
    expect(until - Date.now()).toBeGreaterThan(0)
  })

  test("the system sign-in reads the agent file the plugin wrote (no 'unknown agent')", async () => {
    const registry = join(root, "data", "accounts.json")
    const original = await readFile(registry, "utf8")
    await writeFile(registry, JSON.stringify({ ...JSON.parse(original), useSystem: true }))
    await writeFile(join(root, "data", "quota.json"), JSON.stringify({ selected: "system", accounts: {} }))
    const before = (await entries()).length
    const { runner, gateway } = await makeRunner("system")
    const events: string[] = []
    try {
      const output = await runner.run({ ...request("ses_system", events), model: "claude-system-ok" } as never)
      const log = (await entries()).slice(before)
      expect(log.filter((entry) => entry.kind === "unknown-agent")).toEqual([])
      expect(output.result?.status).toBe("SUCCESS")
      const turns = log.filter((entry) => entry.kind === "turn")
      expect(turns.map((entry) => entry.who)).toEqual(["system"])
      // The lightweight wrapper: real keyring, isolated config.
      expect(turns[0].home).toBe(join(root, "data", "system-home"))
    } finally {
      await runner.stopAll()
      await gateway.close?.()
      await writeFile(registry, original)
    }
  })

  test("an unrecognized agy failure shows agy's own reason", async () => {
    const { classifyAgyFailure } = await import("../src/agy.ts")
    const failure = classifyAgyFailure('error: unknown agent "x" (available: y)')
    expect(failure.message).toBe('Antigravity CLI failed to run: unknown agent "x" (available: y)')
  })

  test("a turn answered by another provider reaches agy as a catch-up in the same conversation", async () => {
    const { CATCH_UP_HEADER } = await import("../src/prompt.ts")
    await writeFile(join(root, "data", "quota.json"), JSON.stringify({ selected: "acct-test0002", accounts: {} }))
    const { runner, gateway } = await makeRunner("acct-test0002")
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })
    const turn = (prompt: unknown[]) => ({ ...request("ses_switch", []), prompt }) as never
    const sent = async (before: number) =>
      (await entries())
        .slice(before)
        .filter((entry) => entry.kind === "turn")
        .map((entry) => String(entry.text))
    try {
      // 1. agy answers the first message.
      let before = (await entries()).length
      const first = [user("first question")]
      expect((await runner.run(turn(first))).result?.status).toBe("SUCCESS")
      expect(await sent(before)).toEqual(["first question"])

      // 2. Another provider answers the next message and runs a tool; then
      //    the user goes back to agy.
      const foreign = [
        ...first,
        assistant("hello from added"),
        user("second question"),
        {
          role: "assistant" as const,
          content: [
            { type: "text" as const, text: "Claude reads the file." },
            { type: "tool-call" as const, toolCallId: "toolu_01", toolName: "read", input: { filePath: "a.txt" } },
          ],
        },
        {
          role: "tool" as const,
          content: [
            { type: "tool-result" as const, toolCallId: "toolu_01", toolName: "read", output: { type: "text" as const, value: "FILE-CONTENT-42" } },
          ],
        },
        assistant("Claude's final answer."),
        user("third question"),
      ]
      before = (await entries()).length
      expect((await runner.run(turn(foreign))).result?.status).toBe("SUCCESS")
      const [caught] = await sent(before)
      expect(caught.startsWith(CATCH_UP_HEADER)).toBe(true)
      for (const piece of ["second question", "Claude reads the file.", "toolu_01", "FILE-CONTENT-42", "Claude's final answer."]) {
        expect(caught).toContain(piece)
      }
      // agy's own reply and the first question are not sent again.
      expect(caught).not.toContain("hello from added")
      expect(caught).not.toContain("first question")
      expect(caught.trimEnd().endsWith("third question")).toBe(true)

      // 3. Back on agy only: a plain resume, nothing caught up twice.
      before = (await entries()).length
      const plain = [...foreign, assistant("hello from added"), user("fourth question")]
      expect((await runner.run(turn(plain))).result?.status).toBe("SUCCESS")
      expect(await sent(before)).toEqual(["fourth question"])

      // 4. A context plugin appended a message-id marker to agy's reply: agy
      //    keeps its conversation and is told the added text.
      before = (await entries()).length
      const marked = [...plain, assistant("hello from added\n\n@7@"), user("fifth question")]
      expect((await runner.run(turn(marked))).result?.status).toBe("SUCCESS")
      const texts = await sent(before)
      expect(texts).toHaveLength(1)
      expect(texts[0]).toContain("<opencode-annotations>")
      expect(texts[0]).toContain("@7@")
      expect(texts[0].trimEnd().endsWith("fifth question")).toBe(true)
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })

  test("the account selected in OpenCode is used, not the system sign-in", async () => {
    const before = (await entries()).length
    const { runner, gateway } = await makeRunner("acct-test0002")
    const events: string[] = []
    try {
      const output = await runner.run(request("ses_pinned", events) as never)
      expect(output.result?.status).toBe("SUCCESS")
      const turns = (await entries()).slice(before).filter((entry) => entry.kind === "turn")
      expect(turns.map((entry) => entry.who)).toEqual(["acct-test0002"])
      const core = await import("../src/accounts-core.mjs")
      const listed = (await core.listAccounts()).map((account) => account.id)
      expect(listed).toEqual(["acct-test0001", "acct-test0002"])
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })
})
