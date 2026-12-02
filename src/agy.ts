/**
 * Thin stdio client for the real `agy` binary.
 *
 * All inference happens inside the user's Antigravity CLI process: this module
 * only spawns `agy`, writes stream-json user messages, and parses the NDJSON
 * events it emits. It never talks to Antigravity's HTTP API and never reads or
 * rewrites credentials.
 *
 * A turn can span several OpenCode model steps. `begin` writes a user message;
 * `readStep` reads until agy finishes or until the MCP bridge parks the turn;
 * the next `readStep` continues the same agy turn after OpenCode returns a tool
 * result. This mirrors the Claude Agent SDK session lifecycle.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface, type Interface } from "node:readline"

export interface AgyUsage {
  input_tokens?: number
  output_tokens?: number
  thinking_tokens?: number
  cache_read_tokens?: number
  total_tokens?: number
}

export interface AgyToolInfo {
  name?: string
  parameters?: unknown
  output?: string
  error?: { type?: string; message?: string }
}

export interface AgySubagentInfo {
  type_name?: string
  role?: string
  conversation_id?: string
  log_uri?: string
  workspace_uris?: string[]
}

export interface AgyStep {
  conversation_id?: string
  step_index?: number
  state?: "ACTIVE" | "DONE" | "ERROR" | string
  step_type?: string
  text_delta?: string
  tool_name?: string
  tool_info?: AgyToolInfo
  subagent_info?: AgySubagentInfo | { subagents?: AgySubagentInfo[] }
  duration_seconds?: number
  usage?: AgyUsage
}

export type AgyStatus = "SUCCESS" | "ERROR" | "CANCELED" | "INTERRUPTED" | "INVALID" | "WAITING" | "RUNNING"

export interface AgyResult {
  conversation_id?: string
  status?: AgyStatus
  response?: string
  error?: string
  duration_seconds?: number
  num_turns?: number
  usage?: AgyUsage
  structured_output?: unknown
  json_schema?: unknown
}

export type AgyEvent =
  | { event: "init"; conversation_id?: string; init?: Record<string, unknown> }
  | { event: "step_update"; step_update: AgyStep }
  | { event: "result"; result: AgyResult }
  | { event: "warning"; message: string }
  | { event: "raw"; line: string }

export interface AgyLaunch {
  /** Path or name of the agy binary. */
  binary?: string
  cwd: string
  model?: string
  effort?: string
  mode?: "plan" | "accept-edits" | "auto"
  agent?: string
  conversation?: string
  /** Passed as `--settings`. Never contains credentials. */
  settings?: Record<string, unknown>
  /** Extra environment for agy (and therefore its MCP client children). */
  env?: Record<string, string>
  /**
   * Whether to strip ambient Google/Gemini API-key env vars. Defaults to
   * `Boolean(env?.HOME)`; set `false` for the system sign-in when it uses a
   * lightweight HOME wrapper solely to isolate `.gemini/config`.
   */
  stripAmbientAuth?: boolean
}

export interface AgyTurnOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Fail fast if a freshly spawned agy process emits no event within this window. */
  startupTimeoutMs?: number
  onEvent?: (event: AgyEvent) => void
}

export class AgyError extends Error {
  readonly code: string
  readonly detail?: string

  constructor(code: string, message: string, detail?: string) {
    super(message)
    this.name = "AgyError"
    this.code = code
    this.detail = detail
  }
}

function parseSettings(settings: Record<string, unknown> | undefined): string | undefined {
  if (!settings) return undefined
  const cleaned = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined))
  return Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : undefined
}

export function agyArgs(launch: AgyLaunch): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
  ]
  if (launch.model) args.push("--model", launch.model)
  if (launch.effort) args.push("--effort", launch.effort)
  if (launch.mode) args.push("--mode", launch.mode)
  if (launch.agent) args.push("--agent", launch.agent)
  if (launch.conversation) args.push("--conversation", launch.conversation)
  const settings = parseSettings(launch.settings)
  if (settings) args.push("--settings", settings)
  return args
}

export function userMessage(text: string): string {
  return JSON.stringify({ event: "user", message: { content: [{ type: "text", text }] } }) + "\n"
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseLine(line: string): AgyEvent | undefined {
  const text = line.trim()
  if (!text) return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { event: "raw", line: text.slice(0, 4000) }
  }
  const record = asRecord(value)
  if (!record) return { event: "raw", line: text.slice(0, 4000) }
  const event = record.event
  if (event === "init") {
    return {
      event: "init",
      conversation_id: typeof record.conversation_id === "string" ? record.conversation_id : undefined,
      init: asRecord(record.init),
    }
  }
  if (event === "step_update") {
    const step = asRecord(record.step_update)
    return step ? { event: "step_update", step_update: step as AgyStep } : undefined
  }
  if (event === "result") {
    const result = asRecord(record.result)
    return result ? { event: "result", result: result as AgyResult } : undefined
  }
  return { event: "raw", line: text.slice(0, 4000) }
}

const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/i

const STRIPPED_ISOLATED_ENV = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "GEMINI_HOME",
])

/**
 * Build the child environment for spawning `agy`:
 * - Always disables CLI auto-update (`"true"`, not `"1"`) so running warm
 *   sessions are never disrupted by an in-place self-update.
 * - Drops `CHROME_CRASHPAD_PIPE_NAME` to avoid noisy Crashpad stderr errors.
 * - For isolated per-account HOMEs, strips ambient Google/Gemini API-key and
 *   `GEMINI_HOME` variables so shell credentials cannot hijack an OAuth account.
 */
export function buildAgyEnv(
  extra?: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
  stripAmbientAuth: boolean = Boolean(extra?.HOME),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase()
    if (upper === "CHROME_CRASHPAD_PIPE_NAME") continue
    if (stripAmbientAuth && STRIPPED_ISOLATED_ENV.has(upper)) continue
    env[key] = value
  }
  return {
    ...env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...extra,
  }
}

function extractValidationUrl(message: string): string | undefined {
  const jsonMatch = /"validation_url"\s*:\s*"(https:\/\/[^"]+)"/i.exec(message)
  if (jsonMatch) return jsonMatch[1]
  const kvMatch = /\bvalidation_url:(https:\/\/[^\s\]"',]+)/i.exec(message)
  return kvMatch?.[1]
}

export function classifyAgyFailure(message: string): AgyError {
  if (INVALID_THINKING_SIGNATURE.test(message)) {
    return new AgyError(
      "agy.corrupt_conversation",
      "Antigravity's saved conversation has an invalid thinking signature and needs a fresh session.",
      message,
    )
  }
  if (/\bconversation\s+"?[^"\n]+"?\s+not found\b|\btrajectory not found\b/i.test(message)) {
    return new AgyError(
      "agy.missing_conversation",
      "Antigravity CLI could not find the saved conversation and needs a fresh session.",
      message,
    )
  }
  if (/\bVALIDATION_REQUIRED\b/i.test(message) || /verify your google account/i.test(message)) {
    const url = extractValidationUrl(message)
    return new AgyError(
      "agy.verification",
      url
        ? `Google account verification is required for this Antigravity account. Open ${url} to verify, then try again.`
        : "Google account verification is required for this Antigravity account. Verify the account in a browser, then try again.",
      message,
    )
  }
  if (/\bSUBSCRIPTION_REQUIRED\b/i.test(message)) {
    return new AgyError(
      "agy.subscription",
      "Google requires an eligible Antigravity subscription for this account.",
      message,
    )
  }
  const text = message.toLowerCase()
  if (/authentication required|not logged in|login required|sign in|unauthenticated|no browser is available here/.test(text)) {
    return new AgyError(
      "agy.auth",
      "Antigravity CLI is not signed in. Run `agy` in a terminal and sign in, then try again.",
      message,
    )
  }
  if (/\b(quota[_ ]exhausted|resource[_ ]exhausted|rate[_ ]limit|too many requests|429)\b|quota/.test(text)) {
    return new AgyError(
      "agy.quota",
      "Antigravity CLI is out of quota or rate limited. Wait for the limit to reset or pick another model.",
      message,
    )
  }
  if (/unknown model|invalid model|model .*not recognized/.test(text)) {
    return new AgyError("agy.model", "Antigravity CLI rejected the selected model.", message)
  }
  if (/permission denied|permission check failed/.test(text)) {
    return new AgyError("agy.permission", "Antigravity CLI denied a tool call.", message)
  }
  // Unrecognized failures carry agy's own words: a bare "failed to run" leaves
  // the user (and us) nothing to act on.
  const reason = message
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*error:\s*/i, "").trim())
    .find(Boolean)
  return new AgyError(
    "agy.failure",
    reason ? `Antigravity CLI failed to run: ${reason.slice(0, 300)}` : "Antigravity CLI failed to run.",
    message,
  )
}

interface Turn {
  readonly events: AgyEvent[]
  wake?: () => void
  result?: AgyResult
  error?: Error
  parked: boolean
  receivedEvent: boolean
  onEvent?: (event: AgyEvent) => void
  timeoutMs?: number
  timer?: ReturnType<typeof setTimeout>
  startupTimer?: ReturnType<typeof setTimeout>
}

/**
 * A single long-lived `agy --input-format stream-json` process. A turn can be
 * read in several steps; the process is reused until it is stopped or dies.
 */
export class AgyProcess {
  readonly launch: AgyLaunch
  private child?: ChildProcessWithoutNullStreams
  private reader?: Interface
  private active?: Turn
  private exiting = false
  private ready = false
  private stderr = ""
  private lastError?: Error
  private closed?: Promise<void>
  private resolveClosed?: () => void
  private stepUsageValue?: AgyUsage
  conversationID?: string

  constructor(launch: AgyLaunch) {
    this.launch = launch
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get alive(): boolean {
    return this.child !== undefined && !this.exiting && this.child.exitCode === null && !this.child.killed
  }

  get hasConversation(): boolean {
    return this.conversationID !== undefined
  }

  get parked(): boolean {
    return this.active?.parked === true && this.active.result === undefined
  }

  get busy(): boolean {
    return this.active !== undefined && this.active.result === undefined && this.active.error === undefined
  }

  /** Usage of the most recent agy response in this turn, if it reported any. */
  get stepUsage(): AgyUsage | undefined {
    return this.stepUsageValue
  }

  private start(): void {
    if (this.child) return
    const binary = this.launch.binary || process.env.AGY_BIN || "agy"
    const child = spawn(binary, agyArgs(this.launch), {
      cwd: this.launch.cwd,
      env: buildAgyEnv(this.launch.env, process.env, this.launch.stripAmbientAuth),
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child
    this.exiting = false
    this.ready = false
    this.stderr = ""
    this.lastError = undefined
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve
    })

    child.stdin.on("error", (error) => {
      // EPIPE is expected when a turn is aborted and the process is closing.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") {
        this.failTurn(new AgyError("agy.stdin", error.message))
      }
    })
    child.stdout.setEncoding("utf8")
    this.reader = createInterface({ input: child.stdout })
    this.reader.on("line", (line) => this.onLine(line))
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-64_000)
    })
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code
      const message =
        code === "ENOENT"
          ? `Antigravity CLI was not found (${binary}). Install it, or set AGY_BIN to its path.`
          : `Could not start Antigravity CLI: ${error.message}`
      this.lastError = new AgyError(code === "ENOENT" ? "agy.missing" : "agy.spawn", message)
      this.failTurn(this.lastError)
    })
    child.on("close", (code, signal) => {
      this.exiting = true
      this.reader?.close()
      this.reader = undefined
      this.child = undefined
      this.resolveClosed?.()
      const detail = [this.stderr.trim(), code === null ? undefined : `exit ${code}`, signal ?? undefined]
        .filter(Boolean)
        .join("\n")
      this.lastError = new AgyError(
        "agy.exit",
        `Antigravity CLI exited before finishing the turn${code === null ? "" : ` (exit ${code})`}.`,
        detail || undefined,
      )
      // A result that was already received is not an exit failure.
      if (this.active && this.active.result === undefined) this.failTurn(this.lastError)
    })
  }

  private onLine(line: string): void {
    const event = parseLine(line)
    if (!event) return
    this.ready = true
    if (event.event === "init") {
      this.conversationID = event.conversation_id
    }
    if (event.event === "result" && event.result.conversation_id) {
      this.conversationID = event.result.conversation_id
    }
    if (event.event === "step_update" && event.step_update.usage) {
      this.stepUsageValue = event.step_update.usage
    }
    const turn = this.active
    if (!turn) return
    turn.receivedEvent = true
    if (turn.startupTimer) {
      clearTimeout(turn.startupTimer)
      turn.startupTimer = undefined
    }
    turn.events.push(event)
    if (event.event === "result") {
      turn.result = event.result
      this.clearTurnTimers(turn)
    }
    turn.wake?.()
    turn.wake = undefined
  }

  private armTurnTimer(turn: Turn): void {
    if (turn.timer) clearTimeout(turn.timer)
    turn.timer = undefined
    if (!turn.timeoutMs || turn.timeoutMs <= 0) return
    turn.timer = setTimeout(() => {
      if (this.active !== turn || turn.parked || turn.result !== undefined || turn.error !== undefined) return
      this.failTurn(
        new AgyError(
          "agy.timeout",
          `Antigravity CLI did not finish within ${Math.round(turn.timeoutMs! / 1000)} seconds.`,
        ),
      )
      this.stop().catch(() => {})
    }, turn.timeoutMs)
    turn.timer.unref?.()
  }

  private clearTurnTimers(turn: Turn): void {
    if (turn.timer) clearTimeout(turn.timer)
    turn.timer = undefined
    if (turn.startupTimer) clearTimeout(turn.startupTimer)
    turn.startupTimer = undefined
  }

  private failTurn(error: Error): void {
    const turn = this.active
    if (!turn || turn.result !== undefined || turn.error !== undefined) return
    this.lastError = error
    turn.error = error
    this.clearTurnTimers(turn)
    turn.wake?.()
    turn.wake = undefined
  }

  /**
   * Start a new agy turn with a user message. The caller must wait for the
   * previous turn's `readStep` to finish before calling this again.
   */
  begin(text: string, options: AgyTurnOptions = {}): void {
    if (this.busy) throw new AgyError("agy.busy", "Antigravity CLI is already running a turn.")
    const cold = !this.ready
    this.start()
    const child = this.child
    if (!child) throw new AgyError("agy.spawn", "Antigravity CLI did not start.")
    const turn: Turn = {
      events: [],
      parked: false,
      receivedEvent: false,
      onEvent: options.onEvent,
      timeoutMs: options.timeoutMs,
    }
    this.active = turn
    this.stepUsageValue = undefined

    this.armTurnTimer(turn)
    if (cold && options.startupTimeoutMs && options.startupTimeoutMs > 0) {
      turn.startupTimer = setTimeout(() => {
        if (this.active !== turn || turn.receivedEvent || turn.parked || turn.result !== undefined || turn.error !== undefined) {
          return
        }
        this.failTurn(
          new AgyError(
            "agy.startup_timeout",
            `Antigravity CLI did not start within ${Math.round(options.startupTimeoutMs! / 1000)} seconds.`,
            this.stderr.trim() || undefined,
          ),
        )
        this.stop().catch(() => {})
      }, options.startupTimeoutMs)
      turn.startupTimer.unref?.()
    }
    try {
      child.stdin.write(userMessage(text))
    } catch (error) {
      this.failTurn(new AgyError("agy.stdin", error instanceof Error ? error.message : String(error)))
    }
  }

  /**
   * Read one OpenCode model step: text and tool events until agy finishes the
   * turn (`result`) or the MCP bridge parks it (`"tools"`).
   */
  async readStep(options: AgyTurnOptions = {}): Promise<"tools" | AgyResult> {
    const turn = this.active
    if (!turn) throw new AgyError("agy.no-turn", "No Antigravity CLI turn is running.")
    turn.onEvent = options.onEvent
    let detach: (() => void) | undefined
    if (options.signal) {
      const abort = () => {
        if (turn.result !== undefined || turn.error !== undefined) return
        this.failTurn(new AgyError("agy.aborted", "Antigravity CLI turn was cancelled."))
        this.stop().catch(() => {})
      }
      if (options.signal.aborted) {
        abort()
      } else {
        options.signal.addEventListener("abort", abort, { once: true })
        detach = () => options.signal?.removeEventListener("abort", abort)
      }
    }
    try {
      for (;;) {
        if (turn.error) throw turn.error
        // Deliver queued events first: a result or a park can arrive in the
        // same chunk as the text and tool steps that came before it.
        const event = turn.events.shift()
        if (!event) {
          if (turn.parked) return "tools"
          if (turn.result) {
            if (this.active === turn) this.active = undefined
            return turn.result
          }
        }
        if (event) {
          turn.onEvent?.(event)
          if (event.event === "result") {
            if (this.active === turn) this.active = undefined
            return event.result
          }
          continue
        }
        await new Promise<void>((resolve) => {
          turn.wake = resolve
        })
      }
    } finally {
      detach?.()
    }
  }

  /** Park a turn while an OpenCode tool call is in flight. */
  park(): void {
    const turn = this.active
    if (!turn || turn.result !== undefined || turn.error !== undefined) return
    turn.parked = true
    // Pause turn timers while OpenCode executes the tool (subagents, prompts,
    // or user approvals can run longer than a model turn timeout).
    this.clearTurnTimers(turn)
    turn.wake?.()
    turn.wake = undefined
  }

  /** Continue a parked turn after OpenCode released its tool results. */
  resume(): void {
    const turn = this.active
    if (!turn) return
    turn.parked = false
    if (turn.result === undefined && turn.error === undefined) {
      this.armTurnTimer(turn)
    }
  }

  /** Run one complete turn without the MCP bridge (one-shot requests). */
  async turn(text: string, options: AgyTurnOptions = {}): Promise<AgyResult> {
    this.begin(text, options)
    const outcome = await this.readStep(options)
    if (outcome === "tools") {
      throw new AgyError("agy.tools", "Antigravity requested a tool without an OpenCode tool bridge.")
    }
    return outcome
  }

  /** Ask the CLI to finish, then force it down if it does not. */
  async stop(): Promise<void> {
    if (this.active && this.active.result === undefined) {
      this.failTurn(new AgyError("agy.stopped", "Antigravity CLI was stopped before the turn finished."))
    }
    const child = this.child
    if (!child) return
    this.exiting = true
    try {
      child.stdin.end()
    } catch {
      // already closed
    }
    const closed = this.closed
    if (!closed) return
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000)
        timer.unref?.()
      }),
    ])
    if (this.child) {
      try {
        this.child.kill("SIGTERM")
      } catch {
        // already gone
      }
      await Promise.race([
        this.closed ?? Promise.resolve(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500)
          timer.unref?.()
        }),
      ])
    }
    if (this.child) {
      try {
        this.child.kill("SIGKILL")
      } catch {
        // already gone
      }
    }
    this.child = undefined
    this.active = undefined
  }

  /** Stderr text from the current or last process, useful in errors. */
  get diagnostics(): string {
    return this.stderr.trim()
  }
}

/** Run a single turn in a throwaway process (titles, summaries, harness tests). */
export async function runAgyOnce(
  launch: AgyLaunch,
  text: string,
  options: AgyTurnOptions = {},
): Promise<{ result: AgyResult; conversationID?: string; stepUsage?: AgyUsage }> {
  const process = new AgyProcess(launch)
  try {
    const result = await process.turn(text, options)
    return { result, conversationID: process.conversationID, stepUsage: process.stepUsage }
  } finally {
    await process.stop()
  }
}
