/**
 * Keeps one warm `agy` process per OpenCode session, and maps an OpenCode
 * session to its agy conversation.
 *
 * With the MCP bridge enabled, a turn can span several OpenCode model steps:
 * agy calls an OpenCode tool, the gateway emits a normal OpenCode tool call and
 * parks agy, OpenCode executes the tool, and the next model request releases
 * the MCP call with the tool result. This is the same shape as Claude Agent's
 * MCP tool server.
 */

import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin"
import { AgyProcess, runAgyOnce, type AgyEvent, type AgyResult, type AgyUsage } from "./agy.js"
import { MCP_SERVER, agentBody, ensureAgentFile, removeAgentFile } from "./host.js"
import type { AgyToolGateway, ToolCall } from "./gateway.js"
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
  kind: "result" | "tools"
  result?: AgyResult
  usage: UsageDelta
  conversationID?: string
}

function usageDelta(
  currentInput: AgyUsage | Record<string, number | undefined> | undefined,
  previousInput: AgyUsage | Record<string, number | undefined> | undefined,
  perStep = false,
): UsageDelta {
  const current = currentInput as Record<string, number | undefined> | undefined
  const previous = previousInput as Record<string, number | undefined> | undefined
  const keys = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens"] as const
  const currentValues = keys.map((key) => current?.[key] ?? 0)
  const previousValues = keys.map((key) => previous?.[key] ?? 0)
  // Per-response step usage is already a delta. The final result usage is
  // cumulative for the turn, so compare it with the step usage reported so far.
  const restart = !perStep && previousValues.some((value, index) => value > 0 && currentValues[index] < value)
  const base = restart ? [0, 0, 0, 0] : previousValues
  const delta = currentValues.map((value, index) => (perStep ? value : Math.max(0, value - base[index])))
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
  /** Old host block, used only when the MCP bridge is unavailable. */
  host: string
  agentID: string
  role: string
  instructions: string
  plan: boolean
  tools: readonly LanguageModelV3FunctionTool[]
  kind: RequestKind
  signal?: AbortSignal
  onEvent: (event: AgyEvent) => void
  /** Emit a normal OpenCode tool call when agy calls an OpenCode tool. */
  onToolCall?: (call: ToolCall) => void
}

interface Entry {
  readonly process: AgyProcess
  configKey: string
  lastUsed: number
  idle?: ReturnType<typeof setTimeout>
  agentPath?: string
  reportedUsage?: AgyUsage
  parkedAt?: number
}

function mergePermissions(
  configured: Record<string, unknown> | undefined,
  bridge: boolean,
): Record<string, unknown> | undefined {
  if (!bridge) return configured
  const allow = Array.isArray(configured?.allow)
    ? configured!.allow.filter((value): value is string => typeof value === "string")
    : []
  const rule = `mcp(${MCP_SERVER}/*)`
  if (!allow.includes(rule)) allow.push(rule)
  return { ...(configured ?? {}), allow }
}

function launchConfig(
  settings: AgySettings,
  request: ModelRequest,
  conversationID: string | undefined,
  agentName: string | undefined,
  gateway: AgyToolGateway,
  bridge: boolean,
): {
  binary: string
  cwd: string
  model: string
  mode?: "plan" | "accept-edits" | "auto"
  agent?: string
  settings?: Record<string, unknown>
  conversation?: string
  env?: Record<string, string>
} {
  const permissions = mergePermissions(settings.permissions, bridge)
  const agySettings: Record<string, unknown> = { ...(settings.agySettings ?? {}) }
  if (permissions) agySettings.permissions = permissions
  return {
    binary: settings.binary,
    cwd: request.directory,
    model: request.model,
    // OpenCode's Plan agent is enforced by the tools OpenCode exposes. Do not
    // also put agy into its own plan mode, which would duplicate the policy.
    mode: settings.mode,
    agent: bridge ? agentName : settings.agent,
    settings: Object.keys(agySettings).length > 0 ? agySettings : undefined,
    conversation: conversationID,
    env: bridge && request.sessionID ? gateway.env(request.sessionID) : undefined,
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
    private readonly gateway: AgyToolGateway,
    private readonly bridge: boolean,
  ) {}

  async run(request: ModelRequest): Promise<RunOutput> {
    if (request.kind !== "primary" || !request.sessionID) return this.runOnce(request)
    if (!this.bridge) return this.runPrimaryNative(request)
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

  private agentPathFor(entry: Entry | undefined): string | undefined {
    return entry?.agentPath
  }

  private async runPrimary(request: ModelRequest): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    const users = await promptUserTexts(request.prompt, sessionID)
    const pending = this.gateway.hasPending(sessionID)

    let entry = AgyRunner.entries.get(sessionID)
    let continuation = false
    let text = ""
    let conversationID: string | undefined

    if (pending) {
      if (!entry || !entry.process.alive) {
        // The warm process died while a tool was running. There is no harness
        // left to receive the result; start a fresh conversation with the
        // transcript, including the tool result, so the work is not lost.
        this.gateway.clear(sessionID, "The Antigravity CLI process ended before the tool result arrived.")
        await this.closeEntry(sessionID)
        entry = undefined
        conversationID = undefined
        text = checkpoint(request.prompt)
      } else {
        const resolved = this.gateway.resolve(sessionID, request.prompt)
        if (resolved.resolved === 0) {
          this.gateway.clear(sessionID, "OpenCode did not provide a result for the pending tool call.")
          await this.closeEntry(sessionID)
          entry = undefined
          text = checkpoint(request.prompt)
        } else if (resolved.aborted) {
          this.gateway.clear(sessionID, "The OpenCode turn was cancelled.")
          await this.closeEntry(sessionID)
          if (state) {
            await this.store.set(sessionID, { ...state, interrupted: true, updatedAt: Date.now() })
          }
          const error = new Error("Antigravity CLI turn was cancelled.")
          error.name = "AbortError"
          throw error
        } else {
          continuation = true
          conversationID = entry.process.conversationID ?? state?.conversationID
          entry.process.resume()
        }
      }
    } else {
      const sameConversation =
        state !== undefined &&
        !state.interrupted &&
        state.model === request.model &&
        state.directory === request.directory &&
        isPrefix(state.users, users)
      const resume = sameConversation && users.length > (state?.users.length ?? 0)
      conversationID = resume ? state!.conversationID : undefined
      text = resume
        ? users.slice(state!.users.length).join("\n\n")
        : users.length > 1
          ? checkpoint(request.prompt)
          : users[users.length - 1] ?? flattenPrompt(request.prompt)
    }

    if (!continuation && !text.trim()) {
      throw new Error("There is no text to send to Antigravity CLI.")
    }

    // Build the disposable custom agent only for a new conversation/step. A
    // continuation reuses the agent that the parked process is already running.
    let agent: { name: string; path: string; body: string } | undefined
    if (!continuation) {
      const body = agentBody({
        agentID: request.agentID,
        role: settings.includeHost ? request.role : "",
        instructions: settings.includeHost ? request.instructions : "",
        plan: request.plan,
        directory: request.directory,
        tools: request.tools,
        serverName: MCP_SERVER,
      })
      agent = await ensureAgentFile({ sessionID, body })
    }

    const launch = launchConfig(settings, request, conversationID, agent?.name, this.gateway, true)
    if (process.env.AGY_AGENT_DEBUG) {
      console.error("[agy-agent] run", JSON.stringify({
        sessionID,
        continuation,
        pending,
        conversationID,
        agent: agent?.name,
        agentPath: agent?.path,
        entry: entry ? { alive: entry.process.alive, parked: entry.process.parked, pid: entry.process.pid } : undefined,
        tools: request.tools.map((tool) => tool.name),
      }))
    }
    const key = configKey(launch)
    if (entry && !continuation) {
      const conversationChanged =
        (conversationID !== undefined &&
          entry.process.conversationID !== undefined &&
          entry.process.conversationID !== conversationID) ||
        (conversationID !== undefined && !entry.process.hasConversation) ||
        (!conversationID && !continuation && entry.process.hasConversation)
      if (!entry.process.alive || entry.configKey !== key || conversationChanged) {
        const oldPath = this.agentPathFor(entry)
        await this.closeEntry(sessionID)
        await removeAgentFile(oldPath)
        entry = undefined
      }
    }
    if (!entry) {
      // closeEntry() removed the previous agent file. The new process uses the
      // same content-addressed name, so write it again before spawning.
      if (agent) agent = await ensureAgentFile({ sessionID, body: agent.body })
      entry = {
        process: new AgyProcess(launch),
        configKey: key,
        lastUsed: Date.now(),
        agentPath: agent?.path,
      }
      AgyRunner.entries.set(sessionID, entry)
    } else if (agent && entry.agentPath !== agent.path) {
      const oldPath = entry.agentPath
      entry.agentPath = agent.path
      await removeAgentFile(oldPath)
    }
    entry.lastUsed = Date.now()
    if (entry.idle) {
      clearTimeout(entry.idle)
      entry.idle = undefined
    }

    this.gateway.register(sessionID, request.tools, {
      emit: request.onToolCall ?? (() => {}),
      park: () => entry!.process.park(),
    })

    try {
      if (continuation) {
        entry.process.resume()
      } else {
        entry.process.begin(text, {
          signal: request.signal,
          timeoutMs: settings.timeoutMinutes * 60_000,
        })
      }
      const outcome = await entry.process.readStep({
        signal: request.signal,
        timeoutMs: settings.timeoutMinutes * 60_000,
        onEvent: request.onEvent,
      })
      const conversation = entry.process.conversationID ?? conversationID
      const resultUsers = continuation ? (state?.users ?? users) : users

      if (outcome === "tools") {
        if (conversation) {
          const next: ConversationState = {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users: continuation ? (state?.users ?? users) : users,
            lastUsage: entry.process.stepUsage ?? state?.lastUsage,
            interrupted: false,
            updatedAt: Date.now(),
          }
          await this.store.set(sessionID, next)
        }
        const step = usageDelta(entry.process.stepUsage, entry.reportedUsage, true)
        entry.reportedUsage = entry.process.stepUsage
        entry.parkedAt = Date.now()
        // A parked turn is still busy: do not start the idle timer until the
        // tool result continues it (or a reaper stops an abandoned session).
        return { kind: "tools", usage: step, conversationID: conversation }
      }

      let result = outcome
      const status = result.status ?? "SUCCESS"
      if (status === "ERROR" && !result.error && entry.process.diagnostics) {
        result = { ...result, error: entry.process.diagnostics.slice(-4000) }
      }
      if (process.env.AGY_AGENT_DEBUG) {
        console.error("[agy-agent] outcome", JSON.stringify({
          sessionID,
          status,
          error: result.error,
          conversation: entry.process.conversationID,
          diagnostics: entry.process.diagnostics.slice(-1000),
        }))
      }
      if (status === "SUCCESS" || status === "CANCELED" || status === "INTERRUPTED") {
        if (conversation) {
          const next: ConversationState = {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users: resultUsers,
            lastUsage: result.usage ?? state?.lastUsage,
            interrupted: status !== "SUCCESS",
            updatedAt: Date.now(),
          }
          await this.store.set(sessionID, next)
        }
      } else {
        await this.store.remove(sessionID)
      }
      const usage = usageDelta(result.usage, entry.reportedUsage)
      entry.reportedUsage = undefined
      entry.parkedAt = undefined
      this.armIdle(sessionID, entry, settings.idleMinutes)
      return { kind: "result", result, usage, conversationID: conversation }
    } catch (error) {
      this.gateway.clear(sessionID, "The OpenCode model turn ended before the tool result arrived.")
      const conversation = entry.process.conversationID ?? conversationID
      if (isAbortError(error) && conversation) {
        await this.store.set(sessionID, {
          conversationID: conversation,
          model: request.model,
          directory: request.directory,
          users: continuation ? (state?.users ?? users) : users,
          lastUsage: state?.lastUsage,
          interrupted: true,
          updatedAt: Date.now(),
        })
      } else {
        await this.store.remove(sessionID)
      }
      await this.closeEntry(sessionID)
      entry = undefined
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  /** Pre-bridge behavior, kept as a fallback when the MCP gateway cannot start. */
  private async runPrimaryNative(request: ModelRequest): Promise<RunOutput> {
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
    if (!text.trim()) throw new Error("There is no text to send to Antigravity CLI.")

    const launch = launchConfig(settings, request, conversationID, undefined, this.gateway, false)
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
      entry = { process: new AgyProcess(launch), configKey: key, lastUsed: Date.now() }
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
          await this.store.set(sessionID, {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users,
            lastUsage: result.usage ?? state?.lastUsage,
            interrupted: status !== "SUCCESS",
            updatedAt: Date.now(),
          })
        }
      } else {
        await this.store.remove(sessionID)
      }
      return {
        kind: "result",
        result,
        usage: usageDelta(result.usage, undefined),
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
          interrupted: true,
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
    const launch = launchConfig(settings, request, undefined, undefined, this.gateway, false)
    const { result, conversationID } = await runAgyOnce(launch, text, {
      signal: request.signal,
      timeoutMs: settings.timeoutMinutes * 60_000,
      onEvent: request.onEvent,
    })
    return { kind: "result", result, usage: usageDelta(result.usage, undefined), conversationID }
  }

  private armIdle(sessionID: string, entry: Entry, minutes: number): void {
    if (entry.process.parked) return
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
    this.gateway.clear(sessionID, "The OpenCode agy session stopped.")
    this.gateway.unregister(sessionID)
    if (process.env.AGY_AGENT_DEBUG) {
      console.error("[agy-agent] close", JSON.stringify({ sessionID, agentPath: entry.agentPath }))
    }
    await entry.process.stop().catch(() => {})
    await removeAgentFile(entry.agentPath)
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
        continue
      }
      // A tool call abandoned for a long time keeps agy parked. Stop it so a
      // dead conversation cannot hold a process forever.
      if (entry.parkedAt && Date.now() - entry.parkedAt > 30 * 60 * 1000) {
        await this.closeEntry(sessionID)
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
