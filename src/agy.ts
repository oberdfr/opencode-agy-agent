/**
 * Thin stdio client for the real `agy` binary.
 *
 * All inference happens inside the user's Antigravity CLI process: this module
 * only spawns `agy`, writes one stream-json user message, and parses the NDJSON
 * events it emits. It never talks to Antigravity's HTTP API and never reads or
 * rewrites credentials.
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
}

export interface AgyTurnOptions {
  signal?: AbortSignal
  timeoutMs?: number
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

export function classifyAgyFailure(message: string): AgyError {
  const text = message.toLowerCase()
  if (/authentication required|not logged in|login required|sign in|unauthenticated/.test(text)) {
    return new AgyError(
      "agy.auth",
      "Antigravity CLI is not signed in. Run `agy` in a terminal and sign in, then try again.",
      message,
    )
  }
  if (/quota|rate limit|too many requests|resource exhausted|429/.test(text)) {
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
  return new AgyError("agy.failure", "Antigravity CLI failed to run.", message)
}

interface ActiveTurn {
  readonly resolve: (result: AgyResult) => void
  readonly reject: (error: Error) => void
  readonly onEvent?: (event: AgyEvent) => void
  readonly startedAt: number
  timer?: ReturnType<typeof setTimeout>
  abort?: () => void
  settled: boolean
}

/**
 * A single long-lived `agy --input-format stream-json` process. One turn is
 * written at a time; the process (and therefore agy's warm conversation) is
 * reused across turns until it is stopped or dies.
 */
export class AgyProcess {
  readonly launch: AgyLaunch
  private child?: ChildProcessWithoutNullStreams
  private reader?: Interface
  private active?: ActiveTurn
  private exiting = false
  private stderr = ""
  private lastError?: Error
  private closed?: Promise<void>
  private resolveClosed?: () => void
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

  private start(): void {
    if (this.child) return
    const binary = this.launch.binary || process.env.AGY_BIN || "agy"
    const child = spawn(binary, agyArgs(this.launch), {
      cwd: this.launch.cwd,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child
    this.exiting = false
    this.stderr = ""
    this.lastError = undefined
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve
    })

    child.stdin.on("error", (error) => {
      // EPIPE is expected when a turn is aborted and the process is closing.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") this.fail(new AgyError("agy.stdin", error.message))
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
      this.fail(new AgyError(code === "ENOENT" ? "agy.missing" : "agy.spawn", message))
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
      if (this.active) this.fail(this.lastError)
    })
  }

  private onLine(line: string): void {
    const event = parseLine(line)
    if (!event) return
    if (event.event === "init") {
      this.conversationID = event.conversation_id
      this.active?.onEvent?.(event)
      return
    }
    const active = this.active
    if (!active) return
    if (event.event === "result") {
      if (event.result.conversation_id) this.conversationID = event.result.conversation_id
      active.onEvent?.(event)
      this.settle(active, event.result)
      return
    }
    active.onEvent?.(event)
  }

  private settle(active: ActiveTurn, result: AgyResult): void {
    if (active.settled) return
    active.settled = true
    if (active.timer) clearTimeout(active.timer)
    active.abort?.()
    if (this.active === active) this.active = undefined
    active.resolve(result)
  }

  private fail(error: Error): void {
    this.lastError = error
    const active = this.active
    if (!active) return
    if (active.settled) return
    active.settled = true
    if (active.timer) clearTimeout(active.timer)
    active.abort?.()
    if (this.active === active) this.active = undefined
    active.reject(error)
  }

  /**
   * Run one turn. The caller must serialize calls: agy accepts one user message
   * at a time and emits exactly one `result` event for it.
   */
  turn(text: string, options: AgyTurnOptions = {}): Promise<AgyResult> {
    if (this.active) return Promise.reject(new AgyError("agy.busy", "Antigravity CLI is already running a turn."))
    this.start()
    const child = this.child
    if (!child) return Promise.reject(new AgyError("agy.spawn", "Antigravity CLI did not start."))

    return new Promise<AgyResult>((resolve, reject) => {
      const turn: ActiveTurn = {
        resolve,
        reject,
        onEvent: options.onEvent,
        startedAt: Date.now(),
        settled: false,
      }
      this.active = turn
      if (options.signal) {
        const abort = () => {
          if (turn.settled) return
          this.fail(new AgyError("agy.aborted", "Antigravity CLI turn was cancelled."))
          this.stop().catch(() => {})
        }
        if (options.signal.aborted) {
          abort()
          return
        }
        options.signal.addEventListener("abort", abort, { once: true })
        turn.abort = () => options.signal?.removeEventListener("abort", abort)
      }
      if (options.timeoutMs && options.timeoutMs > 0) {
        turn.timer = setTimeout(() => {
          this.fail(
            new AgyError(
              "agy.timeout",
              `Antigravity CLI did not finish within ${Math.round(options.timeoutMs! / 1000)} seconds.`,
            ),
          )
          this.stop().catch(() => {})
        }, options.timeoutMs)
        turn.timer.unref?.()
      }
      try {
        child.stdin.write(userMessage(text))
      } catch (error) {
        this.fail(new AgyError("agy.stdin", error instanceof Error ? error.message : String(error)))
      }
    })
  }

  /** Ask the CLI to finish, then force it down if it does not. */
  async stop(): Promise<void> {
    if (this.active) {
      this.fail(new AgyError("agy.stopped", "Antigravity CLI was stopped before the turn finished."))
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
): Promise<{ result: AgyResult; conversationID?: string }> {
  const process = new AgyProcess(launch)
  try {
    const result = await process.turn(text, options)
    return { result, conversationID: process.conversationID }
  } finally {
    await process.stop()
  }
}
