/**
 * Convert AI SDK v3 prompts into text for `agy`.
 *
 * agy has no host tool protocol, so this module only needs to preserve the
 * conversation and any attached files; tools are agy's own.
 */

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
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

const MEDIA_ROOT = process.env.AGY_AGENT_MEDIA_DIR || "/tmp/opencode/agy-agent"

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

async function materialize(part: LoosePart, sessionID: string): Promise<string | undefined> {
  const name = part.filename || "attachment"
  if (part.data instanceof URL) return `[Attached file: ${part.data.toString()}]`
  if (typeof part.data === "string" && /^https?:\/\//i.test(part.data)) return `[Attached file: ${part.data}]`
  if (part.data === undefined || part.data === null) return `[Attached file: ${name}]`

  let buffer: Buffer
  if (typeof part.data === "string") {
    // AI SDK file data is base64 when sent as a string.
    try {
      buffer = Buffer.from(part.data, "base64")
    } catch {
      return `[Attached file: ${name}]`
    }
  } else if (part.data instanceof Uint8Array) {
    buffer = Buffer.from(part.data)
  } else if (part.data instanceof ArrayBuffer) {
    buffer = Buffer.from(part.data)
  } else {
    return `[Attached file: ${name}]`
  }

  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16)
  const ext = extname(name) || EXTENSIONS[part.mediaType ?? ""] || ".bin"
  const safeSession = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)
  const dir = join(MEDIA_ROOT, safeSession)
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

export function isPrefix(previous: readonly string[], next: readonly string[]): boolean {
  if (previous.length > next.length) return false
  return previous.every((value, index) => value === next[index])
}

/** A bounded transcript for starting a fresh agy conversation after a divergence. */
export function checkpoint(prompt: LanguageModelV3Prompt, maxChars = 48_000): string {
  const lines: string[] = []
  for (const message of messageList(prompt)) {
    const role = message.role
    if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") continue
    const content = parts(message.content)
    const texts: string[] = []
    for (const part of content) {
      if (part.type === "text") {
        const text = textOf(part).trim()
        if (text) texts.push(text)
      } else if (part.type === "tool-call") {
        const input = stringify(part.input)
        texts.push(`[tool call: ${part.toolName ?? "tool"}${input ? ` ${input.slice(0, 2000)}` : ""}]`)
      } else if (part.type === "tool-result") {
        const output = stringify(part.output ?? part.result)
        if (output) texts.push(`[tool result: ${output.slice(0, 2000)}]`)
      }
    }
    if (texts.length === 0) continue
    const label = role === "assistant" ? "Assistant" : role === "tool" ? "Tool" : role === "system" ? "System" : "User"
    lines.push(`${label}:\n${texts.join("\n")}`)
  }
  // Keep the most recent turns when the transcript is too large.
  let joined = lines.join("\n\n")
  while (joined.length > maxChars && lines.length > 1) {
    lines.shift()
    joined = lines.join("\n\n")
  }
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined
}

/** Flat text for one-shot title/compaction/generate requests. */
export function flattenPrompt(prompt: LanguageModelV3Prompt, maxChars = 200_000): string {
  const blocks: string[] = []
  for (const message of messageList(prompt)) {
    const role = message.role ?? "user"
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

function requestMessages(messages: unknown): LooseMessage[] {
  if (!Array.isArray(messages)) return []
  return messages as LooseMessage[]
}

/** A fast local title, so using agy does not add a 20s process for every new chat. */
export function makeTitle(messages: unknown): string | undefined {
  const list = requestMessages(messages)
  const users = list.filter((message) => message.role === "user")
  for (let index = users.length - 1; index >= 0; index--) {
    const texts: string[] = []
    for (const part of parts(users[index]?.content)) {
      if (part.type === "text") {
        const text = textOf(part).trim()
        if (text) texts.push(text)
      }
    }
    const raw = texts.join(" ").replace(/```[\s\S]*?```/g, " ")
    const clean = raw
      .replace(/<[^>]+>/g, " ")
      .replace(/[#*_`>\[\]()|]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    if (!clean) continue
    const short = clean.length > 70 ? clean.slice(0, 67).trimEnd() + "..." : clean
    return short.charAt(0).toUpperCase() + short.slice(1)
  }
  return undefined
}
