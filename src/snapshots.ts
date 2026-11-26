/**
 * Opaque per-turn conversation snapshots for Antigravity CLI.
 *
 * `agy` stores each conversation under `~/.gemini/antigravity-cli/conversations/`
 * as `<conversationID>.*` files (SQLite `.db` + optional `-wal`/`-shm` on agy 1.5,
 * or `.pb` on older builds). It has no headless `/rewind` or `/fork` command.
 *
 * By taking an opaque file copy of `<conversationID>.*` after each completed
 * turn (indexed by the hash of the user-message prefix so far), we can rewind
 * an OpenCode session on undo, edit, regenerate, or post-abort retry without
 * parsing or modifying `agy`'s internal format:
 *   1. Stop the warm `agy` process so SQLite releases the conversation files.
 *   2. Replace `<conversationID>.*` with the saved snapshot for the longest
 *      strict user-message prefix.
 *   3. Resume `agy --conversation <conversationID>` with only the new/edited
 *      message — keeping the exact prior history AND prompt cache warm.
 *
 * Portability: no SQLite or protobuf internals are ever read or written. If a
 * future `agy` release changes its storage layout, `capture()` quietly skips
 * and `restorePrefix()` returns undefined, falling back to `prepareCheckpoint()`.
 */

import { createHash, randomBytes } from "node:crypto"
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

export function prefixHash(users: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(users)).digest("hex").slice(0, 24)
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

export interface SnapshotRestore {
  prefixLength: number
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

  private snapshotDir(sessionID: string, conversationID: string, hash: string): string | undefined {
    const safeCid = safeSegment(conversationID)
    if (!safeCid) return undefined
    return join(this.sessionDir(sessionID), safeCid, hash)
  }

  /**
   * Save an opaque copy of `<conversationID>.*` for this exact user-message
   * prefix. Never throws; returns true when at least one file was saved.
   */
  async capture(
    sessionID: string,
    conversationID: string,
    users: readonly string[],
    convDir: string,
  ): Promise<boolean> {
    if (users.length === 0) return false
    const safeCid = safeSegment(conversationID)
    if (!safeCid) return false
    const target = this.snapshotDir(sessionID, safeCid, prefixHash(users))
    if (!target) return false

    try {
      const entries = await readdir(convDir, { withFileTypes: true })
      const files = entries
        .filter((entry) => entry.isFile() && matchesConversation(entry.name, safeCid) && shouldCaptureFile(entry.name))
        .map((entry) => entry.name)
      if (files.length === 0) return false

      const parent = join(this.sessionDir(sessionID), safeCid)
      await mkdir(parent, { recursive: true })
      const staging = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
      await mkdir(staging, { recursive: true })
      try {
        for (const name of files) {
          await copyOpaque(join(convDir, name), join(staging, name))
        }
        await rm(target, { recursive: true, force: true })
        await rename(staging, target)
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      await this.enforceCap(sessionID).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  /**
   * Find the longest strict prefix of `users` (1 <= len < users.length) with a
   * saved snapshot for `(sessionID, conversationID)` and restore it into
   * `convDir`. Caller must stop any live `agy` process using `conversationID`
   * first so SQLite files are not held open.
   */
  async restorePrefix(
    sessionID: string,
    conversationID: string,
    users: readonly string[],
    convDir: string,
  ): Promise<SnapshotRestore | undefined> {
    if (users.length <= 1) return undefined
    const safeCid = safeSegment(conversationID)
    if (!safeCid) return undefined

    let matched: { prefixLength: number; dir: string; files: string[] } | undefined
    for (let len = users.length - 1; len >= 1; len--) {
      const dir = this.snapshotDir(sessionID, safeCid, prefixHash(users.slice(0, len)))
      if (!dir) continue
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        const files = entries
          .filter((entry) => entry.isFile() && matchesConversation(entry.name, safeCid))
          .map((entry) => entry.name)
        if (files.length > 0) {
          matched = { prefixLength: len, dir, files }
          break
        }
      } catch {
        // Snapshot for this prefix does not exist.
      }
    }
    if (!matched) return undefined

    try {
      await mkdir(convDir, { recursive: true })
      const live = await readdir(convDir, { withFileTypes: true })
      for (const entry of live) {
        if (entry.isFile() && matchesConversation(entry.name, safeCid)) {
          await rm(join(convDir, entry.name), { force: true })
        }
      }
      for (const name of matched.files) {
        await copyOpaque(join(matched.dir, name), join(convDir, name))
      }
      return { prefixLength: matched.prefixLength }
    } catch {
      return undefined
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

  private async enforceCap(sessionID: string): Promise<void> {
    const root = this.sessionDir(sessionID)
    const snapshots: Array<{ dir: string; mtime: number }> = []
    let convs: string[]
    try {
      convs = await readdir(root)
    } catch {
      return
    }
    for (const cid of convs) {
      const convPath = join(root, cid)
      let hashes: string[]
      try {
        hashes = await readdir(convPath)
      } catch {
        continue
      }
      for (const hash of hashes) {
        if (hash.includes(".tmp-")) continue
        const dir = join(convPath, hash)
        try {
          const info = await stat(dir)
          if (info.isDirectory()) snapshots.push({ dir, mtime: info.mtimeMs })
        } catch {
          // Skip vanished entry.
        }
      }
    }
    if (snapshots.length <= this.maxPerSession) return
    snapshots.sort((a, b) => a.mtime - b.mtime)
    const remove = snapshots.slice(0, snapshots.length - this.maxPerSession)
    for (const item of remove) {
      await rm(item.dir, { recursive: true, force: true }).catch(() => {})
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
