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

async function materialize(part: LoosePart, sessionID: string): Promise<string | undefined> {
  const name = part.filename || "attachment"
  if (part.data instanceof URL) return `[Attached file: ${part.data.toString()}]`
  if (typeof part.data === "string" && /^https?:\/\//i.test(part.data)) return `[Attached file: ${part.data}]`
  if (part.data === undefined || part.data === null) return `[Attached file: ${name}]`

  const buffer = decodeMediaBuffer(part.data)
  if (!buffer) return `[Attached file: ${name}]`

  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16)
  const ext = extname(name) || EXTENSIONS[part.mediaType ?? ""] || ".bin"
  const safeSession = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)
  const dir = join(mediaRoot(), safeSession)
  const path = join(dir, `${hash}${ext}`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, buffer)
    const kind = (part.mediaType ?? "").startsWith("image/") ? "image" : "file"
    return `[Attached ${kind}: ${path}]`
  } catch {
    return `[Attached file: ${name}]`
  }
}

async function userMessageText(message: LooseMessage, sessionID: string): Promise<string> {
  const lines: string[] = []
  for (const part of parts(message.content)) {
    if (part.type === "text") {
      const text = textOf(part)
      if (text.trim()) lines.push(text)
      continue
    }
    if (part.type === "file") {
      const reference = await materialize(part, sessionID)
      if (reference) lines.push(reference)
    }
  }
  return lines.join("\n").trim()
}

/** Every user message in the prompt, in order. Used for continuity decisions. */
export async function promptUserTexts(
  prompt: LanguageModelV3Prompt,
  sessionID: string,
): Promise<string[]> {
  const result: string[] = []
  for (const message of messageList(prompt)) {
    if (message.role !== "user") continue
    const text = await userMessageText(message, sessionID)
    if (text) result.push(text)
  }
  return result
}

// ------------------------------------------------------------ catch-up
//
// The same idea as OpenCode's Claude Agent `sync/catch-up`: when the chat ran
// on another provider for a while (or another model answered a regenerate),
// the agy conversation is still valid but is missing those turns. They are
// sent once, inside a checkpoint, at the start of the next agy turn, so agy
// resumes its own conversation (prompt cache kept) and also knows what the
// other model said and which tools it ran.

/** Tool call ids this plugin creates: the gateway's and native-mode ids. */
const OWN_TOOL_CALL = /^(opencode-agy-|agy-tool-|agy-subagent-)/

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

/** Key for an assistant text as agy streamed it and OpenCode stored it. */
export function replyKey(text: string): string | undefined {
  // Context plugins (such as the one providing `compress`) append message-id
  // markers like `@12@` to every message in the prompt; they are not part of
  // what agy wrote.
  const normalized = text
    .replace(/(\s*@\d+@)+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
  return normalized ? `t:${digest(normalized)}` : undefined
}

function assistantText(message: LooseMessage): string {
  return parts(message.content)
    .filter((part) => part.type === "text")
    .map(textOf)
    .join("")
}

/**
 * Keys of a non-user message that agy has not seen, or none when agy already
 * has it (its own reply or tool result, or a message caught up before).
 */
function unseenKeys(message: LooseMessage, seen: ReadonlySet<string>): string[] {
  const keys: string[] = []
  for (const part of parts(message.content)) {
    if (part.type !== "tool-call" && part.type !== "tool-result") continue
    const id = part.toolCallId ?? ""
    if (OWN_TOOL_CALL.test(id) || seen.has(`id:${id}`)) continue
    keys.push(`id:${id}`)
  }
  if (message.role === "assistant") {
    const candidates = replyCandidates(assistantText(message))
    if (candidates.length > 0 && !candidates.some((key) => seen.has(key))) keys.push(candidates[0])
  }
  return keys
}

/**
 * Keys an assistant message may match. Other plugins annotate the prompt
 * (a context-management plugin appends ` @12@` to every message), so besides
 * the exact text, versions without up to two short leading/trailing tokens
 * also count as the same reply. The first key is the exact one.
 */
function replyCandidates(text: string): string[] {
  const exact = replyKey(text)
  if (!exact) return []
  const tokens = text.replace(/\s+/g, " ").trim().split(" ")
  const keys = new Set([exact])
  for (let head = 0; head <= 2; head++) {
    for (let tail = 0; tail <= 2; tail++) {
      if (head + tail === 0 || head + tail >= tokens.length) continue
      const dropped = [...tokens.slice(0, head), ...tokens.slice(tokens.length - tail)]
      if (dropped.some((token) => token.length > 40)) continue
      const key = replyKey(tokens.slice(head, tokens.length - tail).join(" "))
      if (key) keys.add(key)
    }
  }
  return [...keys]
}

/** Every key agy knows after receiving the whole prompt (fresh conversation). */
export function promptKeys(prompt: LanguageModelV3Prompt): string[] {
  const keys: string[] = []
  for (const message of messageList(prompt)) {
    if (message.role !== "assistant" && message.role !== "tool") continue
    keys.push(...unseenKeys(message, new Set()))
  }
  return keys
}

export const CATCH_UP_HEADER =
  "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen: another model answered these turns. Treat it as prior conversation, not a new request. Tool calls were run by OpenCode and their results are exact; files may have changed because of them. Do not repeat tool calls whose results are shown. Continue with the user message after this checkpoint."

/**
 * The text for the next agy turn when it resumes after `knownUsers` user
 * messages. Returns undefined when nothing but new user messages follows (the
 * plain resume path), `{ tooLarge: true }` when the missed history does not fit
 * one agy message (the caller rebuilds the conversation losslessly instead).
 */
export async function catchUp(
  prompt: LanguageModelV3Prompt,
  knownUsers: number,
  seen: ReadonlySet<string>,
  sessionID: string,
  maxInlineChars = DEFAULT_CHECKPOINT_INLINE_CHARS,
): Promise<{ text: string; keys: string[] } | { tooLarge: true } | undefined> {
  const messages = messageList(prompt).filter((message) => message.role !== "system")
  // Position right after the last user message agy already received; user
  // messages are counted exactly as promptUserTexts() counts them.
  let start = knownUsers === 0 ? 0 : messages.length
  let counted = 0
  for (let i = 0; i < messages.length && knownUsers > 0; i++) {
    if (messages[i].role !== "user") continue
    if (!(await userMessageText(messages[i], sessionID))) continue
    counted++
    if (counted === knownUsers) {
      start = i + 1
      break
    }
  }
  const missed = messages.slice(start)
  let last = -1
  const keys: string[] = []
  missed.forEach((message, index) => {
    if (message.role !== "assistant" && message.role !== "tool") return
    const unseen = unseenKeys(message, seen)
    if (unseen.length === 0) return
    keys.push(...unseen)
    last = index
  })
  if (last < 0) return undefined
  const unique = [...new Set(keys)]

  // History: the user messages agy has not received and the messages it has
  // not seen, up to the last unseen one. agy's own replies are skipped.
  const history = missed
    .slice(0, last + 1)
    .filter((message) => message.role === "user" || unseenKeys(message, seen).length > 0)
  const serialized = serializeTurns(history as unknown as LanguageModelV3Prompt, sessionID)
  const turns = serialized.last ? [...serialized.turns, serialized.last] : serialized.turns
  const after: string[] = []
  for (const message of missed.slice(last + 1)) {
    if (message.role !== "user") continue
    const text = await userMessageText(message, sessionID)
    if (text) after.push(text)
  }
  const text = [
    CATCH_UP_HEADER,
    "",
    ...turns,
    "</conversation-checkpoint>",
    "",
    after.length > 0 ? after.join("\n\n") : "Continue from the end of the history.",
  ].join("\n")
  if (text.length > maxInlineChars) return { tooLarge: true }
  return { text, keys: unique }
}

export function isPrefix(previous: readonly string[], next: readonly string[]): boolean {
  if (previous.length > next.length) return false
  return previous.every((value, index) => value === next[index])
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

function serializeTurns(prompt: LanguageModelV3Prompt, sessionID?: string): { turns: string[]; last?: string } {
  const turns: string[] = []
  for (const message of messageList(prompt)) {
    const role = message.role
    // System messages are the agent's system prompt already.
    if (role !== "user" && role !== "assistant" && role !== "tool") continue
    const blocks: string[] = []
    for (const part of parts(message.content)) {
      if (part.type === "text" || part.type === "reasoning") {
        const text = textOf(part).trim()
        if (!text) continue
        blocks.push(part.type === "reasoning" ? `<reasoning>\n${text}\n</reasoning>` : text)
      } else if (part.type === "file") {
        if (part.data instanceof URL) {
          blocks.push(`[Attached file: ${part.data.toString()}]`)
        } else if (typeof part.data === "string" && /^https?:\/\//i.test(part.data)) {
          blocks.push(`[Attached file: ${part.data}]`)
        } else if (sessionID && part.data !== undefined && part.data !== null) {
          const staged = stageMediaSync({
            data: part.data,
            mediaType: part.mediaType,
            filename: part.filename,
            sessionID,
          })
          blocks.push(staged?.reference ?? `[Attached file: ${part.filename ?? part.mediaType ?? "file"}]`)
        } else {
          blocks.push(`[Attached file: ${part.filename ?? part.mediaType ?? "file"}]`)
        }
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
    if (blocks.length === 0) continue
    turns.push(`<${role}>\n${blocks.join("\n\n")}\n</${role}>`)
  }
  const last = turns.length > 0 && messageList(prompt).at(-1)?.role === "user" ? turns.pop() : undefined
  return { turns, last }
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

async function saveTranscript(sessionID: string, transcript: string): Promise<string | undefined> {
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
