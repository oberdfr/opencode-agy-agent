/**
 * Keeps one warm `agy` process per OpenCode session, and maps an OpenCode
 * session to its agy conversation.
 *
 * A fresh agy process takes roughly 20–30 seconds to warm up. Keeping the
 * process alive between turns makes the second and later turns fast. When it
 * is stopped for idleness, the saved conversation is resumed on the next turn.
 */

import type { Plugin } from "@opencode/plugin"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AgyProcess, runAgyOnce, type AgyEvent, type AgyResult, type AgyUsage } from "./agy.js"
import { checkpoint, flattenPrompt, isPrefix, promptUserTexts } from "./prompt.js"
import type { AgySettings } from "./settings.js"
import { SessionStore, type ConversationState } from "./state.js"
import { isAbortError, stableStringify } from "./util.js"

export type RequestKind = "primary" | "compaction" | "title" | "generate"

export interface UsageDelta {
  input: number
  cacheRead: number
  output: number
  thinking: number
  raw?: Record<string, number>
}

export interface RunOutput {
  result: AgyResult
  usage: UsageDelta
  conversationID?: string
}

function usageDelta(
  currentInput: AgyUsage | Record<string, number | undefined> | undefined,
  previousInput: AgyUsage | Record<string, number | undefined> | undefined,
): UsageDelta {
  const current = currentInput as Record<string, number | undefined> | undefined
  const previous = previousInput as Record<string, number | undefined> | undefined
  const keys = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens"] as const
  const currentValues = keys.map((key) => current?.[key] ?? 0)
  const previousValues = keys.map((key) => previous?.[key] ?? 0)
  const restart = previousValues.some((value, index) => value > 0 && currentValues[index] < value)
  const base = restart ? [0, 0, 0, 0] : previousValues
  const delta = currentValues.map((value, index) => Math.max(0, value - base[index]))
  return {
    input: delta[0],
    output: delta[1],
    thinking: delta[2],
    cacheRead: delta[3],
    raw: current ? Object.fromEntries(keys.map((key, index) => [key, delta[index]])) : undefined,
  }
}

export interface ModelRequest {
  sessionID?: string
  /** Exact agy slug, including the effort tier. */
  model: string
  prompt: LanguageModelV3Prompt
  directory: string
  host: string
  agentID: string
  kind: RequestKind
  signal?: AbortSignal
  onEvent: (event: AgyEvent) => void
}

interface Entry {
  readonly process: AgyProcess
  readonly configKey: string
  lastUsed: number
  idle?: ReturnType<typeof setTimeout>
}

function launchConfig(
  settings: AgySettings,
  request: ModelRequest,
  conversationID: string | undefined,
): {
  binary: string
  cwd: string
  model: string
  mode?: "plan" | "accept-edits" | "auto"
  agent?: string
  settings?: Record<string, unknown>
  conversation?: string
} {
  return {
    binary: settings.binary,
    cwd: request.directory,
    model: request.model,
    mode: settings.mode ?? (request.agentID === "plan" ? "plan" : undefined),
    agent: settings.agent,
    settings: settings.agySettings,
    conversation: conversationID,
  }
}

function configKey(launch: ReturnType<typeof launchConfig>): string {
  // The conversation is a property of the live process, not of its launch
  // settings: a warm process already has the conversation we want to resume.
  const { conversation, ...rest } = launch
  void conversation
  return stableStringify(rest)
}

export class AgyRunner {
  // Shared across plugin instances. OpenCode may reload a plugin after a file
  // change; the next instance can still see and clean up the warm processes
  // the previous one started.
  private static readonly entries = new Map<string, Entry>()
  private static readonly locks = new Map<string, Promise<unknown>>()

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly store: SessionStore,
    private readonly settings: () => Promise<AgySettings>,
  ) {}

  async run(request: ModelRequest): Promise<RunOutput> {
    if (request.kind !== "primary" || !request.sessionID) return this.runOnce(request)
    return this.serial(request.sessionID, () => this.runPrimary(request))
  }

  private serial<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
    const previous = AgyRunner.locks.get(sessionID) ?? Promise.resolve()
    const next = previous.then(work, work)
    AgyRunner.locks.set(
      sessionID,
      next.catch(() => undefined),
    )
    return next
  }

  private async runPrimary(request: ModelRequest): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    const users = await promptUserTexts(request.prompt, sessionID)
    const sameConversation =
      state !== undefined &&
      state.model === request.model &&
      state.directory === request.directory &&
      isPrefix(state.users, users)
    const resume = sameConversation && users.length > (state?.users.length ?? 0)
    const conversationID = resume ? state!.conversationID : undefined

    const host = settings.includeHost ? request.host : ""
    let text: string
    if (resume) {
      text = users.slice(state!.users.length).join("\n\n")
    } else {
      const body = users.length > 1 ? checkpoint(request.prompt) : users[users.length - 1] ?? flattenPrompt(request.prompt)
      text = [host, body].filter(Boolean).join("\n\n")
    }
    if (!text.trim()) {
      throw new Error("There is no text to send to Antigravity CLI.")
    }

    const launch = launchConfig(settings, request, conversationID)
    const key = configKey(launch)
    let entry = AgyRunner.entries.get(sessionID)
    if (entry) {
      const conversationChanged =
        (conversationID !== undefined &&
          entry.process.conversationID !== undefined &&
          entry.process.conversationID !== conversationID) ||
        (conversationID !== undefined && !entry.process.hasConversation) ||
        (!resume && conversationID === undefined && entry.process.hasConversation)
      if (!entry.process.alive || entry.configKey !== key || conversationChanged) {
        await this.closeEntry(sessionID)
        entry = undefined
      }
    }
    if (!entry) {
      entry = {
        process: new AgyProcess(launch),
        configKey: key,
        lastUsed: Date.now(),
      }
      AgyRunner.entries.set(sessionID, entry)
    }
    entry.lastUsed = Date.now()
    if (entry.idle) {
      clearTimeout(entry.idle)
      entry.idle = undefined
    }

    try {
      const result = await entry.process.turn(text, {
        signal: request.signal,
        timeoutMs: settings.timeoutMinutes * 60_000,
        onEvent: request.onEvent,
      })
      const conversation = entry.process.conversationID ?? result.conversation_id ?? conversationID
      const status = result.status ?? "SUCCESS"
      if (status === "SUCCESS" || status === "CANCELED" || status === "INTERRUPTED") {
        if (conversation) {
          const next: ConversationState = {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users,
            lastUsage: result.usage ?? state?.lastUsage,
            updatedAt: Date.now(),
          }
          await this.store.set(sessionID, next)
        }
      } else {
        await this.store.remove(sessionID)
      }
      return {
        result,
        usage: usageDelta(result.usage, state?.lastUsage),
        conversationID: conversation,
      }
    } catch (error) {
      const conversation = entry.process.conversationID ?? conversationID
      if (isAbortError(error) && conversation) {
        await this.store.set(sessionID, {
          conversationID: conversation,
          model: request.model,
          directory: request.directory,
          users,
          lastUsage: state?.lastUsage,
          updatedAt: Date.now(),
        })
      } else {
        await this.store.remove(sessionID)
      }
      await this.closeEntry(sessionID)
      entry = undefined
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      if (entry) this.armIdle(sessionID, entry, settings.idleMinutes)
    }
  }

  private async runOnce(request: ModelRequest): Promise<RunOutput> {
    const settings = await this.settings()
    const text = flattenPrompt(request.prompt)
    if (!text.trim()) throw new Error("There is no text to send to Antigravity CLI.")
    const launch = launchConfig(settings, request, undefined)
    const { result, conversationID } = await runAgyOnce(launch, text, {
      signal: request.signal,
      timeoutMs: settings.timeoutMinutes * 60_000,
      onEvent: request.onEvent,
    })
    return { result, usage: usageDelta(result.usage, undefined), conversationID }
  }

  private armIdle(sessionID: string, entry: Entry, minutes: number): void {
    if (entry.idle) clearTimeout(entry.idle)
    entry.idle = setTimeout(
      () => {
        void this.closeEntryIfCurrent(sessionID, entry)
      },
      Math.max(1, minutes) * 60_000,
    )
    entry.idle.unref?.()
  }

  private async closeEntryIfCurrent(sessionID: string, entry: Entry): Promise<void> {
    if (AgyRunner.entries.get(sessionID) !== entry) return
    await this.closeEntry(sessionID)
  }

  private async closeEntry(sessionID: string): Promise<void> {
    const entry = AgyRunner.entries.get(sessionID)
    if (!entry) return
    AgyRunner.entries.delete(sessionID)
    if (entry.idle) clearTimeout(entry.idle)
    await entry.process.stop().catch(() => {})
  }

  /**
   * Stop warm processes whose OpenCode session no longer exists. This backs up
   * the `session.deleted` event, which can be missed across a plugin reload.
   */
  async reap(): Promise<void> {
    for (const [sessionID, entry] of AgyRunner.entries) {
      if (AgyRunner.entries.get(sessionID) !== entry) continue
      try {
        await this.ctx.session.get({ sessionID })
      } catch {
        await this.closeEntry(sessionID)
        await this.store.remove(sessionID)
      }
    }
  }

  async stopSession(sessionID: string): Promise<void> {
    await this.closeEntry(sessionID)
    await this.store.remove(sessionID)
  }

  async stopAll(): Promise<void> {
    const ids = [...AgyRunner.entries.keys()]
    await Promise.all(ids.map((id) => this.closeEntry(id)))
    AgyRunner.locks.clear()
  }

}
