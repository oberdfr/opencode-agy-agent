import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A stand-in for `agy`: the system account is out of Gemini quota, the added
// account is not. Every invocation is logged for the assertions below.
const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs")
const added = process.env.DBUS_SESSION_BUS_ADDRESS === "disabled:"
const who = added ? "added" : "system"
const args = process.argv.slice(2)
const log = (entry) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ who, home: process.env.HOME, args, ...entry }) + "\\n")
if (args[0] === "-p" && args[1] === "/quota") {
  log({ kind: "quota" })
  const gemini = added ? "100%" : "0%"
  process.stdout.write("Gemini Models\\tFive Hour Limit Remaining\\t" + gemini + "\\t2099-01-01T00:00:00Z\\n")
  process.stdout.write("Claude and GPT models\\tFive Hour Limit Remaining\\t100%\\t2099-01-01T00:00:00Z\\n")
  process.exit(0)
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
    if (!added) {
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
    JSON.stringify({ version: 1, accounts: [{ id: "acct-test0001", email: "second@example.com", addedAt: 1 }] }),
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
    const home = await core.prepareHome("acct-test0001")
    const { readlink } = await import("node:fs/promises")
    expect(await readlink(join(home, ".gemini", "config"))).toBe(join(root, "gemini", "config"))
    expect(await readlink(join(home, ".gemini", "antigravity-cli", "conversations"))).toBe(
      join(root, "gemini", "antigravity-cli", "conversations"),
    )
  })

  test("a quota failure moves the turn to the next account and keeps the conversation", async () => {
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
    const runner = new AgyRunner(ctx, new SessionStore(storage), settings, gateway, true)
    const events: string[] = []
    try {
      const output = await runner.run({
        sessionID: "ses_quota",
        model: "gemini-4-neon-high",
        prompt: [{ role: "user", content: [{ type: "text", text: "do the thing" }] }],
        directory: root,
        host: "",
        agentID: "build",
        base: "base",
        role: "",
        instructions: "",
        environment: "",
        plan: false,
        tools: [],
        kind: "primary",
        onEvent: (event) => {
          if (event.event === "step_update" && event.step_update.text_delta) events.push(event.step_update.text_delta)
        },
      })
      expect(output.kind).toBe("result")
      expect(output.result?.status).toBe("SUCCESS")
      expect(events.join("")).toBe("hello from added")
      // Usage from the failed attempt is still reported.
      expect(output.usage.input).toBe(12)

      const turns = (await entries()).filter((entry) => entry.kind === "turn")
      expect(turns.map((entry) => entry.who)).toEqual(["system", "added"])
      expect(turns[1].args).toContain("--conversation")
      expect(turns[1].conversation).toBe("conv-1")
      // Nothing was shown yet, so the request is sent again with a note.
      expect(String(turns[1].text)).toContain("ran out of quota")
      expect(String(turns[1].text)).toContain("do the thing")

      const core = await import("../src/accounts-core.mjs")
      const cache = await core.readQuotaCache()
      expect(cache.active).toBe("acct-test0001")
      expect(core.accountAvailable(cache.accounts.system, "gemini-4-neon-high")).toBe(false)
      expect(core.accountAvailable(cache.accounts.system, "claude-opus-5-5-high")).toBe(true)
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })
})
