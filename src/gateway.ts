/**
 * Local MCP gateway between agy and OpenCode's tools.
 *
 * agy calls `call_mcp_tool` on the `opencode-agy-tools` server. The tiny stdio
 * MCP client shipped next to this file forwards the call here. We emit a normal
 * OpenCode tool call into the current model stream, wait for OpenCode to
 * execute the tool, and return its result to the blocked agy MCP call.
 *
 * This mirrors Claude Agent's MCP tool server: a tool boundary ends one
 * OpenCode model step, and the next request carries the tool result that
 * unblocks the waiting harness.
 */

import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider"
import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { MCP_SERVER } from "./host.js"
import { stageMediaSync, stageTextSync } from "./prompt.js"

export interface ToolCall {
  id: string
  name: string
  /** JSON string sent as the model tool call input. */
  input: string
}

export interface GatewayHooks {
  emit: (call: ToolCall) => void
  park: () => void
}

export interface ToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >
  isError: boolean
}

interface Pending {
  readonly id: string
  readonly name: string
  readonly resolve: (result: ToolResult) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface Session {
  tools: readonly LanguageModelV3FunctionTool[]
  emit?: (call: ToolCall) => void
  park?: () => void
  parkTimer?: ReturnType<typeof setTimeout>
  /** True while the OpenCode step parked on pending tools and closed its stream. */
  detached: boolean
  /** Tool calls that arrived after the previous step closed its stream; flushed on resume. */
  readonly queued: ToolCall[]
  readonly pending: Map<string, Pending>
  /** Set while agy only receives history: every tool call fails with this text. */
  rejecting?: string
}

const MAX_BODY = 32 * 1024 * 1024
// Matches the MCP entry's timeoutSeconds. Claude Agent clears MCP_TOOL_TIMEOUT for
// the same reason: subagents and permission prompts can run for a long time.
export const CALL_TIMEOUT_SECONDS = 24 * 60 * 60
const CALL_TIMEOUT = CALL_TIMEOUT_SECONDS * 1000
const PARK_DELAY = 35

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY) throw new Error("Request body is too large")
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  return text ? JSON.parse(text) : undefined
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], isError }
}

/** Convert an AI SDK tool-result output into MCP content. */
export function convertToolResult(output: LanguageModelV3ToolResultOutput, sessionID?: string): ToolResult {
  const content: ToolResult["content"] = []
  switch (output.type) {
    case "text":
    case "error-text":
      content.push({ type: "text", text: output.value })
      break
    case "json":
    case "error-json":
      content.push({ type: "text", text: JSON.stringify(output.value) })
      break
    case "execution-denied":
      content.push({ type: "text", text: output.reason ?? "Tool execution was denied by the user." })
      break
    case "content":
      for (const part of output.value) {
        if (part.type === "text") {
          content.push({ type: "text", text: part.text })
          continue
        }
        if (part.type === "image-data" || part.type === "file-data") {
          if (sessionID) {
            const filename =
              "filename" in part && typeof (part as { filename?: unknown }).filename === "string"
                ? (part as { filename: string }).filename
                : undefined
            const staged = stageMediaSync({
              data: part.data,
              mediaType: part.mediaType,
              filename,
              sessionID,
            })
            if (staged) {
              content.push({
                type: "text",
                text: `${staged.reference} (call read_file on this path to view it)`,
              })
              continue
            }
          }
          content.push({ type: "image", data: part.data, mimeType: part.mediaType })
          continue
        }
        if (part.type === "image-url") {
          content.push({ type: "text", text: `[Image: ${part.url}]` })
          continue
        }
        if (part.type === "file-url") {
          content.push({ type: "text", text: `[File: ${part.url}]` })
          continue
        }
      }
      break
    default:
      content.push({ type: "text", text: "Unsupported tool output." })
      break
  }
  const isError =
    output.type === "error-text" ||
    output.type === "error-json" ||
    output.type === "execution-denied"
  return { content, isError }
}

/**
 * agy keeps an MCP tool result in the model's context only up to about 10 KB
 * (measured on agy 1.5.20: 10,087 bytes inline, 11,011 bytes not). A longer
 * one is written to agy's own brain directory and the model only gets its
 * path, which the plugin's read_file scope does not reach (deny rules win over
 * a narrower allow). A long result is therefore saved, complete and exact, in
 * the session's media directory, where agy's read_file may page through it,
 * and agy gets its beginning plus that path.
 */
export const INLINE_RESULT_BYTES = 9_000
const HEAD_BYTES = 6_000

function cutUtf8(text: string, bytes: number): string {
  let cut = text.slice(0, bytes)
  while (Buffer.byteLength(cut, "utf8") > bytes) cut = cut.slice(0, Math.floor(cut.length * 0.9))
  const newline = cut.lastIndexOf("\n")
  return newline > bytes / 2 ? cut.slice(0, newline) : cut
}

export function boundToolResult(result: ToolResult, sessionID: string, callID: string): ToolResult {
  const texts = result.content.filter((item): item is { type: "text"; text: string } => item.type === "text")
  const full = texts.map((item) => item.text).join("\n")
  const bytes = Buffer.byteLength(full, "utf8")
  if (bytes <= INLINE_RESULT_BYTES) return result
  const path = stageTextSync(sessionID, `tool-${callID}.txt`, full)
  if (!path) return result
  const lines = full.split("\n").length
  const head = cutUtf8(full, HEAD_BYTES)
  const note =
    `[Tool result continues: ${lines.toLocaleString("en-US")} lines, ${bytes.toLocaleString("en-US")} bytes in total; ` +
    `only the beginning is shown above. The complete, exact result is saved at ${path}. ` +
    `Read it with read_file (page with StartLine/EndLine) whenever you need the rest.]`
  return {
    ...result,
    content: [{ type: "text", text: `${head}\n\n${note}` }, ...result.content.filter((item) => item.type !== "text")],
  }
}

function flags(part: LanguageModelV3ToolResultPart): { toolError: boolean; toolAborted: boolean } {
  const options = part.providerOptions
  if (!options || typeof options !== "object") return { toolError: false, toolAborted: false }
  for (const value of Object.values(options)) {
    if (!value || typeof value !== "object") continue
    const record = value as Record<string, unknown>
    if (record.toolError === true || record.toolAborted === true) {
      return { toolError: record.toolError === true, toolAborted: record.toolAborted === true }
    }
  }
  return { toolError: false, toolAborted: false }
}

export function collectToolResults(prompt: LanguageModelV3Prompt): LanguageModelV3ToolResultPart[] {
  const results: LanguageModelV3ToolResultPart[] = []
  for (const message of prompt) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === "tool-result") results.push(part)
    }
  }
  return results
}

export class AgyToolGateway {
  private server?: Server
  private _url?: string
  private _token?: string
  private readonly sessions = new Map<string, Session>()
  private closed = false

  get available(): boolean {
    return this.server !== undefined && this._url !== undefined && this._token !== undefined && !this.closed
  }

  get url(): string {
    if (!this._url) throw new Error("The agy tool gateway is not running.")
    return this._url
  }

  get token(): string {
    if (!this._token) throw new Error("The agy tool gateway is not running.")
    return this._token
  }

  async start(): Promise<void> {
    if (this.server) return
    const token = randomBytes(32).toString("hex")
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        json(res, 500, { error: error instanceof Error ? error.message : String(error) })
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      server.close()
      throw new Error("The agy tool gateway did not bind to a local port.")
    }
    // The gateway lives as long as the server process; it must not keep the
    // process alive by itself.
    server.unref()
    this.server = server
    this._url = `http://127.0.0.1:${address.port}`
    this._token = token
  }

  async close(): Promise<void> {
    this.closed = true
    for (const sessionID of [...this.sessions.keys()]) {
      this.clear(sessionID, "The OpenCode agy session ended.")
    }
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** Environment inherited by agy and then by the MCP client child. */
  env(sessionID: string): Record<string, string> {
    return {
      OPENCODE_AGY_GATEWAY: this.url,
      OPENCODE_AGY_TOKEN: this.token,
      OPENCODE_AGY_SESSION: sessionID,
      OPENCODE_AGY_SERVER: MCP_SERVER,
    }
  }

  register(
    sessionID: string,
    tools: readonly LanguageModelV3FunctionTool[],
    hooks: GatewayHooks,
  ): void {
    let session = this.sessions.get(sessionID)
    if (!session) {
      session = { tools, detached: false, queued: [], pending: new Map() }
      this.sessions.set(sessionID, session)
    }
    if (session.parkTimer) {
      clearTimeout(session.parkTimer)
      session.parkTimer = undefined
    }
    session.tools = tools
    session.rejecting = undefined
    session.emit = hooks.emit
    session.park = hooks.park
    session.detached = false
    if (session.queued.length > 0) {
      const queued = session.queued.splice(0)
      for (const call of queued) this.emitCall(session, call)
      if (session.pending.size > 0) this.schedulePark(session)
    }
  }

  /**
   * Answer every tool call with an error until the next `register()`. Used
   * while the plugin delivers history parts, when there is no OpenCode step to
   * run a tool in. The tool list stays available for agy's MCP startup.
   */
  reject(sessionID: string, tools: readonly LanguageModelV3FunctionTool[], message: string): void {
    let session = this.sessions.get(sessionID)
    if (!session) {
      session = { tools, detached: false, queued: [], pending: new Map() }
      this.sessions.set(sessionID, session)
    }
    if (session.parkTimer) {
      clearTimeout(session.parkTimer)
      session.parkTimer = undefined
    }
    session.tools = tools
    session.emit = undefined
    session.park = undefined
    session.detached = false
    session.queued.length = 0
    session.rejecting = message
  }

  /**
   * Detach the current OpenCode step's stream callbacks once the step ends.
   * When `parked` is true, any late parallel tool calls that arrive while
   * OpenCode is executing earlier tools are queued and flushed on the next
   * `register()` instead of being dropped or rejected.
   */
  finishStep(sessionID: string, parked: boolean): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    if (session.parkTimer) {
      clearTimeout(session.parkTimer)
      session.parkTimer = undefined
    }
    session.emit = undefined
    session.park = undefined
    session.detached = parked
    if (!parked) session.queued.length = 0
  }

  unregister(sessionID: string): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    if (session.parkTimer) {
      clearTimeout(session.parkTimer)
      session.parkTimer = undefined
    }
    session.emit = undefined
    session.park = undefined
    session.detached = false
    session.queued.length = 0
    this.sessions.delete(sessionID)
  }

  hasPending(sessionID: string): boolean {
    return (this.sessions.get(sessionID)?.pending.size ?? 0) > 0
  }

  pendingNames(sessionID: string): string[] {
    return [...(this.sessions.get(sessionID)?.pending.values() ?? [])].map((call) => call.name)
  }

  /**
   * Resolve MCP calls from the tool results in an OpenCode model prompt.
   * Returns how many calls were released and whether OpenCode aborted a tool.
   *
   * OpenCode splits media returned by a tool (e.g. `read` on an image) out of
   * the `tool-result` into a synthetic `user` message immediately following the
   * `tool` message(s). We stage those files into the session's media directory
   * and attach their paths to the resolved tool result so agy can inspect them
   * immediately with its scoped `read_file` tool.
   */
  resolve(sessionID: string, prompt: LanguageModelV3Prompt): { resolved: number; aborted: boolean; ids: string[] } {
    const session = this.sessions.get(sessionID)
    if (!session || session.pending.size === 0) return { resolved: 0, aborted: false, ids: [] }
    let aborted = false
    const matched: Array<{ call: Pending; result: ToolResult }> = []
    let lastResolvedIndex = -1
    for (let index = 0; index < prompt.length; index++) {
      const message = prompt[index]
      if (message.role !== "tool" || !Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (part.type !== "tool-result") continue
        const call = session.pending.get(part.toolCallId)
        if (!call) continue
        const state = flags(part)
        if (state.toolAborted) aborted = true
        const result = state.toolAborted
          ? text("Cancelled by user.")
          : convertToolResult(part.output, sessionID)
        if (state.toolError) result.isError = true
        session.pending.delete(call.id)
        clearTimeout(call.timer)
        matched.push({ call, result })
        lastResolvedIndex = index
      }
    }
    if (matched.length > 0 && lastResolvedIndex >= 0) {
      const trailingMedia: string[] = []
      for (let index = lastResolvedIndex + 1; index < prompt.length; index++) {
        const message = prompt[index] as { role?: string; content?: unknown }
        if (message.role !== "user" || !Array.isArray(message.content)) continue
        for (const raw of message.content) {
          if (!raw || typeof raw !== "object") continue
          const part = raw as { type?: string; data?: unknown; mediaType?: string; filename?: string }
          if (part.type !== "file" || part.data === undefined || part.data === null) continue
          const staged = stageMediaSync({
            data: part.data,
            mediaType: part.mediaType,
            filename: part.filename,
            sessionID,
          })
          if (staged) trailingMedia.push(`${staged.reference} (call read_file on this path to view it)`)
        }
      }
      if (trailingMedia.length > 0) {
        const target = matched[matched.length - 1].result
        for (const line of trailingMedia) target.content.push({ type: "text", text: line })
      }
      for (const entry of matched) entry.call.resolve(boundToolResult(entry.result, sessionID, entry.call.id))
    }
    return { resolved: matched.length, aborted, ids: matched.map((entry) => entry.call.id) }
  }

  clear(sessionID: string, message: string): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    if (session.parkTimer) {
      clearTimeout(session.parkTimer)
      session.parkTimer = undefined
    }
    for (const call of session.pending.values()) {
      clearTimeout(call.timer)
      call.resolve(text(message, true))
    }
    session.pending.clear()
    session.queued.length = 0
    session.detached = false
    session.emit = undefined
    session.park = undefined
  }

  private emitCall(session: Session, call: ToolCall): void {
    try {
      session.emit?.(call)
    } catch (error) {
      const pending = session.pending.get(call.id)
      if (pending) {
        session.pending.delete(call.id)
        clearTimeout(pending.timer)
        pending.resolve(text(error instanceof Error ? error.message : String(error), true))
      }
    }
  }

  private schedulePark(session: Session): void {
    if (session.parkTimer) return
    // The model may emit several parallel tool calls. Give the batch a moment
    // to arrive before ending the OpenCode step and parking agy. Detach before
    // invoking park() so any later parallel tool call is queued for the next
    // step instead of being dropped into a closed stream.
    const timer = setTimeout(() => {
      session.parkTimer = undefined
      const park = session.park
      session.emit = undefined
      session.park = undefined
      session.detached = true
      park?.()
    }, PARK_DELAY)
    timer.unref?.()
    session.parkTimer = timer
  }

  private call(session: Session, name: string, input: unknown): Promise<ToolResult> {
    if (session.rejecting) return Promise.resolve(text(session.rejecting, true))
    if (!session.emit && !session.detached) {
      return Promise.resolve(text("No OpenCode model step is waiting for a tool call.", true))
    }
    const id = `opencode-agy-${randomBytes(12).toString("hex")}`
    const promise = new Promise<ToolResult>((resolve) => {
      const timer = setTimeout(() => {
        session.pending.delete(id)
        resolve(text("OpenCode did not return a tool result in time.", true))
      }, CALL_TIMEOUT)
      timer.unref?.()
      session.pending.set(id, { id, name, resolve, timer })
    })
    const call: ToolCall = { id, name, input: JSON.stringify(input ?? {}) }
    if (session.emit) {
      this.emitCall(session, call)
      this.schedulePark(session)
    } else {
      // Arrived after the previous OpenCode step parked and closed its stream.
      // Queue it so the next register() emits it immediately without dropping
      // or deadlocking agy.
      session.queued.push(call)
    }
    return promise
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (!header || !this._token) return false
    const expected = `Bearer ${this._token}`
    if (header.length !== expected.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= header.charCodeAt(i) ^ expected.charCodeAt(i)
    return diff === 0
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      json(res, 401, { error: "Unauthorized" })
      return
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.method === "GET" && url.pathname === "/health") {
      json(res, 200, { ok: true })
      return
    }
    if (req.method === "GET" && url.pathname === "/tools") {
      const sessionID = url.searchParams.get("session") ?? ""
      const session = this.sessions.get(sessionID)
      if (!session) {
        json(res, 404, { error: "Unknown OpenCode agy session." })
        return
      }
      json(res, 200, {
        tools: session.tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
        })),
      })
      return
    }
    if (req.method === "POST" && url.pathname === "/call") {
      const body = (await readBody(req)) as
        | { session?: unknown; name?: unknown; arguments?: unknown }
        | undefined
      const sessionID = typeof body?.session === "string" ? body.session : ""
      const name = typeof body?.name === "string" ? body.name : ""
      const session = this.sessions.get(sessionID)
      if (!session) {
        json(res, 404, { error: "Unknown OpenCode agy session." })
        return
      }
      if (!name) {
        json(res, 400, { error: "Missing tool name." })
        return
      }
      const result = await this.call(session, name, body?.arguments)
      json(res, 200, result)
      return
    }
    json(res, 404, { error: "Not found" })
  }
}

const SHARED = Symbol.for("opencode-agy-agent.gateway.v2")

/**
 * The gateway for this server process. OpenCode runs one plugin instance per
 * project location and replaces instances on reload, while agy processes keep
 * the gateway address they were started with. A per-instance gateway would be
 * closed under a running agy process; this one is shared and never closed by an
 * instance's cleanup, like Claude Agent's process-wide session registry.
 */
export async function sharedGateway(): Promise<AgyToolGateway> {
  const store = globalThis as unknown as Record<symbol, Promise<AgyToolGateway> | undefined>
  let pending = store[SHARED]
  if (!pending) {
    pending = (async () => {
      const gateway = new AgyToolGateway()
      await gateway.start()
      return gateway
    })()
    store[SHARED] = pending
  }
  try {
    return await pending
  } catch (error) {
    if (store[SHARED] === pending) store[SHARED] = undefined
    throw error
  }
}
