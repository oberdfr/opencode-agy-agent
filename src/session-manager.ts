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
  CONTINUE_NOTE,
  DEFAULT_CHECKPOINT_INLINE_CHARS,
  catchUpText,
  flattenPrompt,
  historyPartText,
  mediaRoot,
  prepareCheckpoint,
  renderGroups,
  renderUsers,
  saveTranscript,
} from "./prompt.js"
import type { AgySettings } from "./settings.js"
import { ConversationSnapshots, cleanupConversationFiles, conversationExists, conversationsDir } from "./snapshots.js"
import { SessionStore, type ConversationState } from "./state.js"
import {
  branchPoint,
  buildHistory,
  decide,
  groups,
  annotationText,
  replyHash,
  snapKey,
  type Annotation,
  type Checkpoint,
  type Decision,
  type Group,
  type ReplyToolCall,
  type SyncRecord,
} from "./sync.js"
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

/** A transparent retry on another account, or a rebuild after a failed resume. */
interface Retry {
  accountID: string
  tried: string[]
  /** Keep the conversation and send this text (account switch). */
  switchTo?: {
    conversationID?: string
    text: string
    base: Checkpoint[]
    snaps: Map<number, string>
    notes?: Map<number, Annotation>
  }
  /** Rebuild a fresh conversation from the whole prompt. */
  fresh?: boolean
}

/** What a request delivers to agy, decided before any process is touched. */
interface Plan {
  kind: Decision["kind"] | "switch" | "rebuild"
  /** Conversation to resume; undefined starts a new one. */
  conversationID?: string
  /** Record of what agy has once the plan's conversation is (re)opened. */
  base: Checkpoint[]
  /** Groups of the prompt delivered as history turns before the request (agy answers OK). */
  parts: Array<{ text: string; through: number }>
  /** The text of the request's own turn. */
  text: string
  /** Snapshot to put back before resuming (a branch). */
  restore?: string
  /** A failure before any output falls back to a rebuild. */
  speculative: boolean
  /** Annotations of agy's replies delivered with this request, by group index. */
  notes?: Map<number, Annotation>
  /** Recorded replies whose annotation is not delivered by this request. */
  keep?: Set<number>
}

/** Put annotation notes before the first message this plan sends. */
function preface(plan: Plan, notes: readonly string[], annotations: readonly Annotation[]): Plan {
  if (notes.length === 0) return plan
  const text = annotationText(notes)
  const next: Plan = { ...plan, parts: plan.parts.map((part) => ({ ...part })), notes: new Map(annotations.map((item) => [item.index, item])) }
  const first = next.parts.find((part) => part.through !== GENESIS)
  if (first) first.text = `${text}\n\n${first.text}`
  else next.text = next.text ? `${text}\n\n${next.text}` : text
  return next
}

/** agy's reply in this step as the record keeps it. */
function ownReply(text: string, calls: readonly ReplyToolCall[]): { hash: string; text: string } | undefined {
  const hash = replyHash(text, calls)
  return hash ? { hash, text } : undefined
}

const MAX_ACCOUNT_RETRIES = 8

/**
 * agy truncates a single `<USER_REQUEST>` past ~24k tokens. A catch-up up to
 * this size goes in one message; longer history is delivered in parts.
 */
export const MESSAGE_LIMIT = DEFAULT_CHECKPOINT_INLINE_CHARS
/** Above this many history parts the oldest part points at a saved transcript. */
export const MAX_HISTORY_PARTS = 8
/**
 * Unseen history up to this size rides inline with the user's message; more
 * is delivered as history parts first, which become branch points.
 */
export const CONSOLIDATE_CHARS = 16_000
/** A history part that only opens the conversation; its snapshot is the session's genesis. */
const GENESIS = -2
const GENESIS_TEXT =
  "This conversation continues an OpenCode session. Its history follows in the next messages. Do not call tools. Reply with exactly: OK"

/** Index of the first group that starts at or after prompt index `start`. */
function startIndex(list: readonly Group[], start: number): number {
  const index = list.findIndex((group) => group.start >= start)
  return index < 0 ? list.length : index
}

/** Tool-result ids of a group. */
function toolResultIDs(prompt: LanguageModelV3Prompt, group: Group): string[] {
  const ids: string[] = []
  for (const message of prompt.slice(group.start, group.end)) {
    if (message.role !== "tool") continue
    for (const part of message.content) if (part.type === "tool-result") ids.push(part.toolCallId)
  }
  return ids
}

/** Where the prompt stopped matching the record (debug output). */
function firstMismatch(prompt: LanguageModelV3Prompt, list: readonly Group[], history: readonly Checkpoint[] | undefined) {
  if (!history) return undefined
  for (let i = 0; i < history.length; i++) {
    if (list[i]?.hash === history[i].hash) continue
    const text = list[i] ? (renderGroups(prompt, [list[i]])[0] ?? "") : ""
    return { index: i, role: list[i]?.role, recorded: history.length, tail: JSON.stringify(text.slice(-120)) }
  }
  return undefined
}

function debug(label: string, value: unknown): void {
  if (process.env.AGY_AGENT_DEBUG) console.error(`[agy-agent] ${label}`, JSON.stringify(value))
}

/**
 * Split unseen history into agy turns. Every group stays whole when it fits;
 * a larger one is cut into consecutive pieces. `through` is the last group a
 * part completes (a snapshot can be taken there), or -1 for a partial group.
 */
export function packHistory(
  turns: ReadonlyArray<{ text: string; index: number }>,
  budget: number,
): Array<{ turns: string[]; through: number }> {
  const chunks: Array<{ turns: string[]; through: number; size: number }> = []
  let current: { turns: string[]; through: number; size: number } | undefined
  for (const turn of turns) {
    if (turn.text.length > budget) {
      if (current) chunks.push(current)
      current = undefined
      for (let offset = 0; offset < turn.text.length; offset += budget) {
        const last = offset + budget >= turn.text.length
        chunks.push({ turns: [turn.text.slice(offset, offset + budget)], through: last ? turn.index : -1, size: budget })
      }
      continue
    }
    if (current && current.size + turn.text.length + 1 > budget) {
      chunks.push(current)
      current = undefined
    }
    current ??= { turns: [], through: turn.index, size: 0 }
    current.turns.push(turn.text)
    current.through = turn.index
    current.size += turn.text.length + 1
  }
  if (current) chunks.push(current)
  return chunks.map(({ turns, through }) => ({ turns, through }))
}

/**
 * Record of a state written before fingerprints existed: the groups up to the
 * last user message agy received count as seen. No snapshot can be trusted.
 */
function legacyHistory(prompt: LanguageModelV3Prompt, users: readonly string[] | undefined): Checkpoint[] | undefined {
  if (!users || users.length === 0) return undefined
  const list = groups(prompt)
  let seenUsers = 0
  let end = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i].role === "user") {
      if (seenUsers === users.length) break
      seenUsers++
    }
    end = i + 1
  }
  if (seenUsers < users.length) return undefined
  return list.slice(0, end).map((group) => ({ hash: group.hash }))
}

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

  private agentPathFor(entry: Entry | undefined): string | undefined {
    return entry?.agentPath
  }

  /** The continuity record of a state, when it belongs to this request's directory. */
  private record(request: ModelRequest, state: ConversationState | undefined): SyncRecord | undefined {
    if (!state || state.directory !== request.directory) return undefined
    return {
      history: state.history ?? legacyHistory(request.prompt, state.users),
      interrupted: state.interrupted,
      ownsReply: state.ownsReply,
    }
  }

  /**
   * Decide what agy must receive for this request: Claude Agent's `prepare`.
   * Continue or catch up in the same conversation; branch from the last
   * matching snapshot when the history changed; otherwise a fresh conversation
   * with the whole prompt.
   */
  private async plan(
    request: ModelRequest,
    state: ConversationState | undefined,
    accountID: string,
    entry: Entry | undefined,
    forceFresh: boolean,
  ): Promise<Plan> {
    const sessionID = request.sessionID!
    const list = groups(request.prompt)
    const record = this.record(request, state)
    const decision: Decision = forceFresh ? { kind: "fresh", start: 0 } : decide(request.prompt, record)
    const convDir = this.resolveConversationsDir(accountID)
    if (state && record && (decision.kind === "continue" || decision.kind === "catch-up")) {
      const live = entry?.process.alive === true && entry.process.conversationID === state.conversationID
      if (live || (await conversationExists(state.conversationID, convDir))) {
        const plan = await this.delivery(request, decision.kind, list, startIndex(list, decision.start), {
          conversationID: state.conversationID,
          base: [...(record.history ?? [])],
          // A model or effort switch resumes the same conversation natively;
          // an unexpected failure before output falls back to a rebuild.
          speculative: state.model !== request.model,
        })
        const notes = decision.notes ?? []
        return preface(
          plan,
          notes.map((note) => note.note),
          notes,
        )
      }
      debug("conversation missing", { sessionID, conversationID: state.conversationID })
    }
    if (state && record && decision.kind === "changed") {
      const point = branchPoint(request.prompt, record)
      if (point && (await this.snapshots.has(sessionID, state.conversationID, point.snap))) {
        const plan = await this.delivery(request, "changed", list, startIndex(list, point.start), {
          conversationID: state.conversationID,
          base: point.history,
          restore: point.snap,
          speculative: true,
        })
        return preface(plan, point.notes, point.annotations)
      }
    }
    // Nothing to branch from: the whole prompt goes to an empty conversation.
    // A session that already had one restarts from its genesis snapshot, so
    // the conversation id and its prompt cache stay (a context plugin that
    // rewrites every turn would otherwise cost a cold conversation per turn).
    const kind = decision.kind === "changed" ? "rebuild" : "fresh"
    const sameDirectory = state !== undefined && state.directory === request.directory
    const genesis = sameDirectory && !forceFresh ? state?.genesis : undefined
    if (genesis && (await this.snapshots.has(sessionID, genesis.conversationID, genesis.snap))) {
      return this.delivery(request, kind, list, 0, {
        conversationID: genesis.conversationID,
        base: [],
        restore: genesis.snap,
        speculative: true,
      })
    }
    const plan = await this.delivery(request, kind, list, 0, { conversationID: undefined, base: [], speculative: false })
    if (sameDirectory) plan.parts.unshift({ text: GENESIS_TEXT, through: GENESIS })
    return plan
  }

  /** The turns that deliver the prompt from group `from` on (Claude Agent's `CatchUp.content`). */
  private async delivery(
    request: ModelRequest,
    kind: Plan["kind"],
    list: readonly Group[],
    from: number,
    options: Pick<Plan, "conversationID" | "base" | "restore" | "speculative">,
  ): Promise<Plan> {
    const sessionID = request.sessionID!
    const missed = list.slice(from)
    let last = -1
    missed.forEach((group, index) => {
      if (group.role !== "user") last = index
    })
    const users = renderUsers(request.prompt, missed.slice(last + 1), sessionID)
    const turns = missed
      .slice(0, last + 1)
      .map((group, offset) => ({ text: renderGroups(request.prompt, [group], sessionID)[0] ?? "", index: from + offset }))
      .filter((turn) => turn.text.length > 0)
    const plan: Plan = { kind, ...options, parts: [], text: users }
    if (turns.length === 0) return plan
    const historyChars = turns.reduce((sum, turn) => sum + turn.text.length + 1, 0)
    const whole = catchUpText(
      turns.map((turn) => turn.text),
      users,
    )
    if (historyChars <= CONSOLIDATE_CHARS && whole.length <= MESSAGE_LIMIT) return { ...plan, text: whole }

    // Longer history goes in its own turns. Each completes a group boundary
    // agy can later branch from, so a history that keeps changing after it
    // (a context plugin annotating every reply) never resends it.
    let chunks = packHistory(turns, MESSAGE_LIMIT - 2_000)
    const inline: string[] = []
    let note: string | undefined
    if (chunks.length > MAX_HISTORY_PARTS) {
      const dropped = chunks.slice(0, chunks.length - MAX_HISTORY_PARTS)
      const transcript = dropped.flatMap((chunk) => chunk.turns).join("\n")
      const path = await saveTranscript(sessionID, transcript)
      note = path
        ? `[The earliest ${transcript.length.toLocaleString("en-US")} characters of this history are saved at ${path}; read that file when you need them.]`
        : `[The earliest ${transcript.length.toLocaleString("en-US")} characters of this history were omitted.]`
      // agy's conversation will not hold those groups verbatim: no snapshot may claim it does.
      chunks = chunks.slice(-MAX_HISTORY_PARTS).map((chunk) => ({ ...chunk, through: -1 }))
    }
    return {
      ...plan,
      parts: chunks.map((chunk, index) => ({
        text: historyPartText(chunk.turns, index + 1, chunks.length, index === 0 ? note : undefined),
        through: chunk.through,
      })),
      text: inline.length > 0 ? catchUpText(inline, users) : users.trim() ? users : CONTINUE_NOTE,
    }
  }

  private async runPrimary(request: ModelRequest, retry?: Retry): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    const list = groups(request.prompt)

    let entry = AgyRunner.entries.get(sessionID)
    const previousAccount = entry?.accountID
    let continuation = false
    /** Content that arrived after the tool results of a parked turn; sent once that turn ends. */
    let follow: string | undefined
    let plan: Plan | undefined
    let accountID: string | undefined = retry?.accountID
    const snaps = new Map<number, string>(retry?.switchTo?.snaps ?? [])

    if (!retry && this.gateway.hasPending(sessionID)) {
      const record = this.record(request, state)
      const decision = decide(request.prompt, record)
      const parked = entry !== undefined && entry.process.alive && entry.process.parked
      if (parked && state && record && (decision.kind === "continue" || decision.kind === "catch-up")) {
        const resolved = this.gateway.resolve(sessionID, request.prompt)
        if (resolved.resolved > 0 && !resolved.aborted) {
          continuation = true
          accountID = entry!.accountID
          const delivered = new Set(resolved.ids)
          const rest = list
            .slice(startIndex(list, decision.start))
            .filter((group) => !(group.role === "tool" && toolResultIDs(request.prompt, group).every((id) => delivered.has(id))))
          if (rest.length > 0) {
            const base = list.indexOf(rest[0])
            const extra = await this.delivery(request, "catch-up", list, base, { base: [], speculative: false })
            follow = [...extra.parts.map((part) => part.text), extra.text].join("\n\n").trim() || undefined
          }
          plan = {
            kind: "continue",
            conversationID: entry!.process.conversationID ?? state.conversationID,
            base: [...(record.history ?? [])],
            parts: [],
            text: "",
            speculative: false,
            // A running turn cannot take a note: the next request delivers it.
            keep: new Set((decision.kind === "continue" || decision.kind === "catch-up" ? (decision.notes ?? []) : []).map((note) => note.index)),
          }
        } else {
          // A cancelled tool (a rejected permission included) or no result:
          // stop the parked turn. agy's conversation keeps the partial turn and
          // the next turn catches it up with OpenCode's results.
          this.gateway.clear(
            sessionID,
            resolved.aborted ? "The OpenCode turn was cancelled." : "OpenCode did not provide a result for the pending tool call.",
          )
          await this.closeEntry(sessionID)
          entry = undefined
        }
      } else {
        this.gateway.clear(sessionID, "The OpenCode history changed while this tool call was pending.")
        await this.closeEntry(sessionID)
        entry = undefined
      }
    }

    if (!plan) {
      accountID ??= await this.account(request.model, previousAccount, settings.binary)
      if (retry?.switchTo) {
        plan = {
          kind: "switch",
          conversationID: retry.switchTo.conversationID,
          base: retry.switchTo.base,
          parts: [],
          text: retry.switchTo.text,
          speculative: false,
          notes: retry.switchTo.notes,
        }
      } else {
        plan = await this.plan(request, state, accountID, entry, retry?.fresh === true)
      }
    }
    accountID ??= await this.account(request.model, previousAccount, settings.binary)
    const convDir = this.resolveConversationsDir(accountID)

    if (plan.restore && plan.conversationID) {
      // A branch: stop the process so SQLite releases the files, then put the
      // snapshot of the last matching boundary back.
      if (entry) {
        await this.closeEntry(sessionID)
        entry = undefined
      }
      const restored = await this.snapshots.restore(sessionID, plan.conversationID, plan.restore, convDir)
      if (!restored) plan = await this.delivery(request, "rebuild", list, 0, { base: [], speculative: false })
    }

    if (!continuation && !plan.text.trim() && plan.parts.length === 0) {
      throw new Error("There is no text to send to Antigravity CLI.")
    }
    debug("sync", {
      sessionID,
      kind: plan.kind,
      mismatch: process.env.AGY_AGENT_DEBUG ? firstMismatch(request.prompt, list, state?.history) : undefined,
      conversationID: plan.conversationID,
      restore: plan.restore,
      base: plan.base.length,
      groups: list.length,
      parts: plan.parts.length,
      chars: plan.text.length + plan.parts.reduce((sum, part) => sum + part.text.length, 0),
      follow: follow?.length,
    })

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

    await prepareLaunchHome(settings, accountID).catch(() => {})
    const launch = launchConfig(settings, request, plan.conversationID, agent?.name, this.gateway, true, accountID)
    debug("run", {
      sessionID,
      continuation,
      conversationID: plan.conversationID,
      agent: agent?.name,
      entry: entry ? { alive: entry.process.alive, parked: entry.process.parked, pid: entry.process.pid } : undefined,
      tools: request.tools.map((tool) => tool.name),
    })
    const key = configKey(launch)
    if (entry && !continuation) {
      const conversationChanged =
        (plan.conversationID !== undefined &&
          entry.process.conversationID !== undefined &&
          entry.process.conversationID !== plan.conversationID) ||
        (plan.conversationID !== undefined && !entry.process.hasConversation) ||
        (!plan.conversationID && entry.process.hasConversation)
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
    const timeoutMs = settings.timeoutMinutes * 60_000
    // Whether this attempt already produced anything the user saw; decides
    // what a quota retry on another account resends.
    let emitted = false
    // agy's reply in this step, as OpenCode will store it (see sync.ts).
    let reply = ""
    const calls: ReplyToolCall[] = []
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
    const register = () =>
      this.gateway.register(sessionID, request.tools, {
        emit: (call) => {
          emitted = true
          calls.push(call)
          ;(request.onToolCall ?? (() => {}))(call)
        },
        park: () => current.process.park(),
      })

    let genesis = state?.genesis
    const saveState = async (conversation: string, history: Checkpoint[], extra: Partial<ConversationState> = {}) => {
      await this.store.set(sessionID, {
        conversationID: conversation,
        model: request.model,
        directory: request.directory,
        history,
        lastUsage: extra.lastUsage ?? state?.lastUsage,
        interrupted: extra.interrupted ?? false,
        ...(genesis && genesis.conversationID === conversation ? { genesis } : {}),
        updatedAt: Date.now(),
      })
    }

    try {
      let outcome: "tools" | AgyResult | undefined
      let partFailed = false
      // History parts first: agy answers each with OK, and the boundary it
      // completes becomes a branch point, so the next change does not resend it.
      if (plan.parts.length > 0) {
        this.gateway.reject(sessionID, request.tools, "OpenCode tools are not available while history is restored. Reply with OK.")
        for (const part of plan.parts) {
          entry.process.begin(part.text, { timeoutMs, startupTimeoutMs: (settings.startupTimeoutSeconds ?? 45) * 1000 })
          const result = await entry.process.readStep({ signal: request.signal, timeoutMs })
          if (result === "tools") throw new Error("Antigravity CLI waited for a tool while history was restored.")
          if ((result.status ?? "SUCCESS") !== "SUCCESS") {
            outcome = result
            partFailed = true
            break
          }
          const conversation = entry.process.conversationID
          debug("history part", { sessionID, conversation, through: part.through, chars: part.text.length, usage: result.usage })
          if (conversation && part.through === GENESIS) {
            const snap = snapKey(conversation, [])
            if (await this.snapshots.capture(sessionID, conversation, snap, convDir)) genesis = { conversationID: conversation, snap }
            continue
          }
          if (!conversation || part.through < 0) continue
          const prefix = list.slice(0, part.through + 1).map((group) => ({ hash: group.hash }))
          const snap = snapKey(conversation, prefix)
          if (await this.snapshots.capture(sessionID, conversation, snap, convDir)) snaps.set(part.through, snap)
          const partial = buildHistory({
            prompt: request.prompt.slice(0, list[part.through].end) as LanguageModelV3Prompt,
            previous: plan.base,
            snaps,
            notes: plan.notes,
          })
          await saveState(conversation, partial)
          plan.base = partial
        }
      }
      register()
      if (!outcome) {
        if (continuation) {
          entry.process.resume()
        } else {
          entry.process.begin(plan.text, { signal: request.signal, timeoutMs, startupTimeoutMs: (settings.startupTimeoutSeconds ?? 45) * 1000 })
        }
        outcome = await entry.process.readStep({ signal: request.signal, timeoutMs, onEvent })
        // Content that arrived with the tool results goes in once the turn ends,
        // as Claude Agent's steering message would.
        if (follow && outcome !== "tools" && (outcome.status ?? "SUCCESS") === "SUCCESS") {
          debug("follow-up", { sessionID, chars: follow.length })
          reply += outcome.response && outcome.response.startsWith(reply) ? outcome.response.slice(reply.length) : ""
          entry.process.begin(follow, { signal: request.signal, timeoutMs })
          follow = undefined
          outcome = await entry.process.readStep({ signal: request.signal, timeoutMs, onEvent })
        }
      }
      const conversation = entry.process.conversationID ?? plan.conversationID

      if (outcome === "tools") {
        if (conversation) {
          await saveState(
            conversation,
            buildHistory({ prompt: request.prompt, previous: plan.base, reply: ownReply(reply, calls), snaps, notes: plan.notes, keep: plan.keep }),
            { lastUsage: entry.process.stepUsage ?? state?.lastUsage },
          )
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
      debug("outcome", {
        sessionID,
        status,
        error: result.error,
        conversation: entry.process.conversationID,
        diagnostics: status === "ERROR" ? entry.process.diagnostics.slice(-1000) : undefined,
        usage: result.usage,
      })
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
            debug("account switch", { sessionID, reason: classified.code, from: accountID, to: next.id })
            await setActiveAccount(next.id).catch(() => {})
            this.gateway.clear(sessionID, "The Antigravity account could not serve this turn; retrying on another account.")
            await this.closeEntry(sessionID)
            const nothingYet = !emitted && !continuation
            const original = retry?.switchTo?.text ?? plan.text
            // A failed history part is re-planned from the record saved after
            // the last delivered part; the request's own turn keeps the
            // conversation and resends its text.
            const output = await this.runPrimary(
              request,
              partFailed
                ? { accountID: next.id, tried }
                : {
                    accountID: next.id,
                    tried,
                    switchTo: {
                      conversationID: conversation,
                      text: conversation ? switchNote(nothingYet ? original : undefined) : original,
                      base: plan.base,
                      snaps,
                      notes: plan.notes,
                    },
                  },
            )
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
        // An account error is not the conversation's fault: rebuilding would
        // only hit the same limit again.
        const shouldRebuild =
          (plan.speculative || classified.code === "agy.corrupt_conversation") &&
          !switchableAccountError &&
          !emitted &&
          !continuation &&
          !retry?.fresh
        if (shouldRebuild) {
          debug("rebuilding on a fresh conversation", { sessionID, reason: classified.code, error: result.error })
          this.gateway.clear(sessionID, "Retrying on a fresh Antigravity conversation.")
          await this.closeEntry(sessionID)
          return this.runPrimary(request, { accountID, tried: retry?.tried ?? [], fresh: true })
        }
      }
      if (status === "SUCCESS" || status === "CANCELED" || status === "INTERRUPTED") {
        if (conversation) {
          if (status === "SUCCESS") {
            if (!reply && result.response) reply = result.response
            else if (result.response && result.response.startsWith(reply)) reply = result.response
            const history = buildHistory({ prompt: request.prompt, previous: plan.base, reply: ownReply(reply, calls), snaps, notes: plan.notes, keep: plan.keep })
            // agy is idle at a group boundary: this is a branch point.
            const snap = snapKey(conversation, history)
            if (history.length > 0 && (await this.snapshots.capture(sessionID, conversation, snap, convDir))) {
              history[history.length - 1] = { ...history[history.length - 1], snap }
            }
            await saveState(conversation, history, { lastUsage: result.usage ?? state?.lastUsage })
            await this.snapshots
              .retain(
                sessionID,
                conversation,
                history.flatMap((item) => (item.snap ? [item.snap] : [])),
                genesis && genesis.conversationID === conversation ? [genesis.snap] : [],
              )
              .catch(() => {})
            // A rebuild replaced the session's previous agy conversation;
            // nothing can resume it any more.
            if (state?.conversationID && state.conversationID !== conversation) {
              await cleanupConversationFiles(state.conversationID, convDir)
            }
          } else {
            // agy owns the partial reply; the record ends at what it received.
            await saveState(conversation, buildHistory({ prompt: request.prompt, previous: plan.base, snaps, notes: plan.notes, keep: plan.keep }), {
              lastUsage: result.usage ?? state?.lastUsage,
              interrupted: true,
            })
          }
        }
      } else if (!state?.conversationID) {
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
      if (plan.speculative && !emitted && !continuation && !retry?.fresh && !isAbortError(error) && !request.signal?.aborted) {
        debug("speculative resume threw, rebuilding", { sessionID, error: String(error) })
        this.gateway.clear(sessionID, "Retrying on a fresh Antigravity conversation.")
        await this.closeEntry(sessionID)
        entry = undefined
        return this.runPrimary(request, { accountID, tried: retry?.tried ?? [], fresh: true })
      }
      this.gateway.clear(sessionID, "The OpenCode model turn ended before the tool result arrived.")
      const conversation = entry?.process.conversationID ?? plan.conversationID
      if (isAbortError(error) && conversation) {
        // Claude Agent's interrupted record: what agy received, no reply.
        await saveState(conversation, buildHistory({ prompt: request.prompt, previous: plan.base, snaps, notes: plan.notes, keep: plan.keep }), {
          interrupted: true,
        })
      } else if (!state?.conversationID) {
        await this.store.remove(sessionID)
      }
      await this.closeEntry(sessionID)
      entry = undefined
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      current.active = false
    }
  }

  /**
   * Pre-bridge behavior, kept as a fallback when the MCP gateway cannot start.
   * agy runs its own tools here, so its replies (with their tool steps) are
   * its own: the record ends at the input and marks the reply as agy's.
   */
  private async runPrimaryNative(request: ModelRequest): Promise<RunOutput> {
    const sessionID = request.sessionID!
    const settings = await this.settings()
    const state = await this.store.get(sessionID)
    let entry = AgyRunner.entries.get(sessionID)
    const accountID = await this.account(request.model, entry?.accountID, settings.binary)
    const convDir = this.resolveConversationsDir(accountID)
    let plan = await this.plan(request, state, accountID, entry, false)
    if (plan.restore && plan.conversationID) {
      if (entry) {
        await this.closeEntry(sessionID)
        entry = undefined
      }
      if (!(await this.snapshots.restore(sessionID, plan.conversationID, plan.restore, convDir))) {
        plan = await this.delivery(request, "rebuild", groups(request.prompt), 0, { base: [], speculative: false })
      }
    }
    const host = settings.includeHost ? request.host : ""
    let text = plan.text
    if (plan.parts.length > 0) {
      text = await prepareCheckpoint(request.prompt, sessionID, Math.max(8_000, DEFAULT_CHECKPOINT_INLINE_CHARS - host.length))
      plan = { ...plan, conversationID: undefined, base: [], parts: [] }
    }
    if (!plan.conversationID) text = [host, text].filter(Boolean).join("\n\n")
    if (!text.trim()) throw new Error("There is no text to send to Antigravity CLI.")

    await prepareLaunchHome(settings, accountID).catch(() => {})
    const launch = launchConfig(settings, request, plan.conversationID, undefined, this.gateway, false, accountID)
    const key = configKey(launch)
    if (entry) {
      const conversationChanged =
        (plan.conversationID !== undefined &&
          entry.process.conversationID !== undefined &&
          entry.process.conversationID !== plan.conversationID) ||
        (plan.conversationID !== undefined && !entry.process.hasConversation) ||
        (plan.conversationID === undefined && entry.process.hasConversation)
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
    const history = () => buildHistory({ prompt: request.prompt, previous: plan.base, notes: plan.notes })
    try {
      const result = await entry.process.turn(text, {
        signal: request.signal,
        timeoutMs: settings.timeoutMinutes * 60_000,
        onEvent: request.onEvent,
      })
      const conversation = entry.process.conversationID ?? result.conversation_id ?? plan.conversationID
      const status = result.status ?? "SUCCESS"
      if ((status === "SUCCESS" || status === "CANCELED" || status === "INTERRUPTED") && conversation) {
        const saved = history()
        if (status === "SUCCESS" && saved.length > 0) {
          const snap = snapKey(conversation, saved)
          if (await this.snapshots.capture(sessionID, conversation, snap, convDir)) {
            saved[saved.length - 1] = { ...saved[saved.length - 1], snap }
          }
        }
        await this.store.set(sessionID, {
          conversationID: conversation,
          model: request.model,
          directory: request.directory,
          history: saved,
          ownsReply: true,
          lastUsage: result.usage ?? state?.lastUsage,
          interrupted: status !== "SUCCESS",
          updatedAt: Date.now(),
        })
      } else if (!state?.conversationID) {
        await this.store.remove(sessionID)
      }
      return {
        kind: "result",
        result,
        usage: finalUsage(result.usage, entry.process.stepUsage, undefined, undefined),
        conversationID: conversation,
      }
    } catch (error) {
      const conversation = entry.process.conversationID ?? plan.conversationID
      if (isAbortError(error) && conversation) {
        await this.store.set(sessionID, {
          conversationID: conversation,
          model: request.model,
          directory: request.directory,
          history: history(),
          ownsReply: true,
          lastUsage: state?.lastUsage,
          interrupted: true,
          updatedAt: Date.now(),
        })
      } else if (!state?.conversationID) {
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
