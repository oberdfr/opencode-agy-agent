import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConversationSnapshots, cleanupConversationFiles, conversationExists } from "../src/snapshots.ts"

const tempDirs: string[] = []

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("ConversationSnapshots", () => {
  test("captures opaque conversation files (skipping -shm/.lock) and restores them by checkpoint key", async () => {
    const root = await makeTemp("agy-snap-")
    const convDir = join(root, "conversations")
    const snaps = new ConversationSnapshots(join(root, "snapshots"))
    await mkdir(convDir, { recursive: true })

    const cid = "conv-abc-123"
    await writeFile(join(convDir, `${cid}.db`), "state-turn-1")
    await writeFile(join(convDir, `${cid}.db-wal`), "wal-turn-1")
    await writeFile(join(convDir, `${cid}.db-shm`), "shm-transient")
    await writeFile(join(convDir, `${cid}.db.lock`), "lock")
    await writeFile(join(convDir, "other-conv.db"), "untouched")
    expect(await snaps.capture("ses_1", cid, "k1", convDir)).toBe(true)

    await writeFile(join(convDir, `${cid}.db`), "state-turn-2")
    await writeFile(join(convDir, `${cid}.db-wal`), "wal-turn-2")
    expect(await snaps.capture("ses_1", cid, "k2", convDir)).toBe(true)
    await writeFile(join(convDir, `${cid}.db`), "state-turn-3")

    expect(await snaps.has("ses_1", cid, "k2")).toBe(true)
    expect(await snaps.restore("ses_1", cid, "k2", convDir)).toBe(true)
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-2")
    expect(await readFile(join(convDir, `${cid}.db-wal`), "utf8")).toBe("wal-turn-2")
    const files = await readdir(convDir)
    expect(files).not.toContain(`${cid}.db-shm`)
    expect(files).not.toContain(`${cid}.db.lock`)
    expect(await readFile(join(convDir, "other-conv.db"), "utf8")).toBe("untouched")

    // Snapshots are immutable: restoring twice gives the same state.
    expect(await snaps.restore("ses_1", cid, "k1", convDir)).toBe(true)
    await writeFile(join(convDir, `${cid}.db`), "branch-b")
    expect(await snaps.restore("ses_1", cid, "k1", convDir)).toBe(true)
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("state-turn-1")

    // Unknown keys and unsafe ids never touch disk.
    await writeFile(join(convDir, `${cid}.db`), "live")
    expect(await snaps.restore("ses_1", cid, "missing", convDir)).toBe(false)
    expect(await snaps.restore("ses_1", cid, "../k1", convDir)).toBe(false)
    expect(await readFile(join(convDir, `${cid}.db`), "utf8")).toBe("live")

    await snaps.removeSession("ses_1")
    expect(await snaps.has("ses_1", cid, "k1")).toBe(false)
  })

  test("retain keeps only snapshots the record references, newest first, and drops other conversations", async () => {
    const root = await makeTemp("agy-snap-retain-")
    const convDir = join(root, "conversations")
    const snaps = new ConversationSnapshots(join(root, "snapshots"), 2)
    expect(await snaps.capture("ses", "conv-1", "a", convDir)).toBe(false)
    await mkdir(convDir, { recursive: true })
    await writeFile(join(convDir, "conv-1.db"), "v")
    await writeFile(join(convDir, "conv-0.db"), "old")
    for (const key of ["a", "b", "c", "unreferenced"]) expect(await snaps.capture("ses", "conv-1", key, convDir)).toBe(true)
    expect(await snaps.capture("ses", "conv-0", "z", convDir)).toBe(true)
    await snaps.retain("ses", "conv-1", ["a", "b", "c"])
    expect(await snaps.has("ses", "conv-1", "a")).toBe(false)
    expect(await snaps.has("ses", "conv-1", "b")).toBe(true)
    expect(await snaps.has("ses", "conv-1", "c")).toBe(true)
    expect(await snaps.has("ses", "conv-1", "unreferenced")).toBe(false)
    expect(await snaps.has("ses", "conv-0", "z")).toBe(false)
  })

  test("conversationExists and cleanupConversationFiles only touch the named conversation", async () => {
    const root = await makeTemp("agy-snap-clean-")
    const convDir = join(root, "cli", "conversations")
    await mkdir(convDir, { recursive: true })
    await mkdir(join(root, "cli", "brain", "conv-x"), { recursive: true })
    await writeFile(join(convDir, "conv-x.db"), "x")
    await writeFile(join(convDir, "conv-y.db"), "y")
    expect(await conversationExists("conv-x", convDir)).toBe(true)
    await cleanupConversationFiles("conv-x", convDir)
    expect(await conversationExists("conv-x", convDir)).toBe(false)
    expect(await conversationExists("conv-y", convDir)).toBe(true)
    expect(await readdir(join(root, "cli", "brain"))).toEqual([])
  })
})
