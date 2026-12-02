import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AgyToolGateway } from "../src/gateway.ts"
import { CATCH_UP_HEADER } from "../src/prompt.ts"
import { AgyRunner, CONSOLIDATE_CHARS, packHistory } from "../src/session-manager.ts"
import { ConversationSnapshots } from "../src/snapshots.ts"
import { SessionStore } from "../src/state.ts"
import { branchPoint, buildHistory, decide, groups, replyHash, snapKey } from "../src/sync.ts"

type Message = LanguageModelV3Prompt[number]
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const call = (id: string, name: string, input: unknown, text = ""): Message => ({
  role: "assistant",
  content: [
    ...(text ? [{ type: "text" as const, text }] : []),
    { type: "tool-call" as const, toolCallId: id, toolName: name, input },
  ],
})
const result = (id: string, name: string, value: string): Message => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "text", value } }],
})
const prompt = (...messages: Message[]) => [{ role: "system", content: "sys" }, ...messages] as LanguageModelV3Prompt

describe("fingerprints (Claude Agent's sync/fingerprint)", () => {
  test("consecutive user messages are one group; tool media joins its tool group; system and reasoning do not count", () => {
    const media: Message = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: "aGVsbG8=" },
      ],
    }
    const list = groups(prompt(user("a"), user("b"), call("t1", "read", { p: 1 }), result("t1", "read", "x"), media, assistant("done")))
    expect(list.map((group) => group.role)).toEqual(["user", "assistant", "tool", "assistant"])
    expect(list[0]).toMatchObject({ start: 1, end: 3 })
    expect(list[2]).toMatchObject({ start: 4, end: 6 })
    const withReasoning = groups(
      prompt(user("a"), { role: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "done" }] }),
    )
    expect(withReasoning[1].hash).toBe(groups(prompt(user("a"), assistant("done")))[1].hash)
  })

  test("agy's reply fingerprint equals the assistant message OpenCode stores for it", () => {
    const stored = groups(prompt(call("opencode-agy-1", "shell", { command: "ls" }, "Listing.")))[0]
    expect(replyHash("Listing.", [{ id: "opencode-agy-1", name: "shell", input: '{"command":"ls"}' }])).toBe(stored.hash)
    expect(replyHash("plain", [])).toBe(groups(prompt(assistant("plain")))[0].hash)
    // A message-id marker appended by a context plugin is a change.
    expect(replyHash("plain", [])).not.toBe(groups(prompt(assistant("plain\n@7@")))[0].hash)
  })
})

describe("decide (Claude Agent's sync/decide)", () => {
  const base = [user("u1"), assistant("r1")]
  const record = { history: buildHistory({ prompt: prompt(...base) }) }

  test("fresh without a record, or when nothing matches", () => {
    expect(decide(prompt(user("u1")))).toEqual({ kind: "fresh", start: 0 })
    expect(decide(prompt(user("summary"), user("u9")), record)).toEqual({ kind: "fresh", start: 0 })
  })

  test("continue with only new user messages; catch-up when other groups follow", () => {
    expect(decide(prompt(...base, user("u2")), record)).toEqual({ kind: "continue", start: 3, matched: 2 })
    expect(decide(prompt(...base, user("u2"), assistant("other model"), user("u3")), record)).toMatchObject({
      kind: "catch-up",
      start: 3,
    })
  })

  test("changed when a recorded group was rewritten (edit, prune, compress, marker)", () => {
    expect(decide(prompt(user("u1"), assistant("r1\n@2@"), user("u2")), record)).toEqual({ kind: "changed", start: 0, matched: 1 })
    expect(decide(prompt(user("u1 edited")), record)).toEqual({ kind: "fresh", start: 0 })
  })

  test("after an interruption agy owns its partial reply", () => {
    const interrupted = { history: buildHistory({ prompt: prompt(user("u1")) }), interrupted: true }
    expect(decide(prompt(user("u1"), assistant("partial copy"), user("u2")), interrupted)).toEqual({
      kind: "continue",
      start: 3,
      matched: 2,
    })
    expect(decide(prompt(user("u1"), assistant("partial copy")), interrupted).kind).toBe("changed")
  })

  test("branch points keep matching groups only, never split a tool call from its result, never the final user group", () => {
    const messages = [user("u1"), assistant("r1"), user("u2"), call("t", "read", {}), result("t", "read", "x"), assistant("r2")]
    const list = groups(prompt(...messages))
    const history = list.map((group, index) => ({ hash: group.hash, snap: `s${index}` }))
    // The tool result was pruned: branch at r1 (index 1) or u2 (2)... u2 is followed by the call, so the last balanced snapshot before the change is u2's.
    const pruned = prompt(user("u1"), assistant("r1"), user("u2"), call("t", "read", {}), result("t", "read", "[pruned]"), assistant("r2"))
    expect(branchPoint(pruned, { history })).toMatchObject({ snap: "s2", start: 4 })
    // Index 3 (the call) is never a branch point: its result is pending there.
    const edited = prompt(...messages.slice(0, 4), result("t", "read", "x"), assistant("r2 edited"))
    expect(branchPoint(edited, { history })?.snap).toBe("s4")
    expect(branchPoint(prompt(user("u1")), { history })).toBeUndefined()
  })

  test("text a plugin added to agy's own reply is an annotation; any other change is not", async () => {
    const { annotation } = await import("../src/sync.ts")
    const own = { hash: replyHash("Done.", [{ id: "c1", name: "read", input: "{}" }])!, text: "Done." }
    const check = (message: Message) => annotation(prompt(message), groups(prompt(message))[0], own, 4)
    expect(check(call("c1", "read", {}, "Done.\n@3@"))?.note).toContain(JSON.stringify("\n@3@"))
    expect(check(call("c1", "read", {}, "[note] Done."))?.note).toContain("starts with")
    expect(check(call("c1", "read", {}, "Done, edited."))).toBeUndefined()
    expect(check(call("c1", "read", { other: 1 }, "Done.\n@3@"))).toBeUndefined()
    // Only agy's own replies (with recorded text) can be annotated.
    expect(annotation(prompt(assistant("x @1@")), groups(prompt(assistant("x @1@")))[0], { hash: "h" }, 0)).toBeUndefined()
  })

  test("decide continues with a note when only agy's reply was annotated", () => {
    const history = buildHistory({ prompt: prompt(user("u1")), reply: { hash: replyHash("r1", [])!, text: "r1" } })
    const decision = decide(prompt(user("u1"), assistant("r1\n@2@"), user("u2")), { history })
    expect(decision).toMatchObject({ kind: "continue", start: 3, matched: 2 })
    expect(decision.kind === "continue" && decision.notes?.[0].index).toBe(1)
  })

  test("a snapshot taken before an annotation remembers it as missing", () => {
    const first = buildHistory({
      prompt: prompt(user("u1")),
      reply: { hash: replyHash("r1", [])!, text: "r1" },
    })
    first[1] = { ...first[1], snap: "s1" }
    const next = prompt(user("u1"), assistant("r1 @2@"), user("u2"))
    const decision = decide(next, { history: first })
    const notes = new Map(decision.kind === "continue" ? decision.notes!.map((note) => [note.index, note]) : [])
    const after = buildHistory({ prompt: next, previous: first, notes })
    expect(after[1]).toMatchObject({ snap: "s1", text: "r1 @2@" })
    expect(after[1].missing?.[0]).toContain("@2@")
    const point = branchPoint(prompt(user("u1"), assistant("r1 @2@"), user("u2 edited")), { history: after })
    expect(point).toMatchObject({ snap: "s1", start: 3 })
    expect(point?.notes[0]).toContain("@2@")
  })

  test("buildHistory keeps a snapshot only while every group up to it is unchanged", () => {
    const first = buildHistory({ prompt: prompt(user("u1"), assistant("r1"), user("u2")), snaps: new Map([[1, "s1"], [2, "s2"]]) })
    expect(first.map((item) => item.snap)).toEqual([undefined, "s1", "s2"])
    const next = buildHistory({ prompt: prompt(user("u1"), assistant("r1 @2@"), user("u2")), previous: first })
    expect(next.map((item) => item.snap)).toEqual([undefined, undefined, undefined])
    expect(snapKey("c", first.slice(0, 2))).not.toBe(snapKey("c", next.slice(0, 2)))
  })

  test("long history is packed into parts at group boundaries", () => {
    const parts = packHistory(
      [
        { text: "a".repeat(40), index: 3 },
        { text: "b".repeat(40), index: 4 },
        { text: "c".repeat(130), index: 5 },
      ],
      100,
    )
    expect(parts.map((part) => part.through)).toEqual([4, -1, 5])
    expect(parts.flatMap((part) => part.turns).join("")).toBe("a".repeat(40) + "b".repeat(40) + "c".repeat(130))
  })
})

// ------------------------------------------------------------ runner
//
// A stand-in agy whose "conversation file" is the list of messages it
// received, so every test can check what agy actually has in context.

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const dir = process.env.FAKE_CONV_DIR
fs.mkdirSync(dir, { recursive: true })
const requested = flag("--conversation")
const cid = requested ?? "conv-" + process.pid + "-" + Math.random().toString(16).slice(2, 8)
const file = path.join(dir, cid + ".db")
let history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : []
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
    const reply = text.includes("Reply with exactly: OK") ? "OK" : "R" + (history.length + 1)
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, cid, requested, text, before: history.length }) + "\\n")
    history.push({ user: text, reply })
    fs.writeFileSync(file, JSON.stringify(history))
    const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
    out({ event: "init", conversation_id: cid })
    out({ event: "step_update", step_update: { step_type: "agent_response", text_delta: reply, usage: { input_tokens: 10 * (history.length + 1), output_tokens: 1 } } })
    out({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: reply, usage: { input_tokens: 10 * (history.length + 1), output_tokens: 1 } } })
  }
})
process.stdin.on("end", () => process.exit(0))
`

describe("AgyRunner continuity", () => {
  let root = ""
  let convDir = ""
  let logPath = ""
  let runner: AgyRunner
  let gateway: AgyToolGateway
  const saved: Record<string, string | undefined> = {}

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "agy-sync-"))
    convDir = join(root, "conversations")
    logPath = join(root, "turns.jsonl")
    const bin = join(root, "agy")
    await writeFile(bin, FAKE)
    await chmod(bin, 0o755)
    for (const key of ["FAKE_CONV_DIR", "FAKE_LOG", "AGY_AGENT_DATA_DIR", "ANTIGRAVITY_GEMINI_DIR", "AGY_AGENT_MEDIA_DIR"]) {
      saved[key] = process.env[key]
    }
    process.env.FAKE_CONV_DIR = convDir
    process.env.FAKE_LOG = logPath
    process.env.AGY_AGENT_DATA_DIR = join(root, "data")
    process.env.ANTIGRAVITY_GEMINI_DIR = join(root, "gemini")
    process.env.AGY_AGENT_MEDIA_DIR = join(root, "media")
    await mkdir(join(root, "data"), { recursive: true })
    await writeFile(join(root, "data", "accounts.json"), JSON.stringify({ version: 1, accounts: [] }))
    const memory = new Map<string, unknown>()
    const store = new SessionStore({
      get: async (key) => memory.get(key),
      set: async (key, value) => void memory.set(key, value),
      remove: async (key) => void memory.delete(key),
      scan: async () => ({ entries: [] }),
    })
    gateway = new AgyToolGateway()
    await gateway.start()
    const settings = async () => ({
      binary: bin,
      idleMinutes: 1,
      timeoutMinutes: 1,
      includeHost: true,
      bridge: true,
      nodeBinary: "node",
      nativePrompt: false,
    })
    runner = new AgyRunner(
      { session: { get: async () => ({}) } } as never,
      store,
      settings,
      gateway,
      true,
      async () => undefined,
      new ConversationSnapshots(join(root, "snapshots")),
      () => convDir,
    )
  })

  afterAll(async () => {
    await runner.stopAll()
    await gateway.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  async function log(): Promise<Array<{ pid: number; cid: string; requested?: string; text: string; before: number }>> {
    try {
      return (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }

  /** Run one request; returns the reply text and the agy turns it caused. */
  async function run(sessionID: string, messages: Message[], model = "gemini-4-neon-high") {
    const before = (await log()).length
    let reply = ""
    const output = await runner.run({
      sessionID,
      model,
      prompt: prompt(...messages),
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
        if (event.event === "step_update" && event.step_update.text_delta) reply += event.step_update.text_delta
      },
    })
    expect(output.result?.status).toBe("SUCCESS")
    const turns = (await log()).slice(before)
    return { reply, turns, conversation: output.conversationID! }
  }

  async function conversation(cid: string): Promise<Array<{ user: string; reply: string }>> {
    return JSON.parse(await readFile(join(convDir, `${cid}.db`), "utf8"))
  }

  test("fresh, continue, catch-up, marker change, edit, prune, compaction", async () => {
    // 1. Fresh conversation.
    const t1 = await run("ses_a", [user("U1")])
    expect(t1.turns.map((turn) => turn.text)).toEqual(["U1"])
    const cid = t1.conversation

    // 2. Continue: only the new user message, same process, same conversation.
    let history: Message[] = [user("U1"), assistant(t1.reply), user("U2")]
    const t2 = await run("ses_a", history)
    expect(t2.turns.map((turn) => turn.text)).toEqual(["U2"])
    expect(t2.turns[0].pid).toBe(t1.turns[0].pid)
    expect(t2.conversation).toBe(cid)

    // 3. Another provider answered a turn with a tool: one catch-up turn in the same conversation.
    history = [
      ...history,
      assistant(t2.reply),
      user("U3"),
      call("toolu_1", "read", { filePath: "a.txt" }, "Other model reads."),
      result("toolu_1", "read", "FILE-CONTENT-42"),
      assistant("Other model's answer."),
      user("U4"),
    ]
    const t3 = await run("ses_a", history)
    expect(t3.turns).toHaveLength(1)
    const caught = t3.turns[0].text
    expect(caught.startsWith(CATCH_UP_HEADER)).toBe(true)
    for (const piece of ["U3", "Other model reads.", "toolu_1", "FILE-CONTENT-42", "Other model's answer."]) expect(caught).toContain(piece)
    expect(caught).not.toContain("U1")
    expect(caught).not.toContain(t2.reply)
    expect(caught.trimEnd().endsWith("U4")).toBe(true)
    expect(t3.conversation).toBe(cid)
    expect((await conversation(cid)).map((turn) => turn.user)).toEqual(["U1", "U2", caught])

    // 4. A context plugin annotates agy's last reply (a message-id marker).
    //    Only text was added to agy's own reply, so agy keeps its
    //    conversation and process and is told the added text.
    history = [...history, assistant(`${t3.reply}\n@9@`), user("U5")]
    const t4 = await run("ses_a", history)
    expect(t4.turns).toHaveLength(1)
    expect(t4.turns[0].pid).toBe(t3.turns[0].pid)
    expect(t4.turns[0].text).toContain("<opencode-annotations>")
    expect(t4.turns[0].text).toContain(JSON.stringify("\n@9@"))
    expect(t4.turns[0].text.trimEnd().endsWith("U5")).toBe(true)
    expect(t4.turns[0].text).not.toContain("FILE-CONTENT-42")
    expect(await conversation(cid)).toHaveLength(4)

    // 5. Edit the last user message: branch from the snapshot after turn 3.
    //    That snapshot predates the annotation, so it is sent again.
    const edited = [...history.slice(0, -1), user("U5 edited")]
    const t5 = await run("ses_a", edited)
    expect(t5.turns).toHaveLength(1)
    expect(t5.turns[0].text).toContain("U5 edited")
    expect(t5.turns[0].text).toContain(JSON.stringify("\n@9@"))
    expect(await conversation(cid)).toHaveLength(4)
    expect((await conversation(cid)).map((turn) => turn.user).at(-1)).toContain("U5 edited")
    expect((await conversation(cid)).some((turn) => turn.user.trimEnd().endsWith("\nU5"))).toBe(false)

    // 6. A plugin pruned the old tool output: agy branches before it and
    //    receives the pruned version; the original output leaves its context.
    const pruned = edited.map((message) =>
      message.role === "tool" ? result("toolu_1", "read", "[Output removed to save context]") : message,
    )
    const t6 = await run("ses_a", [...pruned, assistant(t5.reply), user("U6")])
    expect(t6.turns).toHaveLength(1)
    const afterPrune = await conversation(cid)
    expect(JSON.stringify(afterPrune)).not.toContain("FILE-CONTENT-42")
    expect(JSON.stringify(afterPrune)).toContain("[Output removed to save context]")
    expect(afterPrune.map((turn) => turn.user).slice(0, 2)).toEqual(["U1", "U2"])

    // 7. Compaction replaced the history with a summary: an empty
    //    conversation opened by a genesis part, then the whole prompt; the
    //    old conversation is removed.
    const compacted = [user("<summary>everything so far</summary>"), user("U7")]
    const t7 = await run("ses_a", compacted)
    expect(t7.conversation).not.toBe(cid)
    expect(t7.turns.map((turn) => turn.text.includes("Reply with exactly: OK"))).toEqual([true, false])
    expect(await readdir(convDir)).not.toContain(`${cid}.db`)

    // 8. The next rewrite with no branch point restarts from the genesis
    //    snapshot: same conversation id (prompt cache kept), no genesis turn.
    const t8 = await run("ses_a", [user("<summary>shorter</summary>"), user("U8")])
    expect(t8.conversation).toBe(t7.conversation)
    expect(t8.turns).toHaveLength(1)
    expect(t8.turns[0].requested).toBe(t7.conversation)
    const reopened = await conversation(t8.conversation)
    expect(reopened.map((turn) => turn.reply)).toEqual(["OK", "R2"])
    expect(reopened[1].user).toContain("U8")
  })

  test("a long catch-up is delivered in history parts that become branch points", async () => {
    const t1 = await run("ses_b", [user("B1")])
    const big = "x".repeat(CONSOLIDATE_CHARS)
    const foreign: Message[] = [
      user("B1"),
      assistant(t1.reply),
      user("B2"),
      call("toolu_big", "read", { filePath: "big.txt" }),
      result("toolu_big", "read", big),
      assistant("Other model summarised the big file."),
      user("B3"),
    ]
    const t2 = await run("ses_b", foreign)
    // One history part (answered OK) and the request itself.
    expect(t2.turns.map((turn) => turn.text.includes("Reply with exactly: OK"))).toEqual([true, false])
    expect(t2.turns[0].text).toContain(big)
    expect(t2.turns[1].text.trim()).toBe("B3")
    expect(t2.reply).toBe("R3")

    // The reply gets annotated: a note, the big file is not sent again.
    const t3 = await run("ses_b", [...foreign, assistant(`${t2.reply} @12@`), user("B4")])
    expect(t3.turns).toHaveLength(1)
    expect(t3.turns[0].text).not.toContain(big)
    expect(t3.turns[0].text).toContain("@12@")
    expect(await conversation(t3.conversation)).toHaveLength(4)

    // The user edits B3: branch from the history part's snapshot (it ends
    // right before B3), so the big file is not sent again.
    const t4 = await run("ses_b", [...foreign.slice(0, -1), user("B3 edited")])
    expect(t4.turns).toHaveLength(1)
    expect(t4.turns[0].text).not.toContain(big)
    expect(t4.turns[0].text.trim()).toBe("B3 edited")
    const native = await conversation(t4.conversation)
    expect(native[1].reply).toBe("OK")
    expect(native).toHaveLength(3)
  })

  test("a model switch resumes the same conversation natively", async () => {
    const t1 = await run("ses_c", [user("C1")])
    const t2 = await run("ses_c", [user("C1"), assistant(t1.reply), user("C2")], "claude-sonnet-5-5")
    expect(t2.conversation).toBe(t1.conversation)
    expect(t2.turns.map((turn) => turn.text)).toEqual(["C2"])
    expect(t2.turns[0].pid).not.toBe(t1.turns[0].pid)
  })
})
