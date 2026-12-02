/** Persisted per-OpenCode-session agy conversation state. */

import type { AgyUsage } from "./agy.js"
import type { Checkpoint } from "./sync.js"

export interface ConversationState {
  conversationID: string
  /** Exact agy slug (including effort) the conversation was started with. */
  model: string
  directory: string
  /**
   * Fingerprints of every prompt group agy has in its conversation, with the
   * snapshots that can restore it at a boundary (see `sync.ts`).
   */
  history?: Checkpoint[]
  /** Pre-fingerprint records: user messages agy received. Read for migration only. */
  users?: string[]
  /** Cumulative usage reported by the last result. */
  lastUsage?: AgyUsage
  /** Snapshot of the conversation right after it was opened, before any history. */
  genesis?: { conversationID: string; snap: string }
  /** agy ran its own tools (no bridge): the replies after the record are its own. */
  ownsReply?: boolean
  /** The last turn was cancelled; agy owns its partial reply. */
  interrupted?: boolean
  updatedAt: number
}

export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(input: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>
    next?: string
  }>
}

const PREFIX = "session/"
const DAY = 24 * 60 * 60 * 1000

export class SessionStore {
  private readonly cache = new Map<string, ConversationState>()

  constructor(
    private readonly storage: StorageLike,
    private readonly now: () => number = Date.now,
  ) {}

  private key(sessionID: string): string {
    return PREFIX + sessionID
  }

  async get(sessionID: string): Promise<ConversationState | undefined> {
    const cached = this.cache.get(sessionID)
    if (cached) return cached
    let value: unknown
    try {
      value = await this.storage.get(this.key(sessionID))
    } catch {
      return undefined
    }
    if (!isState(value)) return undefined
    this.cache.set(sessionID, value)
    return value
  }

  async set(sessionID: string, state: ConversationState): Promise<void> {
    this.cache.set(sessionID, state)
    try {
      await this.storage.set(this.key(sessionID), state)
    } catch {
      // A failed persistence write must not fail the model turn; the state
      // stays in memory for this server process.
    }
  }

  async remove(sessionID: string): Promise<void> {
    this.cache.delete(sessionID)
    try {
      await this.storage.remove(this.key(sessionID))
    } catch {
      // Best effort.
    }
  }

  /** Drop sessions that have not run for 30 days. */
  async prune(maxAgeMs = 30 * DAY): Promise<void> {
    const cutoff = this.now() - maxAgeMs
    let after: string | undefined
    for (;;) {
      let page: Awaited<ReturnType<StorageLike["scan"]>>
      try {
        page = await this.storage.scan({ prefix: PREFIX, after, limit: 200 })
      } catch {
        return
      }
      for (const entry of page.entries) {
        if (!isState(entry.value)) {
          continue
        }
        if (entry.value.updatedAt >= cutoff) continue
        const sessionID = entry.key.slice(PREFIX.length)
        this.cache.delete(sessionID)
        try {
          await this.storage.remove(entry.key)
        } catch {
          // Best effort.
        }
      }
      if (!page.next) return
      after = page.next
    }
  }
}

function isState(value: unknown): value is ConversationState {
  if (value === null || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.conversationID === "string" &&
    typeof record.model === "string" &&
    typeof record.directory === "string" &&
    (record.history === undefined ||
      (Array.isArray(record.history) &&
        record.history.every(
          (item) =>
            item !== null &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).hash === "string" &&
            ((item as Record<string, unknown>).snap === undefined ||
              typeof (item as Record<string, unknown>).snap === "string"),
        ))) &&
    (record.users === undefined ||
      (Array.isArray(record.users) && record.users.every((item) => typeof item === "string"))) &&
    (record.interrupted === undefined || typeof record.interrupted === "boolean") &&
    typeof record.updatedAt === "number"
  )
}
