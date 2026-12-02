import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgyToolGateway } from "../src/gateway.ts"
import { AgyRunner } from "../src/session-manager.ts"
import { ConversationSnapshots, cleanupConversationFiles, prefixHash } from "../src/snapshots.ts"
import { SessionStore } from "../src/state.ts"

const tempDirs: string[] = []

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("ConversationSnapshots", () => {
  test("captures opaque conversation files (skipping -shm/.lock) and restores longest strict prefix", async () => {
    const root = await makeTemp("agy-snap-")
    const convDir = join(root, "conversations")
    const snapDir = join(root, "snapshots")
    const snaps = new ConversationSnapshots(snapDir)

    await writeFile(join(root, "placeholder"), "")
    await import("node:fs/promises").then((fs) => fs.mkdir(convDir, { recursive: true }))

    const cid = "conv-abc-123"
    await writeFile(join(convDir, `${cid}.db`), "state-turn-1")
    await writeFile(join(convDir, `${cid}.db-wal`), "wal-turn-1")
    await writeFile(join(convDir, `${cid}.db-shm`), "shm-transient")
    await writeFile(join(convDir, `${cid}.db.lock`), "lock")
    await writeFile(join(convDir, "other-conv.db"), "untouched")

    expect(await snaps.capture("ses_1", cid, ["U1"], convDir)).toBe(true)

    // Advance conversation to Turn 2
    await writeFile(join(convDir, `${cid}.db`), "state-turn-2")
    await writeFile(join(convDir, `${cid}.db-wal`), "wal-turn-2")
    await writeFile(join(convDir, `${cid}.db-shm`), "shm-turn-2")
    expect(await snaps.capture("ses_1", cid, ["U1", "U2"], convDir)).toBe(true)

    // Advance to Turn 3 (unsaved or diverged)
    await writeFile(join(convDir, `${cid}.db`), "state-turn-3")
    await writeFile(join(convDir, `${cid}.db-wal`), "wal-turn-3")

    // Undo Turn 3 -> send U3' : should restore Turn 2 snapshot
    const r2 = await snaps.restorePrefix("ses_1", cid, ["U1", "U2", "U3_alt"], convDir)
    expect(r2).toEqual({ prefixLength: 2 })
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-2")
    expect(await readFile(join(convDir, `${cid}.db-wal`), "utf8")).toBe("wal-turn-2")
    // Transient -shm and .lock were removed and not copied back
    const filesAfter = await readdir(convDir)
    expect(filesAfter).not.toContain(`${cid}.db-shm`)
    expect(filesAfter).not.toContain(`${cid}.db.lock`)
    expect(await readFile(join(convDir, "other-conv.db"), "utf8")).toBe("untouched")

    // Undo back to Turn 1 -> send U2' : should restore Turn 1 snapshot
    const r1 = await snaps.restorePrefix("ses_1", cid, ["U1", "U2_alt"], convDir)
    expect(r1).toEqual({ prefixLength: 1 })
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-1")
    expect(await readFile(join(convDir, `${cid}.db-wal`), "utf8")).toBe("wal-turn-1")

    // Repeated rewind to Turn 1 again still works (snapshots are immutable)
    await writeFile(join(convDir, `${cid}.db`), "state-branch-b")
    const r1Again = await snaps.restorePrefix("ses_1", cid, ["U1", "U2_alt2"], convDir)
    expect(r1Again).toEqual({ prefixLength: 1 })
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-1")

    // Regenerate Turn 2 ([U1, U2] again): restores strict prefix [U1]
    const regen = await snaps.restorePrefix("ses_1", cid, ["U1", "U2"], convDir)
    expect(regen).toEqual({ prefixLength: 1 })
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-1")

    // Distinct branch hashes do not collide
    expect(prefixHash(["U1", "U2"])).not.toBe(prefixHash(["U1", "U2_alt"]))

    // Unrelated prefix (e.g. after compaction) returns undefined without touching disk
    await writeFile(join(convDir, `${cid}.db`), "live-current")
    expect(await snaps.restorePrefix("ses_1", cid, ["<checkpoint>", "U4"], convDir)).toBeUndefined()
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("live-current")

    // Cleanup removes the session snapshots
    await snaps.removeSession("ses_1")
    expect(await snaps.restorePrefix("ses_1", cid, ["U1", "U2_alt"], convDir)).toBeUndefined()
  })

  test("enforces maxPerSession cap and returns false/undefined when agy storage is absent", async () => {
    const root = await makeTemp("agy-snap-cap-")
    const convDir = join(root, "conversations")
    const snapDir = join(root, "snapshots")
    const snaps = new ConversationSnapshots(snapDir, 2)

    expect(await snaps.capture("ses_cap", "conv-1", ["U1"], convDir)).toBe(false)

    await import("node:fs/promises").then((fs) => fs.mkdir(convDir, { recursive: true }))
    await writeFile(join(convDir, "conv-1.db"), "v1")
    await snaps.capture("ses_cap", "conv-1", ["U1"], convDir)
    await new Promise((r) => setTimeout(r, 15))
    await writeFile(join(convDir, "conv-1.db"), "v2")
    await snaps.capture("ses_cap", "conv-1", ["U1", "U2"], convDir)
    await new Promise((r) => setTimeout(r, 15))
    await writeFile(join(convDir, "conv-1.db"), "v3")
    await snaps.capture("ses_cap", "conv-1", ["U1", "U2", "U3"], convDir)

    // Oldest snapshot ([U1]) was pruned; [U1, U2] and [U1, U2, U3] remain.
    expect(await snaps.restorePrefix("ses_cap", "conv-1", ["U1", "alt"], convDir)).toBeUndefined()
    expect(await snaps.restorePrefix("ses_cap", "conv-1", ["U1", "U2", "alt"], convDir)).toEqual({ prefixLength: 2 })
  })
})

describe("AgyRunner rewind, model switch, and checkpoint fallback", () => {
  function memStore() {
    const map = new Map<string, unknown>()
    return new SessionStore({
      get: async (k) => map.get(k),
      set: async (k, v) => {
        map.set(k, v)
      },
      remove: async (k) => {
        map.delete(k)
      },
      scan: async () => ({ entries: [] }),
    })
  }

  async function makeFakeAgy(root: string, convDir: string, logPath: string): Promise<string> {
    const bin = join(root, "fake-agy.mjs")
    const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const model = flag("--model") ?? "unknown"
const requestedConv = flag("--conversation")
const convDir = ${JSON.stringify(convDir)}
const logPath = ${JSON.stringify(logPath)}
mkdirSync(convDir, { recursive: true })

let cid = requestedConv ?? ("conv-" + process.pid + "-" + Math.random().toString(16).slice(2, 8))
const dbPath = join(convDir, cid + ".db")
let history = existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, "utf8")) : []

const rl = createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const text = msg?.message?.content?.[0]?.text ?? ""
  appendFileSync(logPath, JSON.stringify({ pid: process.pid, model, requestedConv, cid, text, historyBefore: [...history] }) + "\\n")

  if (requestedConv && text.includes("TRIGGER_RESUME_ERROR")) {
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { conversation_id: cid, status: "ERROR", error: "trajectory corrupt", usage: { input_tokens: 1, output_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 } }
    }) + "\\n")
    return
  }

  if (history.length > 0 && text.includes("TRIGGER_BAD_SIGNATURE")) {
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { conversation_id: cid, status: "ERROR", error: "messages.2.content.0: Invalid \`signature\` in \`thinking\` block", usage: { input_tokens: 1, output_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 } }
    }) + "\\n")
    return
  }

  history.push(text)
  writeFileSync(dbPath, JSON.stringify(history))
  const reply = "model=" + model + " hist=" + history.join("|")
  process.stdout.write(JSON.stringify({
    event: "step_update",
    conversation_id: cid,
    step_update: { text_delta: reply, usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: requestedConv ? 90 : 0, thinking_tokens: 0 } }
  }) + "\\n")
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "SUCCESS", response: reply, usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: requestedConv ? 90 : 0, thinking_tokens: 0 } }
  }) + "\\n")
})
`
    await writeFile(bin, script, "utf8")
    await chmod(bin, 0o755)
    return bin
  }

  // OpenCode's history holds the replies agy actually streamed.
  const replies = new Map<string, string>()

  function makePrompt(userTexts: string[]) {
    const out: Array<{ role: "user" | "assistant"; content: Array<{ type: "text"; text: string }> }> = []
    for (let i = 0; i < userTexts.length; i++) {
      out.push({ role: "user", content: [{ type: "text", text: userTexts[i] }] })
      if (i < userTexts.length - 1) {
        const reply = replies.get(userTexts.slice(0, i + 1).join("|")) ?? `reply-${i + 1}`
        out.push({ role: "assistant", content: [{ type: "text", text: reply }] })
      }
    }
    return out
  }

  test("rewinds via opaque snapshot on undo/regenerate, resumes natively on model switch, and falls back to checkpoint on error", async () => {
    const root = await makeTemp("agy-runner-rewind-")
    const convDir = join(root, "conversations")
    const snapDir = join(root, "snapshots")
    const logPath = join(root, "turns.jsonl")
    const fakeBin = await makeFakeAgy(root, convDir, logPath)

    const gateway = new AgyToolGateway()
    await gateway.start()
    const runner = new AgyRunner(
      { location: { directory: root }, session: { get: async () => ({}) } } as never,
      memStore(),
      async () => ({
        binary: fakeBin,
        timeoutMinutes: 1,
        idleMinutes: 5,
        includeHost: false,
        nativePrompt: false,
      }),
      gateway,
      true,
      async () => undefined,
      new ConversationSnapshots(snapDir),
      () => convDir,
    )

    const runTurn = async (users: string[], model = "gemini-4-neon-high") => {
      let text = ""
      const out = await runner.run({
        sessionID: "ses_rw",
        model,
        prompt: makePrompt(users) as never,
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
        onEvent: (ev) => {
          if (ev.event === "step_update" && ev.step_update.text_delta) text += ev.step_update.text_delta
        },
      })
      replies.set(users.join("|"), text)
      return { out, text }
    }

    try {
      // Turn 1
      const t1 = await runTurn(["ALPHA"])
      expect(t1.text).toBe("model=gemini-4-neon-high hist=ALPHA")
      const cid = t1.out.conversationID!
      expect(cid).toBeTruthy()

      // Turn 2 (normal warm continuation)
      const t2 = await runTurn(["ALPHA", "BETA"])
      expect(t2.text).toBe("model=gemini-4-neon-high hist=ALPHA|BETA")
      expect(t2.out.conversationID).toBe(cid)

      // Turn 2b: Undo Turn 2 and send GAMMA -> should rewind snapshot to Turn 1, keep same cid, send ONLY GAMMA
      const t2b = await runTurn(["ALPHA", "GAMMA"])
      expect(t2b.text).toBe("model=gemini-4-neon-high hist=ALPHA|GAMMA")
      expect(t2b.out.conversationID).toBe(cid)

      // Turn 3: Switch model (Gemini -> Claude) on same conversation -> NO checkpoint replay, keeps same cid!
      const t3 = await runTurn(["ALPHA", "GAMMA", "DELTA"], "claude-sonnet-5-5-high")
      expect(t3.text).toBe("model=claude-sonnet-5-5-high hist=ALPHA|GAMMA|DELTA")
      expect(t3.out.conversationID).toBe(cid)

      // Turn 3b: Regenerate Turn 3 (same users array [ALPHA, GAMMA, DELTA]) -> rewinds to Turn 2b snapshot!
      const t3b = await runTurn(["ALPHA", "GAMMA", "DELTA"], "claude-sonnet-5-5-high")
      expect(t3b.text).toBe("model=claude-sonnet-5-5-high hist=ALPHA|GAMMA|DELTA")
      expect(t3b.out.conversationID).toBe(cid)

      // Turn 4: Speculative resume error -> automatically falls back to fresh conversation with checkpoint!
      const t4 = await runTurn(["ALPHA", "GAMMA", "TRIGGER_RESUME_ERROR"], "claude-sonnet-5-5-high")
      expect(t4.out.result?.status).toBe("SUCCESS")
      expect(t4.out.conversationID).not.toBe(cid)
      expect(t4.text).toContain("<conversation_history>")
      expect(t4.text).toContain("TRIGGER_RESUME_ERROR")

      // Inspect exact invocations logged by fake-agy
      const calls = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))

      // Call 0: T1 fresh
      expect(calls[0].requestedConv).toBeUndefined()
      expect(calls[0].text).toBe("ALPHA")
      // Call 1: T2 warm same pid
      expect(calls[1].pid).toBe(calls[0].pid)
      expect(calls[1].text).toBe("BETA")
      // Call 2: T2b rewind -> fresh process, SAME cid, restored history ["ALPHA"], text ONLY "GAMMA"
      expect(calls[2].pid).not.toBe(calls[1].pid)
      expect(calls[2].requestedConv).toBe(cid)
      expect(calls[2].historyBefore).toEqual(["ALPHA"])
      expect(calls[2].text).toBe("GAMMA")
      // Call 3: T3 model switch -> fresh process, SAME cid, history ["ALPHA", "GAMMA"], text ONLY "DELTA"
      expect(calls[3].requestedConv).toBe(cid)
      expect(calls[3].model).toBe("claude-sonnet-5-5-high")
      expect(calls[3].historyBefore).toEqual(["ALPHA", "GAMMA"])
      expect(calls[3].text).toBe("DELTA")
      // Call 4: T3b regenerate -> restored history ["ALPHA", "GAMMA"], text ONLY "DELTA"
      expect(calls[4].requestedConv).toBe(cid)
      expect(calls[4].historyBefore).toEqual(["ALPHA", "GAMMA"])
      expect(calls[4].text).toBe("DELTA")
      // Call 5: T4 attempted rewind -> errored; Call 6: automatic fresh checkpoint fallback!
      expect(calls[5].requestedConv).toBe(cid)
      expect(calls[6].requestedConv).toBeUndefined()
      expect(calls[6].text).toContain("<conversation_history>")
      expect(calls[6].text).toContain("TRIGGER_RESUME_ERROR")

      // Turn 5: Normal warm turn hits INVALID_THINKING_SIGNATURE -> auto-recovers on a fresh conversation!
      const cidBeforeCorrupt = t4.out.conversationID!
      const t5 = await runTurn(
        ["ALPHA", "GAMMA", "TRIGGER_RESUME_ERROR", "TRIGGER_BAD_SIGNATURE"],
        "claude-sonnet-5-5-high",
      )
      expect(t5.out.result?.status).toBe("SUCCESS")
      expect(t5.out.conversationID).not.toBe(cidBeforeCorrupt)
      expect(t5.text).toContain("<conversation_history>")
      expect(t5.text).toContain("TRIGGER_BAD_SIGNATURE")

      // Utility runOnce() cleans up its throwaway conversation files on disk.
      const utilOut = await runner.run({
        sessionID: "ses_rw",
        model: "gemini-4-neon-high",
        prompt: [{ role: "user", content: [{ type: "text", text: "Generate title" }] }] as never,
        directory: root,
        host: "",
        agentID: "build",
        base: "",
        role: "",
        instructions: "",
        environment: "",
        plan: false,
        tools: [],
        kind: "utility",
        onEvent: () => {},
      })
      expect(utilOut.conversationID).toBeTruthy()
      const remaining = await readdir(convDir)
      expect(remaining).not.toContain(`${utilOut.conversationID}.db`)

      // Direct cleanupConversationFiles removes db + brain + annotations
      const cliDir = join(root, "cli-clean")
      const cleanConv = join(cliDir, "conversations")
      const cleanBrain = join(cliDir, "brain", "conv-99")
      const cleanAnn = join(cliDir, "annotations")
      await import("node:fs/promises").then(async (fs) => {
        await fs.mkdir(cleanConv, { recursive: true })
        await fs.mkdir(cleanBrain, { recursive: true })
        await fs.mkdir(cleanAnn, { recursive: true })
      })
      await writeFile(join(cleanConv, "conv-99.db"), "x")
      await writeFile(join(cleanConv, "conv-99.db-wal"), "x")
      await writeFile(join(cleanBrain, "step.txt"), "x")
      await writeFile(join(cleanAnn, "conv-99.pbtxt"), "x")
      await cleanupConversationFiles("conv-99", cleanConv)
      expect(await readdir(cleanConv)).toEqual([])
      expect(await readdir(join(cliDir, "brain"))).toEqual([])
      expect(await readdir(cleanAnn)).toEqual([])
    } finally {
      await runner.stopAll()
      await gateway.close?.()
    }
  })
})
