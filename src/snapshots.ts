/**
 * Opaque conversation snapshots for Antigravity CLI: the agy counterpart of
 * the transcript message ids Claude Agent forks from.
 *
 * `agy` stores each conversation under `~/.gemini/antigravity-cli/conversations/`
 * as `<conversationID>.*` files. It has no headless `/rewind` or `/fork`. When
 * agy is idle at a group boundary of the continuity record (a turn ended, or a
 * history part was delivered), the plugin copies `<conversationID>.*` under a
 * key derived from the record's fingerprints up to that boundary (`sync.ts`).
 * To branch, it stops the agy process, puts the snapshot back and resumes
 * `agy --conversation <id>` with only what comes after the boundary, keeping
 * the prior history and its prompt cache.
 *
 * Portability: no SQLite or protobuf internals are ever read or written. If a
 * future `agy` release changes its storage layout, `capture()` quietly skips
 * and `restore()` returns false; the record then has no branch points and a
 * changed history is rebuilt from the prompt.
 */

import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { accountEnv, dataRoot, realGeminiDir } from "./accounts-core.mjs"

const SAFE_ID = /^[a-zA-Z0-9._-]+$/
const DEFAULT_MAX_PER_SESSION = 20
const DAY = 24 * 60 * 60 * 1000

function safeSegment(value: string): string | undefined {
  if (!value || value === "." || value === ".." || value.includes("..")) return undefined
  return SAFE_ID.test(value) ? value : undefined
}

function safeSessionDir(sessionID: string): string {
  return sessionID.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "session"
}

export function conversationsDir(accountID?: string): string {
  const env = accountEnv(accountID)
  if (env.HOME) return join(env.HOME, ".gemini", "antigravity-cli", "conversations")
  return join(realGeminiDir(), "antigravity-cli", "conversations")
}

/**
 * Remove throwaway `agy` session files created by one-shot utility calls
 * (titles, compaction, generate): `<cid>.db*`, `brain/<cid>`, and
 * `annotations/<cid>.pbtxt`. Best-effort and strictly guarded against unsafe IDs.
 */
export async function cleanupConversationFiles(
  conversationID: string | undefined,
  convDir: string,
): Promise<void> {
  if (!conversationID) return
  const safeCid = safeSegment(conversationID)
  if (!safeCid) return
  try {
    const entries = await readdir(convDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() && matchesConversation(entry.name, safeCid)) {
        await rm(join(convDir, entry.name), { force: true }).catch(() => {})
      }
    }
  } catch {
    // Best effort.
  }
  const cliDir = join(convDir, "..")
  await rm(join(cliDir, "brain", safeCid), { recursive: true, force: true }).catch(() => {})
  await rm(join(cliDir, "annotations", `${safeCid}.pbtxt`), { force: true }).catch(() => {})
}

function matchesConversation(name: string, conversationID: string): boolean {
  return name === conversationID || name.startsWith(conversationID + ".")
}

function shouldCaptureFile(name: string): boolean {
  // SQLite WAL shared-memory index (-shm) is recreated cleanly on open; skip it
  // and any transient lock files so restored snapshots never carry stale locks.
  return !name.endsWith("-shm") && !name.endsWith(".lock")
}

async function copyOpaque(src: string, dst: string): Promise<void> {
  try {
    await copyFile(src, dst, constants.COPYFILE_FICLONE)
  } catch {
    await copyFile(src, dst)
  }
}

/** Whether agy still has files for a conversation (it may have been cleaned). */
export async function conversationExists(conversationID: string, convDir: string): Promise<boolean> {
  const safeCid = safeSegment(conversationID)
  if (!safeCid) return false
  try {
    const entries = await readdir(convDir, { withFileTypes: true })
    return entries.some((entry) => entry.isFile() && matchesConversation(entry.name, safeCid) && shouldCaptureFile(entry.name))
  } catch {
    return false
  }
}

export class ConversationSnapshots {
  constructor(
    private readonly root: string = join(dataRoot(), "snapshots"),
    private readonly maxPerSession: number = DEFAULT_MAX_PER_SESSION,
    private readonly now: () => number = Date.now,
  ) {}

  private sessionDir(sessionID: string): string {
    return join(this.root, safeSessionDir(sessionID))
  }

  private snapshotDir(sessionID: string, conversationID: string, key: string): string | undefined {
    const safeCid = safeSegment(conversationID)
    const safeKey = safeSegment(key)
    if (!safeCid || !safeKey) return undefined
    return join(this.sessionDir(sessionID), safeCid, safeKey)
  }

  /**
   * Save an opaque copy of `<conversationID>.*` under `key` (a checkpoint of
   * the continuity record). Never throws; returns true when files were saved.
   */
  async capture(sessionID: string, conversationID: string, key: string, convDir: string): Promise<boolean> {
    const safeCid = safeSegment(conversationID)
    const target = this.snapshotDir(sessionID, conversationID, key)
    if (!safeCid || !target) return false
    try {
      const entries = await readdir(convDir, { withFileTypes: true })
      const files = entries
        .filter((entry) => entry.isFile() && matchesConversation(entry.name, safeCid) && shouldCaptureFile(entry.name))
        .map((entry) => entry.name)
      if (files.length === 0) return false
      await mkdir(join(this.sessionDir(sessionID), safeCid), { recursive: true })
      const staging = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
      await mkdir(staging, { recursive: true })
      try {
        for (const name of files) await copyOpaque(join(convDir, name), join(staging, name))
        await rm(target, { recursive: true, force: true })
        await rename(staging, target)
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      return true
    } catch {
      return false
    }
  }

  /** Whether a snapshot exists for `key`. */
  async has(sessionID: string, conversationID: string, key: string): Promise<boolean> {
    const dir = this.snapshotDir(sessionID, conversationID, key)
    if (!dir) return false
    try {
      return (await readdir(dir)).length > 0
    } catch {
      return false
    }
  }

  /**
   * Replace agy's `<conversationID>.*` with the snapshot saved under `key`.
   * The caller must stop the agy process using the conversation first.
   */
  async restore(sessionID: string, conversationID: string, key: string, convDir: string): Promise<boolean> {
    const safeCid = safeSegment(conversationID)
    const dir = this.snapshotDir(sessionID, conversationID, key)
    if (!safeCid || !dir) return false
    let files: string[]
    try {
      files = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && matchesConversation(entry.name, safeCid))
        .map((entry) => entry.name)
    } catch {
      return false
    }
    if (files.length === 0) return false
    try {
      await mkdir(convDir, { recursive: true })
      for (const entry of await readdir(convDir, { withFileTypes: true })) {
        if (entry.isFile() && matchesConversation(entry.name, safeCid)) await rm(join(convDir, entry.name), { force: true })
      }
      for (const name of files) await copyOpaque(join(dir, name), join(convDir, name))
      return true
    } catch {
      return false
    }
  }

  /**
   * Keep only the snapshots the continuity record still references (a branch
   * can only start from those), at most the newest `maxPerSession` of them in
   * record order. Everything else of this session is removed.
   */
  async retain(sessionID: string, conversationID: string, keys: readonly string[], pinned: readonly string[] = []): Promise<void> {
    const keep = new Set([...pinned, ...keys.slice(-this.maxPerSession)])
    const root = this.sessionDir(sessionID)
    let convs: string[]
    try {
      convs = await readdir(root)
    } catch {
      return
    }
    for (const cid of convs) {
      const convPath = join(root, cid)
      if (cid !== conversationID) {
        await rm(convPath, { recursive: true, force: true }).catch(() => {})
        continue
      }
      let names: string[]
      try {
        names = await readdir(convPath)
      } catch {
        continue
      }
      for (const name of names) {
        if (keep.has(name)) continue
        await rm(join(convPath, name), { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  async removeSession(sessionID: string): Promise<void> {
    await rm(this.sessionDir(sessionID), { recursive: true, force: true }).catch(() => {})
  }

  async prune(maxAgeMs = 30 * DAY): Promise<void> {
    const cutoff = this.now() - maxAgeMs
    let sessions: string[]
    try {
      sessions = await readdir(this.root)
    } catch {
      return
    }
    for (const name of sessions) {
      const dir = join(this.root, name)
      try {
        const latest = await latestMtime(dir)
        if (latest < cutoff) await rm(dir, { recursive: true, force: true })
      } catch {
        // Best effort.
      }
    }
  }
}

async function latestMtime(dir: string): Promise<number> {
  let latest = (await stat(dir)).mtimeMs
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    try {
      const mtime = entry.isDirectory() ? await latestMtime(full) : (await stat(full)).mtimeMs
      if (mtime > latest) latest = mtime
    } catch {
      // Ignore vanished entries.
    }
  }
  return latest
}
