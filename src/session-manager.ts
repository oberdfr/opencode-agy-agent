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
import { homedir } from "node:os"
import { resolve as resolvePath } from "node:path"
import { AgyProcess, classifyAgyFailure, runAgyOnce, type AgyEvent, type AgyResult, type AgyUsage } from "./agy.js"
import {
  SYSTEM_ACCOUNT,
  accountEnv,
  chooseAccount,
  listAccounts,
  managedConfigDir,
  markExhausted,
  markUnavailable,
  prepareHome,
  prepareSystemHome,
  refreshQuotas,
  setActiveAccount,
  setSelectedAccount,
} from "./accounts-core.mjs"
import { MCP_SERVER, agentBody, ensureAgentFile, removeAgentFile, utilityBody, type AgentFile } from "./host.js"
import type { AgyToolGateway, ToolCall } from "./gateway.js"
import {
  DEFAULT_CHECKPOINT_INLINE_CHARS,
  catchUp,
  flattenPrompt,
  isPrefix,
  mediaRoot,
  prepareCheckpoint,
  promptKeys,
  promptUserTexts,
  replyKey,
} from "./prompt.js"
import type { AgySettings } from "./settings.js"
import { ConversationSnapshots, cleanupConversationFiles, conversationsDir } from "./snapshots.js"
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

const USAGE_KEYS = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens"] as const

function addUsage(total: AgyUsage | undefined, step: AgyUsage | undefined): AgyUsage | undefined {
  if (!step) return total
  const next: Record<string, number> = {}
  for (const key of USAGE_KEYS) next[key] = (total?.[key] ?? 0) + (step[key] ?? 0)
  return next as AgyUsage
}

/**
 * Usage of the response that ended the turn. OpenCode reads a message's
 * tokens as that response's context, so this must never be agy's
 * cumulative turn total (dozens of tool steps would add up to several
 * times the context window). Prefer the final response's own step usage;
 * otherwise subtract the steps already reported from a cumulative result;
 * a result smaller than that sum is already per-response.
 */
export function finalUsage(
  result: AgyUsage | undefined,
  lastStep: AgyUsage | undefined,
  reportedStep: AgyUsage | undefined,
  reportedSum: AgyUsage | undefined,
): UsageDelta {
  if (lastStep && lastStep !== reportedStep) return usageDelta(lastStep, undefined, true)
  if (!result) return usageDelta(undefined, undefined, true)
  if (!reportedSum) return usageDelta(result, undefined, true)
  const cumulative = USAGE_KEYS.every((key) => (result[key] ?? 0) >= (reportedSum[key] ?? 0))
  return cumulative ? usageDelta(result, reportedSum) : usageDelta(result, undefined, true)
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
  /** OpenCode's base prompt (first system part). */
  base: string
  role: string
  instructions: string
  environment: string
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
  /** Sum of the step usage already reported for the running turn. */
  reportedSum?: AgyUsage
  parkedAt?: number
  /** A model request is running for this session right now. */
  active?: boolean
  /** Antigravity account this process runs as. */
  accountID: string
}

/** A transparent retry on another account or fresh-conversation fallback. */
interface Retry {
  accountID: string
  conversationID?: string
  text: string
  tried: string[]
  freshFallback?: boolean
  /** What agy has seen when the retry keeps the conversation. */
  seen?: string[]
}

const MAX_SEEN = 2_000

function withReply(seen: readonly string[], reply: string): string[] {
  const key = replyKey(reply)
  const next = key && !seen.includes(key) ? [...seen, key] : [...seen]
  return next.length > MAX_SEEN ? next.slice(next.length - MAX_SEEN) : next
}

const MAX_ACCOUNT_RETRIES = 8

function switchNote(resend: string | undefined): string {
  const note =
    "[Host note: the previous attempt stopped because the Antigravity account ran out of quota, so this session moved to another account."
  return resend
    ? `${note} If you already received the message below, continue where you stopped instead of starting over.]\n\n${resend}`
    : `${note} Continue exactly where you stopped.]`
}

const MEDIA_DENY_ROOTS = ["/home", "/Users", "/etc", "/var", "/root", "/proc", "/sys", "/opt", "/srv", "/usr"]

function isSameOrParent(parent: string, child: string): boolean {
  const normalizedParent = resolvePath(parent)
  const normalizedChild = resolvePath(child)
  if (normalizedParent === normalizedChild) return true
  const prefix = normalizedParent.endsWith("/") ? normalizedParent : `${normalizedParent}/`
  return normalizedChild.startsWith(prefix)
}

export function mergePermissions(
  configured: Record<string, unknown> | undefined,
  bridge: boolean,
  directory?: string,
): Record<string, unknown> | undefined {
  if (!bridge) return configured
  const media = resolvePath(mediaRoot())
  const allow = Array.isArray(configured?.allow)
    ? configured!.allow.filter((value): value is string => typeof value === "string")
    : []
  for (const rule of [`mcp(${MCP_SERVER}/*)`, `read_file(${media})`]) {
    if (!allow.includes(rule)) allow.push(rule)
  }
  const deny = Array.isArray(configured?.deny)
    ? configured!.deny.filter((value): value is string => typeof value === "string")
    : []
  const candidates = [directory, homedir(), ...MEDIA_DENY_ROOTS].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  )
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const resolved = resolvePath(candidate)
    if (seen.has(resolved) || isSameOrParent(resolved, media)) continue
    seen.add(resolved)
    const rule = `read_file(${resolved})`
    if (!deny.includes(rule)) deny.push(rule)
  }
  return { ...(configured ?? {}), allow, ...(deny.length > 0 ? { deny } : {}) }
}

function launchConfig(
  settings: AgySettings,
  request: ModelRequest,
  conversationID: string | undefined,
  agentName: string | undefined,
  gateway: AgyToolGateway,
  bridge: boolean,
  accountID: string = SYSTEM_ACCOUNT,
): {
  binary: string
  cwd: string
  model: string
  mode?: "plan" | "accept-edits" | "auto"
  agent?: string
  settings?: Record<string, unknown>
  conversation?: string
  env?: Record<string, string>
  stripAmbientAuth?: boolean
} {
  const account = accountLaunchEnv(settings, accountID)
  const permissions = mergePermissions(settings.permissions, bridge, request.directory)
  const agySettings: Record<string, unknown> = { ...(settings.agySettings ?? {}) }
  if (permissions) agySettings.permissions = permissions
  return {
    binary: settings.binary,
    cwd: request.directory,
    model: request.model,
    // OpenCode's Plan agent is enforced by the tools OpenCode exposes. Do not
    // also put agy into its own plan mode, which would duplicate the policy.
    mode: settings.mode,
    agent: agentName ?? (bridge ? undefined : settings.agent),
    settings: Object.keys(agySettings).length > 0 ? agySettings : undefined,
    conversation: conversationID,
    env: launchEnv(bridge && request.sessionID ? gateway.env(request.sessionID) : undefined, account.env),
    ...(account.stripAmbientAuth === undefined ? {} : { stripAmbientAuth: account.stripAmbientAuth }),
  }
}

/**
 * Account environment for a turn. agy must read the same `.gemini/config` the
 * disposable agent file was written to (`agentFileDir`): added accounts link
 * it from their own HOME, and the system sign-in runs under the lightweight
 * `systemHome()` wrapper that links it too. Without the wrapper the system
 * sign-in reads the real `~/.gemini/config`, never sees the agent file and
 * agy exits with `unknown agent`. The wrapper keeps the real keyring (D-Bus
 * untouched) and the real `antigravity-cli` data, so sign-in and saved
 * conversations are unchanged; ambient API keys are kept as the user set them.
 */
function accountLaunchEnv(
  settings: AgySettings,
  accountID: string,
): { env: Record<string, string>; stripAmbientAuth?: boolean } {
  if (accountID === SYSTEM_ACCOUNT && agentFileDir(settings) !== undefined) {
    return { env: accountEnv(SYSTEM_ACCOUNT, { isolatedConfig: true }), stripAmbientAuth: false }
  }
  return { env: accountEnv(accountID) }
}

/** Create or repair the HOME a launch for `accountID` points agy at. */
async function prepareLaunchHome(settings: AgySettings, accountID: string): Promise<void> {
  if (accountID === SYSTEM_ACCOUNT) {
    if (agentFileDir(settings) !== undefined) await prepareSystemHome()
    return
  }
  await prepareHome(accountID, { shareRealConfig: settings.nativePrompt })
}

function launchEnv(...parts: Array<Record<string, string> | undefined>): Record<string, string> | undefined {
  const merged = Object.assign({}, ...parts.filter(Boolean)) as Record<string, string>
  return Object.keys(merged).length > 0 ? merged : undefined
}

/**
 * Where the disposable agent file must live: the config directory agy actually
 * reads. Account HOMEs link `.gemini/config` to the managed config, so the file
 * must not be written to the user's real `~/.gemini/config` (agy would answer
 * `unknown agent` and exit).
 */
function agentFileDir(settings: AgySettings): string | undefined {
  return settings.nativePrompt ? undefined : managedConfigDir()
}

/**
 * The account for a new agy process: the one selected in OpenCode/OpenChamber
 * while it has quota for the model, otherwise the session's current one, then
 * the next account that has quota. Never follows an account change made in
 * agy or the Antigravity app: added accounts keep their own sign-in.
 */
async function pickAccount(
  model: string,
  current: string | undefined,
  binary: string,
  selected?: string,
): Promise<string> {
  let enabled: Awaited<ReturnType<typeof listAccounts>>
  try {
    if (selected) await setSelectedAccount(selected).catch(() => {})
    enabled = (await listAccounts()).filter((account) => !account.disabled)
  } catch {
    return selected ?? current ?? SYSTEM_ACCOUNT
  }
  if (enabled.length <= 1) return enabled[0]?.id ?? SYSTEM_ACCOUNT
  // Keep the cached quota reasonably fresh without delaying the turn.
  void refreshQuotas({ binary, maxAgeMs: 10 * 60 * 1000 }).catch(() => {})
  const chosen = await chooseAccount(model, { current, preferred: selected }).catch(() => undefined)
  const id =
    chosen?.id ??
    enabled.find((account) => account.id === selected)?.id ??
    enabled.find((account) => account.id === current)?.id ??
    enabled[0].id
  await setActiveAccount(id).catch(() => {})
  return id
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
  // OpenCode runs one plugin instance per project location. Each instance may
  // only stop the sessions it started; stopAll() on one location's dispose
  // must not kill another location's warm agy processes.
  private readonly owned = new Set<string>()

  /** Agent files of live processes in any instance, kept by cleanupAgentFiles(). */
  static agentPathInUse(path: string): boolean {
    for (const entry of AgyRunner.entries.values()) if (entry.agentPath === path) return true
    return false
  }

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly store: SessionStore,
    private readonly settings: () => Promise<AgySettings>,
    private readonly gateway: AgyToolGateway,
    private readonly bridge: boolean,
    /** The account selected in OpenCode/OpenChamber, when known. */
    private readonly selectedAccount: () => Promise<string | undefined> = async () => undefined,
    private readonly snapshots: ConversationSnapshots = new ConversationSnapshots(),
    private readonly resolveConversationsDir: (accountID: string) => string = conversationsDir,
  ) {}

  private async account(model: string, current: string | undefined, binary: string): Promise<string> {
    const selected = await this.selectedAccount().catch(() => undefined)
    return pickAccount(model, current, binary, selected)
  }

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

  /**
   * Missed turns from other providers after `knownUsers` user messages:
   * undefined when there are none, "rebuild" when they are too large for one
   * agy message (the conversation is then rebuilt losslessly). State written
   * before catch-up existed has no `seen` and keeps the old behavior.
   */
  private async catchUp(
    prompt: LanguageModelV3Prompt,
    knownUsers: number,
    seen: string[] | undefined,
    sessionID: string,
  ): Promise<{ text: string; keys: string[] } | "rebuild" | undefined> {
    if (!seen) return undefined
    const caught = await catchUp(prompt, knownUsers, new Set(seen), sessionID)
    if (!caught) return undefined
    if ("tooLarge" in caught) return "rebuild"
    if (process.env.AGY_AGENT_DEBUG) {
      console.error("[agy-agent] catch-up", JSON.stringify({ sessionID, knownUsers, keys: caught.keys.length, chars: caught.text.length }))
    }
    return caught
  }

  private agentPathFor(entry: Entry | undefined): string | undefined {
    return entry?.agentPath
  }

  private async runPrimary(request: ModelRequest, retry?: Retry): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    const users = await promptUserTexts(request.prompt, sessionID)
    const pending = retry ? false : this.gateway.hasPending(sessionID)

    let entry = AgyRunner.entries.get(sessionID)
    const previousAccount = entry?.accountID
    let continuation = false
    let resumedSpeculative = false
    let text = ""
    let conversationID: string | undefined
    let accountID: string | undefined
    // What agy will have seen once this request's text is delivered.
    let seen: string[] = state?.seen ?? promptKeys(request.prompt)

    if (retry) {
      conversationID = retry.conversationID
      text = retry.text
      accountID = retry.accountID
      seen = retry.conversationID ? (retry.seen ?? seen) : promptKeys(request.prompt)
    } else if (pending) {
      if (!entry || !entry.process.alive) {
        // The warm process died while a tool was running. There is no harness
        // left to receive the result; start a fresh conversation with the
        // transcript, including the tool result, so the work is not lost.
        this.gateway.clear(sessionID, "The Antigravity CLI process ended before the tool result arrived.")
        await this.closeEntry(sessionID)
        entry = undefined
        conversationID = undefined
        text = await prepareCheckpoint(request.prompt, sessionID)
        seen = promptKeys(request.prompt)
      } else {
        const resolved = this.gateway.resolve(sessionID, request.prompt)
        if (resolved.resolved === 0) {
          this.gateway.clear(sessionID, "OpenCode did not provide a result for the pending tool call.")
          await this.closeEntry(sessionID)
          entry = undefined
          text = await prepareCheckpoint(request.prompt, sessionID)
          seen = promptKeys(request.prompt)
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
          accountID = entry.accountID
          entry.process.resume()
        }
      }
    } else {
      accountID = await this.account(request.model, previousAccount, settings.binary)
      const sameDirectory = state !== undefined && state.directory === request.directory
      const sameConversation = sameDirectory && !state.interrupted && isPrefix(state.users, users)
      const resume = sameConversation && users.length > state!.users.length
      if (resume) {
        conversationID = state!.conversationID
        text = users.slice(state!.users.length).join("\n\n")
        // Turns answered by another provider meanwhile reach agy as a
        // checkpoint before the new message, in the same conversation.
        const caught = await this.catchUp(request.prompt, state!.users.length, state!.seen, sessionID)
        if (caught === "rebuild") {
          conversationID = undefined
          text = await prepareCheckpoint(request.prompt, sessionID)
          seen = promptKeys(request.prompt)
        } else if (caught) {
          text = caught.text
          seen = [...(state!.seen ?? []), ...caught.keys]
        }
        // Switching model/effort on the same --conversation works natively in
        // agy (including Gemini <-> Claude), preserving full history without
        // replay. Mark speculative so any unexpected error before output falls
        // back to prepareCheckpoint().
        resumedSpeculative = state!.model !== request.model
      } else if (sameDirectory && users.length > 1) {
        // Undo, edit, regenerate, or post-abort retry: stop any warm agy
        // process so SQLite releases the conversation files, then restore an
        // opaque snapshot for the longest matching strict user-message prefix
        // to preserve both history and prompt cache.
        if (entry) {
          const oldPath = this.agentPathFor(entry)
          await this.closeEntry(sessionID)
          await removeAgentFile(oldPath)
          entry = undefined
        }
        const rewound = await this.snapshots.restorePrefix(
          sessionID,
          state!.conversationID,
          users,
          this.resolveConversationsDir(accountID),
        )
        if (rewound) {
          conversationID = state!.conversationID
          text = users.slice(rewound.prefixLength).join("\n\n")
          resumedSpeculative = true
          const caught = await this.catchUp(request.prompt, rewound.prefixLength, state!.seen, sessionID)
          if (caught === "rebuild") {
            conversationID = undefined
            text = await prepareCheckpoint(request.prompt, sessionID)
            seen = promptKeys(request.prompt)
          } else if (caught) {
            text = caught.text
            seen = [...(state!.seen ?? []), ...caught.keys]
          }
          if (process.env.AGY_AGENT_DEBUG) {
            console.error(
              "[agy-agent] rewind",
              JSON.stringify({ sessionID, conversationID, prefixLength: rewound.prefixLength, totalUsers: users.length }),
            )
          }
        } else {
          conversationID = undefined
          text = await prepareCheckpoint(request.prompt, sessionID)
          seen = promptKeys(request.prompt)
        }
      } else {
        conversationID = undefined
        text =
          users.length > 1
            ? await prepareCheckpoint(request.prompt, sessionID)
            : users[users.length - 1] ?? flattenPrompt(request.prompt)
        seen = promptKeys(request.prompt)
      }
    }

    if (!continuation && !text.trim()) {
      throw new Error("There is no text to send to Antigravity CLI.")
    }

    // Build the disposable custom agent only for a new conversation/step. A
    // continuation reuses the agent that the parked process is already running.
    // `read_file` is included solely for staged images/media under mediaRoot();
    // mergePermissions() denies read_file on the workspace and system paths.
    let agent: AgentFile | undefined
    if (!continuation) {
      const body = agentBody({
        nativePrompt: settings.nativePrompt,
        base: request.base,
        role: settings.includeHost ? request.role : "",
        instructions: settings.includeHost ? request.instructions : "",
        environment: request.environment,
        tools: request.tools,
        serverName: MCP_SERVER,
        mediaDir: mediaRoot(),
      })
      agent = await ensureAgentFile({
        sessionID,
        body,
        isolated: !settings.nativePrompt,
        tools: ["read_file"],
        configDir: agentFileDir(settings),
      })
    }

    accountID ??= await this.account(request.model, previousAccount, settings.binary)
    await prepareLaunchHome(settings, accountID).catch(() => {})
    const launch = launchConfig(settings, request, conversationID, agent?.name, this.gateway, true, accountID)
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
      if (agent) {
        agent = await ensureAgentFile({
          sessionID,
          body: agent.body,
          isolated: agent.isolated,
          tools: agent.tools,
          configDir: agent.configDir,
        })
      }
      entry = {
        process: new AgyProcess(launch),
        configKey: key,
        lastUsed: Date.now(),
        agentPath: agent?.path,
        accountID,
      }
      AgyRunner.entries.set(sessionID, entry)
      this.owned.add(sessionID)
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

    entry.active = true
    const current = entry
    // Whether this attempt already produced anything the user saw; decides
    // what a quota retry on another account resends.
    let emitted = false
    // The assistant text of this request, as OpenCode will store it; its key
    // tells a later turn that agy wrote it (see catchUp()).
    let reply = ""
    const onEvent = (event: AgyEvent) => {
      if (event.event === "step_update") {
        emitted = true
        const step = event.step_update
        if ((step.step_type === "agent_response" || (!step.step_type && step.text_delta)) && typeof step.text_delta === "string") {
          reply += step.text_delta
        }
      }
      request.onEvent(event)
    }
    this.gateway.register(sessionID, request.tools, {
      emit: (call) => {
        emitted = true
        ;(request.onToolCall ?? (() => {}))(call)
      },
      park: () => current.process.park(),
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
        onEvent,
      })
      const conversation = entry.process.conversationID ?? conversationID
      // Keep state.users in sync when OpenCode inserts a synthetic user message
      // (such as "Attached media from tool result:") during a tool continuation.
      const resultUsers =
        continuation && state?.users
          ? isPrefix(state.users, users) && users.length >= state.users.length
            ? users
            : state.users
          : users

      if (outcome === "tools") {
        if (conversation) {
          const next: ConversationState = {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users: resultUsers,
            seen: withReply(seen, reply),
            lastUsage: entry.process.stepUsage ?? state?.lastUsage,
            interrupted: false,
            updatedAt: Date.now(),
          }
          await this.store.set(sessionID, next)
        }
        // A step whose usage was already reported (no new response since)
        // adds nothing.
        const fresh = entry.process.stepUsage !== entry.reportedUsage ? entry.process.stepUsage : undefined
        const step = usageDelta(fresh, undefined, true)
        entry.reportedSum = addUsage(entry.reportedSum, fresh)
        entry.reportedUsage = entry.process.stepUsage
        entry.parkedAt = Date.now()
        // A parked turn is still busy: do not start the idle timer until the
        // tool result continues it (or a reaper stops an abandoned session).
        // Detach this step's stream now; a late parallel tool call is queued
        // and flushed by the next register() instead of hitting a closed stream.
        this.gateway.finishStep(sessionID, true)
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
      if (status === "ERROR" && !request.signal?.aborted) {
        const tried = [...(retry?.tried ?? []), accountID]
        const message = result.error ?? ""
        const diagnosticText = [message, entry.process.diagnostics].filter(Boolean).join("\n")
        const classified = classifyAgyFailure(diagnosticText)
        const switchableAccountError =
          classified.code === "agy.quota" ||
          classified.code === "agy.auth" ||
          classified.code === "agy.verification" ||
          classified.code === "agy.subscription"
        if (switchableAccountError && tried.length <= MAX_ACCOUNT_RETRIES) {
          if (classified.code === "agy.quota") {
            await markExhausted(accountID, request.model, diagnosticText).catch(() => {})
          } else {
            await markUnavailable(accountID, classified.code, classified.message).catch(() => {})
          }
          const next = await chooseAccount(request.model, { exclude: tried, force: true }).catch(() => undefined)
          if (next) {
            if (process.env.AGY_AGENT_DEBUG) {
              console.error(
                "[agy-agent] account switch",
                JSON.stringify({ sessionID, reason: classified.code, from: accountID, to: next.id }),
              )
            }
            await setActiveAccount(next.id).catch(() => {})
            const nothingYet = !emitted && !continuation
            const original = retry ? retry.text : text
            const retryText = conversation ? switchNote(nothingYet ? original : undefined) : original
            this.gateway.clear(sessionID, "The Antigravity account could not serve this turn; retrying on another account.")
            await this.closeEntry(sessionID)
            const output = await this.runPrimary(request, {
              accountID: next.id,
              conversationID: conversation,
              text: retryText,
              tried,
              seen,
            })
            // Usage reported by the failed attempt still counts.
            const failed = finalUsage(result.usage, current.process.stepUsage, current.reportedUsage, current.reportedSum)
            output.usage = {
              input: output.usage.input + failed.input,
              cacheRead: output.usage.cacheRead + failed.cacheRead,
              output: output.usage.output + failed.output,
              thinking: output.usage.thinking + failed.thinking,
              raw: output.usage.raw,
            }
            return output
          }
        }
        const shouldFallbackFresh =
          (resumedSpeculative || classified.code === "agy.corrupt_conversation") &&
          !emitted &&
          !continuation &&
          !retry?.freshFallback
        if (shouldFallbackFresh) {
          if (process.env.AGY_AGENT_DEBUG) {
            console.error(
              "[agy-agent] recovering on fresh conversation with checkpoint",
              JSON.stringify({ sessionID, reason: classified.code, error: result.error }),
            )
          }
          this.gateway.clear(sessionID, "Retrying on a fresh Antigravity conversation.")
          await this.closeEntry(sessionID)
          const fallbackText =
            users.length > 1
              ? await prepareCheckpoint(request.prompt, sessionID)
              : users[users.length - 1] ?? flattenPrompt(request.prompt)
          return this.runPrimary(request, {
            accountID,
            conversationID: undefined,
            text: fallbackText,
            tried: retry?.tried ?? [],
            freshFallback: true,
          })
        }
      }
      if (status === "SUCCESS" || status === "CANCELED" || status === "INTERRUPTED") {
        if (conversation) {
          const next: ConversationState = {
            conversationID: conversation,
            model: request.model,
            directory: request.directory,
            users: resultUsers,
            seen: withReply(seen, result.response && result.response.startsWith(reply) ? result.response : reply),
            lastUsage: result.usage ?? state?.lastUsage,
            interrupted: status !== "SUCCESS",
            updatedAt: Date.now(),
          }
          await this.store.set(sessionID, next)
          if (status === "SUCCESS") {
            await this.snapshots.capture(sessionID, conversation, resultUsers, this.resolveConversationsDir(accountID))
          }
        }
      } else if (state?.conversationID) {
        // Keep prior conversationID marked interrupted so a saved prefix
        // snapshot can still rewind on the next turn.
        await this.store.set(sessionID, { ...state, interrupted: true, updatedAt: Date.now() })
      } else {
        await this.store.remove(sessionID)
      }
      const usage = finalUsage(result.usage, entry.process.stepUsage, entry.reportedUsage, entry.reportedSum)
      entry.reportedUsage = undefined
      entry.reportedSum = undefined
      entry.parkedAt = undefined
      this.armIdle(sessionID, entry, settings.idleMinutes)
      this.gateway.finishStep(sessionID, false)
      return { kind: "result", result, usage, conversationID: conversation }
    } catch (error) {
      if (
        resumedSpeculative &&
        !emitted &&
        !continuation &&
        !retry?.freshFallback &&
        !isAbortError(error) &&
        !request.signal?.aborted
      ) {
        if (process.env.AGY_AGENT_DEBUG) {
          console.error(
            "[agy-agent] speculative resume threw, falling back to checkpoint",
            JSON.stringify({ sessionID, error: String(error) }),
          )
        }
        this.gateway.clear(sessionID, "Retrying on a fresh Antigravity conversation.")
        await this.closeEntry(sessionID)
        entry = undefined
        const fallbackText =
          users.length > 1
            ? await prepareCheckpoint(request.prompt, sessionID)
            : users[users.length - 1] ?? flattenPrompt(request.prompt)
        return this.runPrimary(request, {
          accountID,
          conversationID: undefined,
          text: fallbackText,
          tried: retry?.tried ?? [],
          freshFallback: true,
        })
      }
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
      } else if (state?.conversationID) {
        await this.store.set(sessionID, { ...state, interrupted: true, updatedAt: Date.now() })
      } else {
        await this.store.remove(sessionID)
      }
      await this.closeEntry(sessionID)
      entry = undefined
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      current.active = false
    }
  }

  /** Pre-bridge behavior, kept as a fallback when the MCP gateway cannot start. */
  private async runPrimaryNative(request: ModelRequest): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    const users = await promptUserTexts(request.prompt, sessionID)
    let entry = AgyRunner.entries.get(sessionID)
    const accountID = await this.account(request.model, entry?.accountID, settings.binary)
    const sameDirectory = state !== undefined && state.directory === request.directory
    const sameConversation = sameDirectory && !state.interrupted && isPrefix(state.users, users)
    const resume = sameConversation && users.length > state!.users.length
    let conversationID: string | undefined

    const host = settings.includeHost ? request.host : ""
    let text: string
    if (resume) {
      conversationID = state!.conversationID
      text = users.slice(state!.users.length).join("\n\n")
    } else if (sameDirectory && users.length > 1) {
      if (entry) {
        await this.closeEntry(sessionID)
        entry = undefined
      }
      const rewound = await this.snapshots.restorePrefix(
        sessionID,
        state!.conversationID,
        users,
        this.resolveConversationsDir(accountID),
      )
      if (rewound) {
        conversationID = state!.conversationID
        text = users.slice(rewound.prefixLength).join("\n\n")
      } else {
        const body = await prepareCheckpoint(
          request.prompt,
          sessionID,
          Math.max(8_000, DEFAULT_CHECKPOINT_INLINE_CHARS - host.length),
        )
        text = [host, body].filter(Boolean).join("\n\n")
      }
    } else {
      const body =
        users.length > 1
          ? await prepareCheckpoint(request.prompt, sessionID, Math.max(8_000, DEFAULT_CHECKPOINT_INLINE_CHARS - host.length))
          : users[users.length - 1] ?? flattenPrompt(request.prompt)
      text = [host, body].filter(Boolean).join("\n\n")
    }
    if (!text.trim()) throw new Error("There is no text to send to Antigravity CLI.")

    await prepareLaunchHome(settings, accountID).catch(() => {})
    const launch = launchConfig(settings, request, conversationID, undefined, this.gateway, false, accountID)
    const key = configKey(launch)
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
      entry = { process: new AgyProcess(launch), configKey: key, lastUsed: Date.now(), accountID }
      AgyRunner.entries.set(sessionID, entry)
      this.owned.add(sessionID)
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
          if (status === "SUCCESS") {
            await this.snapshots.capture(sessionID, conversation, users, this.resolveConversationsDir(accountID))
          }
        }
      } else if (state?.conversationID) {
        await this.store.set(sessionID, { ...state, interrupted: true, updatedAt: Date.now() })
      } else {
        await this.store.remove(sessionID)
      }
      return {
        kind: "result",
        result,
        usage: finalUsage(result.usage, entry.process.stepUsage, undefined, undefined),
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
      } else if (state?.conversationID) {
        await this.store.set(sessionID, { ...state, interrupted: true, updatedAt: Date.now() })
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

  /**
   * Title, compaction and generate requests: a throwaway process, like Claude
   * Agent's utility calls. With the bridge it runs an isolated agent with no
   * tools whose system prompt is the request's own system messages, so agy's
   * native tools, prompt and ambient skills never take part.
   */
  private async runOnce(request: ModelRequest): Promise<RunOutput> {
    const settings = await this.settings()
    const isolated = this.bridge
    const text = flattenPrompt(request.prompt, undefined, isolated)
    if (!text.trim()) throw new Error("There is no text to send to Antigravity CLI.")
    const agent = isolated
      ? await ensureAgentFile({
          sessionID: request.sessionID ?? "utility",
          body: utilityBody(request.prompt),
          isolated: true,
          unique: true,
          configDir: agentFileDir(settings),
        })
      : undefined
    const createdConversations: Array<{ conversationID: string; accountID: string }> = []
    try {
      const tried: string[] = []
      let accountID = await this.account(request.model, undefined, settings.binary)
      for (;;) {
        await prepareLaunchHome(settings, accountID).catch(() => {})
        const launch = launchConfig(settings, request, undefined, agent?.name, this.gateway, false, accountID)
        const { result, conversationID, stepUsage } = await runAgyOnce(launch, text, {
          signal: request.signal,
          timeoutMs: settings.timeoutMinutes * 60_000,
          onEvent: request.onEvent,
        })
        if (conversationID) createdConversations.push({ conversationID, accountID })
        tried.push(accountID)
        if (result.status === "ERROR" && !request.signal?.aborted && tried.length <= MAX_ACCOUNT_RETRIES) {
          const classified = classifyAgyFailure(result.error ?? "")
          const switchable =
            classified.code === "agy.quota" ||
            classified.code === "agy.auth" ||
            classified.code === "agy.verification" ||
            classified.code === "agy.subscription"
          if (switchable) {
            if (classified.code === "agy.quota") {
              await markExhausted(accountID, request.model, result.error).catch(() => {})
            } else {
              await markUnavailable(accountID, classified.code, classified.message).catch(() => {})
            }
            const next = await chooseAccount(request.model, { exclude: tried, force: true }).catch(() => undefined)
            if (next) {
              await setActiveAccount(next.id).catch(() => {})
              accountID = next.id
              continue
            }
          }
        }
        return { kind: "result", result, usage: finalUsage(result.usage, stepUsage, undefined, undefined), conversationID }
      }
    } finally {
      await removeAgentFile(agent?.path)
      await Promise.all(
        createdConversations.map((item) =>
          cleanupConversationFiles(item.conversationID, this.resolveConversationsDir(item.accountID)),
        ),
      )
    }
  }

  private armIdle(sessionID: string, entry: Entry, minutes: number, force = false): void {
    if (entry.process.parked && !force) return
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
    this.owned.delete(sessionID)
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
   * OpenCode stopped running the session (succeeded, failed or interrupted).
   * A turn parked on a tool call has no idle timer, because subagents and
   * permission prompts can outlast it; once OpenCode is no longer running the
   * session, start it, as Claude Agent's `idle()` does.
   */
  async idle(sessionID: string): Promise<void> {
    if (!this.owned.has(sessionID)) return
    const entry = AgyRunner.entries.get(sessionID)
    if (!entry?.process.parked || entry.active) return
    const settings = await this.settings()
    this.armIdle(sessionID, entry, settings.idleMinutes, true)
  }

  /**
   * Stop warm processes whose OpenCode session no longer exists. This backs up
   * the `session.deleted` event, which can be missed across a plugin reload.
   */
  async reap(): Promise<void> {
    for (const [sessionID, entry] of AgyRunner.entries) {
      if (!this.owned.has(sessionID) || AgyRunner.entries.get(sessionID) !== entry) continue
      try {
        await this.ctx.session.get({ sessionID })
      } catch {
        await this.closeEntry(sessionID)
        await this.store.remove(sessionID)
        await this.snapshots.removeSession(sessionID)
        continue
      }
      // A tool call abandoned for a long time keeps agy parked. Stop it so a
      // dead conversation cannot hold a process forever.
      if (entry.parkedAt && Date.now() - entry.parkedAt > 30 * 60 * 1000) {
        await this.closeEntry(sessionID)
      }
    }
  }

  async pruneSnapshots(): Promise<void> {
    await this.snapshots.prune()
  }

  async stopSession(sessionID: string): Promise<void> {
    await this.closeEntry(sessionID)
    await this.store.remove(sessionID)
    await this.snapshots.removeSession(sessionID)
  }

  async stopAll(): Promise<void> {
    const ids = [...this.owned]
    await Promise.all(ids.map((id) => this.closeEntry(id)))
    for (const id of ids) AgyRunner.locks.delete(id)
  }
}
