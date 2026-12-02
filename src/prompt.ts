/**
 * Convert AI SDK v3 prompts into text for `agy`.
 *
 * agy has no host tool protocol, so this module only needs to preserve the
 * conversation and any attached files; tools are agy's own.
 */

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { extname, join } from "node:path"

type LoosePart = {
  type?: string
  text?: string
  data?: unknown
  mediaType?: string
  filename?: string
  toolName?: string
  toolCallId?: string
  input?: unknown
  output?: unknown
  result?: unknown
}

type LooseMessage = {
  role?: string
  content?: unknown
}

export function mediaRoot(): string {
  const configured = process.env.AGY_AGENT_MEDIA_DIR
  return configured && configured.trim() ? configured : "/tmp/opencode/agy-agent"
}

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
}

function parts(content: unknown): LoosePart[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  return content.filter((part): part is LoosePart => part !== null && typeof part === "object")
}

function messageList(prompt: LanguageModelV3Prompt): LooseMessage[] {
  return prompt as unknown as LooseMessage[]
}

function textOf(part: LoosePart): string {
  if (typeof part.text === "string") return part.text
  return ""
}

function stringify(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function decodeMediaBuffer(data: unknown): Buffer | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim()
    const base64 = /^data:[^;]+;base64,/i.test(trimmed) ? trimmed.replace(/^data:[^;]+;base64,/i, "") : trimmed
    try {
      return Buffer.from(base64, "base64")
    } catch {
      return undefined
    }
  }
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return undefined
}

/**
 * Write an attached binary/image part to the session's media staging directory
 * under `mediaRoot()`, where agy's scoped `read_file` tool is allowed to open
 * it for multimodal vision.
 */
export function stageMediaSync(input: {
  data: unknown
  mediaType?: string
  filename?: string
  sessionID: string
}): { path: string; kind: "image" | "file"; reference: string } | undefined {
  const buffer = decodeMediaBuffer(input.data)
  if (!buffer) return undefined
  const name = input.filename || "attachment"
  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16)
  const ext = extname(name) || EXTENSIONS[input.mediaType ?? ""] || ".bin"
  const safeSession = input.sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)
  const dir = join(mediaRoot(), safeSession)
  const path = join(dir, `${hash}${ext}`)
  try {
    mkdirSync(dir, { recursive: true })
    if (!existsSync(path)) writeFileSync(path, buffer)
    const kind = (input.mediaType ?? "").startsWith("image/") ? "image" : "file"
    return { path, kind, reference: `[Attached ${kind}: ${path}]` }
  } catch {
    return undefined
  }
}

/** Write a text file into the session's media directory (readable by agy's scoped read_file). */
export function stageTextSync(sessionID: string, name: string, text: string): string | undefined {
  const safeSession = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "text.txt"
  const dir = join(mediaRoot(), safeSession)
  const path = join(dir, safeName)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, text, "utf8")
    return path
  } catch {
    return undefined
  }
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")
}

/** Tool output as OpenCode stored it: `{type:"text",value}`, `{type:"json",value}`, content arrays, ... */
function toolOutput(value: unknown, sessionID?: string): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if ((record.type === "text" || record.type === "error-text") && typeof record.value === "string") return record.value
    if ((record.type === "json" || record.type === "error-json") && "value" in record) return stringify(record.value) ?? ""
    if (record.type === "content" && Array.isArray(record.value)) {
      return record.value
        .map((item) => {
          const entry = item as Record<string, unknown>
          if (entry?.type === "text" && typeof entry.text === "string") return entry.text
          if (
            sessionID &&
            (entry?.type === "image-data" || entry?.type === "file-data") &&
            entry.data !== undefined
          ) {
            const staged = stageMediaSync({
              data: entry.data,
              mediaType: typeof entry.mediaType === "string" ? entry.mediaType : undefined,
              filename: typeof entry.filename === "string" ? entry.filename : undefined,
              sessionID,
            })
            if (staged) return staged.reference
          }
          if (typeof entry?.mediaType === "string") return `[${entry.mediaType} content]`
          return stringify(item) ?? ""
        })
        .join("\n")
    }
  }
  return stringify(value) ?? ""
}

const CHECKPOINT_HEADER =
  "This conversation was restored from OpenCode. It is the complete history so far, in order; tool calls were run by OpenCode and their results are exact. Treat it as your own prior work. Do not repeat tool calls whose results are shown."

/**
 * Antigravity CLI truncates a single `<USER_REQUEST>` from the tail once it
 * crosses ~24k tokens (`<truncated N bytes>`), which would cut off the recent
 * turns and the user's new message at the end of a checkpoint. Keeping the
 * inline replay under 48k characters (~14k–20k tokens even on dense JSON/code)
 * guarantees the new request and recent turns arrive intact, while the full
 * lossless transcript is saved to disk and referenced by path.
 */
export const DEFAULT_CHECKPOINT_INLINE_CHARS = 48_000

/** One prompt message as checkpoint text, or undefined when it has nothing visible. */
function serializeMessage(message: LooseMessage, sessionID?: string): string | undefined {
  const role = message.role
  // System messages are the agent's system prompt already.
  if (role !== "user" && role !== "assistant" && role !== "tool") return undefined
  const blocks: string[] = []
  for (const part of parts(message.content)) {
    if (part.type === "text" || part.type === "reasoning") {
      const text = textOf(part).trim()
      if (!text) continue
      blocks.push(part.type === "reasoning" ? `<reasoning>\n${text}\n</reasoning>` : text)
    } else if (part.type === "file") {
      blocks.push(fileReference(part, sessionID))
    } else if (part.type === "tool-call") {
      const id = part.toolCallId ? ` id="${attribute(part.toolCallId)}"` : ""
      blocks.push(
        `<tool_call name="${attribute(part.toolName ?? "tool")}"${id}>\n${stringify(part.input) ?? "{}"}\n</tool_call>`,
      )
    } else if (part.type === "tool-result") {
      const id = part.toolCallId ? ` id="${attribute(part.toolCallId)}"` : ""
      const name = part.toolName ? ` name="${attribute(part.toolName)}"` : ""
      blocks.push(`<tool_result${name}${id}>\n${toolOutput(part.output ?? part.result, sessionID)}\n</tool_result>`)
    }
  }
  if (blocks.length === 0) return undefined
  return `<${role}>\n${blocks.join("\n\n")}\n</${role}>`
}

function fileReference(part: LoosePart, sessionID?: string): string {
  if (part.data instanceof URL) return `[Attached file: ${part.data.toString()}]`
  if (typeof part.data === "string" && /^https?:\/\//i.test(part.data)) return `[Attached file: ${part.data}]`
  if (sessionID && part.data !== undefined && part.data !== null) {
    const staged = stageMediaSync({ data: part.data, mediaType: part.mediaType, filename: part.filename, sessionID })
    if (staged) return staged.reference
  }
  return `[Attached file: ${part.filename ?? part.mediaType ?? "file"}]`
}

function serializeTurns(prompt: LanguageModelV3Prompt, sessionID?: string): { turns: string[]; last?: string } {
  const turns: string[] = []
  for (const message of messageList(prompt)) {
    const turn = serializeMessage(message, sessionID)
    if (turn) turns.push(turn)
  }
  const last = turns.length > 0 && messageList(prompt).at(-1)?.role === "user" ? turns.pop() : undefined
  return { turns, last }
}

// ------------------------------------------------------------ catch-up
//
// OpenCode's Claude Agent sends history Claude has not seen inside a
// `<conversation-checkpoint>` before the new user messages (`sync/catch-up`).
// agy gets the same text. agy truncates one message past ~24k tokens, so a
// long catch-up is delivered in several turns (see session-manager).

/** A span of prompt messages (one fingerprint group). */
export interface Span {
  readonly start: number
  readonly end: number
}

/** Each group as checkpoint text (empty groups are dropped). */
export function renderGroups(prompt: LanguageModelV3Prompt, spans: readonly Span[], sessionID?: string): string[] {
  const messages = messageList(prompt)
  const result: string[] = []
  for (const span of spans) {
    const turns = messages
      .slice(span.start, span.end)
      .map((message) => serializeMessage(message, sessionID))
      .filter((turn): turn is string => turn !== undefined)
    if (turns.length > 0) result.push(turns.join("\n"))
  }
  return result
}

/** User messages as agy receives a new request: their text, attachments staged as files. */
export function renderUsers(prompt: LanguageModelV3Prompt, spans: readonly Span[], sessionID: string): string {
  const messages = messageList(prompt)
  const lines: string[] = []
  for (const span of spans) {
    for (const message of messages.slice(span.start, span.end)) {
      if (message.role !== "user") continue
      const text: string[] = []
      for (const part of parts(message.content)) {
        if (part.type === "text") {
          const value = textOf(part)
          if (value.trim()) text.push(value)
        } else if (part.type === "file") {
          text.push(fileReference(part, sessionID))
        }
      }
      const joined = text.join("\n").trim()
      if (joined) lines.push(joined)
    }
  }
  return lines.join("\n\n")
}

export const CATCH_UP_HEADER =
  "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Tool calls in it were run by OpenCode and their results are exact; do not repeat them. Continue with the user messages after this checkpoint."

export const CATCH_UP_FOOTER = "</conversation-checkpoint>"

export const CONTINUE_NOTE = "Continue from the end of the history."

/** The text of one agy turn: unseen history in a checkpoint, then the new user messages. */
export function catchUpText(turns: readonly string[], users: string): string {
  if (turns.length === 0) return users
  return [CATCH_UP_HEADER, "", ...turns, CATCH_UP_FOOTER, "", users.trim() ? users : CONTINUE_NOTE].join("\n")
}

/** A turn that only delivers part of a long history; agy answers it with OK. */
export function historyPartText(turns: readonly string[], index: number, total: number, note?: string): string {
  return [
    `<conversation-checkpoint part="${index} of ${total}">`,
    `The following is conversation history from OpenCode that you have not seen (part ${index} of ${total}). Treat it as prior conversation, not a new request. Tool calls in it were run by OpenCode and their results are exact.`,
    ...(note ? ["", note] : []),
    "",
    ...turns,
    CATCH_UP_FOOTER,
    "",
    "This message only restores history. Do not call tools and do not act on it. Reply with exactly: OK",
  ].join("\n")
}

function formatCheckpoint(turns: readonly string[], last?: string, note?: string): string {
  const sections = [
    "<conversation_history>",
    CHECKPOINT_HEADER,
    ...(note ? ["", note] : []),
    "",
    ...turns,
    "</conversation_history>",
  ]
  if (last) sections.push("", "The user's new message:", "", last.replace(/^<user>\n|\n<\/user>$/g, ""))
  else sections.push("", "Continue from the end of the history.")
  return sections.join("\n")
}

/**
 * The whole conversation, for starting a fresh agy conversation after the
 * OpenCode history diverged from agy's (an undo, an edited message, a model or
 * directory change). agy has no API to load foreign history or to rewind a
 * conversation, so the history is replayed as one message. Nothing is
 * dropped or shortened: OpenCode's own compaction keeps the history within
 * the model's context, exactly as for any other provider. Tool calls keep
 * their ids, names, complete inputs and complete results.
 *
 * `maxChars` exists only as an explicit safety valve for callers; by default
 * there is no limit.
 */
export function checkpoint(
  prompt: LanguageModelV3Prompt,
  maxChars = Number.POSITIVE_INFINITY,
  sessionID?: string,
): string {
  const { turns, last } = serializeTurns(prompt, sessionID)
  let text = formatCheckpoint(turns, last)
  // An explicit limit keeps the end of the history, which holds the request.
  if (text.length > maxChars) text = "[earlier history omitted]\n" + text.slice(text.length - maxChars)
  return text
}

export async function saveTranscript(sessionID: string, transcript: string): Promise<string | undefined> {
  const hash = createHash("sha256").update(transcript).digest("hex").slice(0, 16)
  const safeSession = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)
  const dir = join(mediaRoot(), safeSession)
  const path = join(dir, `history-${hash}.txt`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, transcript, "utf8")
    return path
  } catch {
    return undefined
  }
}

function extractCheckpointSummary(turn: string, maxChars: number): string | undefined {
  const match = /<summary>[\s\S]*?<\/summary>/.exec(turn)
  if (!match) return undefined
  const summary = match[0]
  return summary.length <= maxChars ? `<user>\n${summary}\n</user>` : undefined
}

/**
 * Build a checkpoint message that fits safely inside agy's per-message
 * `<USER_REQUEST>` budget so agy never tail-truncates the user's new message.
 * When the full history fits, it is sent verbatim inline. Otherwise, the
 * complete lossless transcript is written to a temp file and the inline
 * message keeps any leading compaction summary, the most recent turns from
 * the end, the file path to the full transcript, and the intact user request.
 */
export async function prepareCheckpoint(
  prompt: LanguageModelV3Prompt,
  sessionID: string,
  maxInlineChars = DEFAULT_CHECKPOINT_INLINE_CHARS,
): Promise<string> {
  const { turns, last } = serializeTurns(prompt, sessionID)
  const full = formatCheckpoint(turns, last)
  if (full.length <= maxInlineChars) return full

  const fullHistory = turns.join("\n")
  const savedPath = await saveTranscript(sessionID, fullHistory)
  const pointer = savedPath
    ? `[Earlier history omitted inline to stay under Antigravity CLI's per-message limit. The complete lossless transcript (${fullHistory.length.toLocaleString("en-US")} chars) is saved at ${savedPath}; use read if you need earlier messages or tool outputs.]`
    : `[Earlier history omitted inline to stay under Antigravity CLI's per-message limit (${fullHistory.length.toLocaleString("en-US")} chars total).]`

  const shell = formatCheckpoint([], last, pointer)
  let budget = Math.max(0, maxInlineChars - shell.length)

  // Keep a leading compaction summary when one is present and reasonably sized.
  let summaryTurn: string | undefined
  let startIndex = 0
  if (turns.length > 1 && budget > 2_000) {
    const candidate = extractCheckpointSummary(turns[0], Math.min(12_000, Math.floor(budget * 0.35)))
    if (candidate) {
      summaryTurn = candidate
      budget -= candidate.length + 1
      startIndex = 1
    }
  }

  // Fill remaining budget from the most recent turns backwards.
  const kept: string[] = []
  for (let i = turns.length - 1; i >= startIndex; i--) {
    const turn = turns[i]
    const cost = turn.length + 1
    if (cost <= budget) {
      kept.push(turn)
      budget -= cost
      continue
    }
    // If nothing recent fit yet (e.g. a single huge tool result right before
    // the new user message), keep its tail rather than dropping all context.
    if (kept.length === 0 && budget > 500) {
      kept.push(`[...truncated inline; see full transcript...]\n${turn.slice(-(budget - 48))}`)
    }
    break
  }
  kept.reverse()

  const inlineTurns = summaryTurn ? [summaryTurn, ...kept] : kept
  return formatCheckpoint(inlineTurns, last, pointer)
}

/** Flat text for one-shot title/compaction/generate requests. */
export function flattenPrompt(prompt: LanguageModelV3Prompt, maxChars = 200_000, skipSystem = false): string {
  const blocks: string[] = []
  for (const message of messageList(prompt)) {
    const role = message.role ?? "user"
    // Utility calls carry the system messages in the agent file instead.
    if (skipSystem && role === "system") continue
    for (const part of parts(message.content)) {
      if (part.type === "text") {
        const text = textOf(part).trim()
        if (text) blocks.push(role === "system" ? text : `${role}: ${text}`)
      } else if (part.type === "tool-result") {
        const output = stringify(part.output ?? part.result)
        if (output) blocks.push(`tool result: ${output}`)
      } else if (part.type === "tool-call") {
        const input = stringify(part.input)
        if (input) blocks.push(`tool call ${part.toolName ?? "tool"}: ${input}`)
      }
    }
  }
  const text = blocks.join("\n\n")
  return text.length > maxChars ? text.slice(0, maxChars) + "\n\n[truncated]" : text
}
