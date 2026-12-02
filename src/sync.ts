/**
 * Continuity engine: decides what agy must receive so its native conversation
 * holds exactly the history in OpenCode's prompt.
 *
 * Same model as OpenCode's Claude Agent provider (`sync/fingerprint.ts`,
 * `sync/decide.ts`, `sync/checkpoints.ts`): every prompt group (a user turn,
 * an assistant message, a tool result) is fingerprinted. The record keeps the
 * fingerprints of everything agy has in its conversation. On the next request:
 *
 * - every recorded group still matches and only new groups follow: continue
 *   (only user messages) or catch up (other groups agy has not seen, such as
 *   turns another provider answered), in the same conversation;
 * - a recorded group changed (a plugin pruned or compressed it, an edit, an
 *   undo, a regenerate, a marker added to an earlier reply): branch from the
 *   last checkpoint whose groups all still match, restoring the opaque
 *   conversation snapshot taken there, and catch up from that point; without
 *   such a checkpoint the conversation is rebuilt from the whole prompt;
 * - nothing matches: a fresh conversation with the whole prompt.
 *
 * Claude Agent forks its transcript at a message id. agy has no fork or rewind
 * in print mode, so a checkpoint carries the id of a snapshot of agy's
 * conversation files, taken when agy was idle at that group boundary.
 */

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"

export interface Group {
  readonly hash: string
  readonly role: "user" | "assistant" | "tool"
  /** Index of the group's first prompt message. */
  readonly start: number
  /** Index after the group's last prompt message. */
  readonly end: number
}

export interface Checkpoint {
  readonly hash: string
  /**
   * Snapshot of agy's conversation whose content is exactly the groups up to
   * and including this one. Only set at boundaries where agy was idle.
   */
  readonly snap?: string
  /** Text of agy's own reply (its groups only), to recognize text a plugin added to it later. */
  readonly text?: string
  /** Annotations delivered after `snap` was taken: a restore must send them again. */
  readonly missing?: readonly string[]
}

export interface SyncRecord {
  readonly history?: readonly Checkpoint[]
  /** The last turn was cancelled: agy owns its partial reply. */
  readonly interrupted?: boolean
  /** agy ran its own tools (no bridge): every reply right after the record is agy's own. */
  readonly ownsReply?: boolean
}

type LoosePart = Record<string, unknown> & { type?: string }
type LooseMessage = { role?: string; content?: unknown }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString("base64"))
  if (value instanceof URL) return JSON.stringify(value.href)
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>
    const fields: string[] = []
    for (const key of Object.keys(object).sort()) {
      if (object[key] !== undefined) fields.push(`${JSON.stringify(key)}:${canonical(object[key])}`)
    }
    return `{${fields.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

function contentParts(message: LooseMessage): LoosePart[] {
  if (typeof message.content === "string") return [{ type: "text", text: message.content }]
  if (!Array.isArray(message.content)) return []
  return message.content.filter((part): part is LoosePart => part !== null && typeof part === "object")
}

function parseInput(input: unknown): unknown {
  if (typeof input !== "string") return input
  try {
    return JSON.parse(input)
  } catch {
    return input
  }
}

function stripProviderOptions(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const copy = { ...(value as Record<string, unknown>) }
  delete copy.providerOptions
  if (copy.type === "content" && Array.isArray(copy.value)) {
    copy.value = copy.value.map((item) => {
      if (!item || typeof item !== "object") return item
      const entry = { ...(item as Record<string, unknown>) }
      delete entry.providerOptions
      return entry
    })
  }
  return copy
}

/**
 * What the model sees of a message. Reasoning and provider options differ by
 * the model that produced or receives the message, so they do not count
 * (the same rule as Claude Agent's fingerprint).
 */
function visible(message: LooseMessage): unknown[] {
  const parts: unknown[] = []
  let text = ""
  for (const part of contentParts(message)) {
    if (part.type === "reasoning") continue
    if (part.type === "text") {
      text += typeof part.text === "string" ? part.text : ""
      continue
    }
    if (text) parts.push({ type: "text", text })
    text = ""
    if (part.type === "file") {
      const data = part.data
      const encoded =
        data instanceof URL
          ? data.href
          : typeof data === "string"
            ? data
            : data instanceof Uint8Array
              ? Buffer.from(data).toString("base64")
              : data instanceof ArrayBuffer
                ? Buffer.from(data).toString("base64")
                : canonical(data)
      parts.push({ type: "file", mediaType: part.mediaType, data: encoded })
      continue
    }
    if (part.type === "tool-call") {
      parts.push({ type: "tool-call", id: part.toolCallId, name: part.toolName, input: parseInput(part.input) })
      continue
    }
    if (part.type === "tool-result") {
      parts.push({
        type: "tool-result",
        id: part.toolCallId,
        name: part.toolName,
        output: stripProviderOptions(part.output ?? part.result),
      })
    }
  }
  if (text) parts.push({ type: "text", text })
  return parts
}

/** OpenCode lowers media returned by a tool into this separate user message. */
export function isToolMedia(message: LooseMessage): boolean {
  const content = contentParts(message)
  return (
    message.role === "user" &&
    content.length > 1 &&
    content[0]?.type === "text" &&
    content[0].text === "Attached media from tool result:" &&
    content.slice(1).every((part) => part.type === "file")
  )
}

/**
 * Prompt groups. Consecutive user messages form one group (one submitted
 * input), a tool message and the media OpenCode split out of it form one.
 * `prefix` keeps a recorded user boundary when a later user message arrived
 * without a reply in between.
 */
export function groups(prompt: LanguageModelV3Prompt, prefix: readonly { readonly hash: string }[] = []): Group[] {
  const messages = prompt as unknown as LooseMessage[]
  const result: Group[] = []
  let i = 0
  while (i < messages.length) {
    const message = messages[i]
    const start = i
    i++
    const role = message.role
    if (role !== "user" && role !== "assistant" && role !== "tool") continue
    const parts = visible(message)
    if (parts.length === 0) continue
    const members = [hash(parts)]
    if (role === "user") {
      while (i < messages.length) {
        const checkpoint = prefix[result.length]
        if (checkpoint && hash({ role, members: [...members].sort() }) === checkpoint.hash) break
        const next = messages[i]
        if (next.role !== "user") break
        const nextParts = visible(next)
        if (nextParts.length > 0) members.push(hash(nextParts))
        i++
      }
      members.sort()
    }
    if (role === "tool") {
      const next = messages[i]
      if (next && isToolMedia(next)) {
        members.push(hash(visible(next)))
        i++
      }
    }
    result.push({ hash: hash({ role, members }), role, start, end: i })
  }
  return result
}

/** One tool call agy made in the step being recorded (gateway id, OpenCode name, input JSON). */
export interface ReplyToolCall {
  readonly id: string
  readonly name: string
  readonly input: string
}

/**
 * Fingerprint of agy's reply in the current step, in the shape OpenCode stores
 * it: the streamed text, then the tool calls the gateway emitted.
 */
export function replyHash(text: string, calls: readonly ReplyToolCall[]): string | undefined {
  const content: LoosePart[] = []
  if (text) content.push({ type: "text", text })
  for (const call of calls) content.push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.input })
  if (content.length === 0) return undefined
  const [group] = groups([{ role: "assistant", content }] as unknown as LanguageModelV3Prompt)
  return group?.hash
}

/**
 * Text a plugin added to one of agy's own replies after agy wrote it (a
 * message-id marker, a nudge): the reply is otherwise unchanged, so agy keeps
 * its conversation and is told the added text instead of replaying history.
 */
export interface Annotation {
  readonly index: number
  readonly note: string
  /** The reply's text as the prompt has it now. */
  readonly text: string
}

function tail(text: string, length = 80): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > length ? `…${flat.slice(-length)}` : flat
}

/** Whether prompt group `group` is recorded reply `checkpoint` with only text added. */
export function annotation(
  prompt: LanguageModelV3Prompt,
  group: Group,
  checkpoint: Checkpoint,
  index: number,
): Annotation | undefined {
  if (checkpoint.text === undefined || group.role !== "assistant" || group.end - group.start !== 1) return undefined
  const message = (prompt as unknown as LooseMessage[])[group.start]
  const parts = contentParts(message)
  if (parts.some((part) => part.type !== "text" && part.type !== "tool-call" && part.type !== "reasoning")) return undefined
  const text = parts
    .filter((part) => part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
  const calls = parts
    .filter((part) => part.type === "tool-call")
    .map((part) => ({
      id: String(part.toolCallId ?? ""),
      name: String(part.toolName ?? ""),
      input: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
    }))
  // The same tool calls, and the recorded text: only text was added.
  if (replyHash(checkpoint.text, calls) !== checkpoint.hash) return undefined
  if (replyHash(text, calls) !== group.hash) return undefined
  const old = checkpoint.text
  let added: string
  let where: "end" | "start"
  if (text.startsWith(old)) {
    added = text.slice(old.length)
    where = "end"
  } else if (text.endsWith(old)) {
    added = text.slice(0, text.length - old.length)
    where = "start"
  } else {
    return undefined
  }
  const which = old.trim() ? `Your earlier reply ending "${tail(old)}"` : "One of your earlier replies"
  return {
    index,
    text,
    note: `${which} now ${where === "end" ? "ends" : "starts"} with this text, which OpenCode added to it: ${JSON.stringify(added)}`,
  }
}

export type Decision =
  | { readonly kind: "fresh"; readonly start: 0 }
  | { readonly kind: "changed"; readonly start: 0; readonly matched: number }
  | {
      readonly kind: "continue" | "catch-up"
      readonly start: number
      readonly matched: number
      /** Annotations of recorded replies to deliver with this request. */
      readonly notes?: readonly Annotation[]
    }

/** Claude Agent's `SyncDecision.decide`, on agy's record, plus annotations of agy's own replies. */
export function decide(prompt: LanguageModelV3Prompt, record?: SyncRecord): Decision {
  const saved = record?.history ?? []
  const list = groups(prompt, record?.interrupted ? saved : undefined)
  if (saved.length === 0) return { kind: "fresh", start: 0 }
  let matched = 0
  const notes: Annotation[] = []
  while (matched < saved.length && matched < list.length) {
    if (saved[matched].hash !== list[matched].hash) {
      const note = annotation(prompt, list[matched], saved[matched], matched)
      if (!note) break
      notes.push(note)
    }
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 }
  if (matched < saved.length) return { kind: "changed", start: 0, matched }
  // agy's conversation owns the interrupted reply, not OpenCode's partial copy.
  const messages = prompt as unknown as LooseMessage[]
  while ((record?.interrupted || record?.ownsReply) && list[matched]?.role === "assistant") {
    const reply = messages[list[matched].start]
    if (!record.ownsReply && contentParts(reply).some((part) => part.type === "tool-call")) break
    matched++
  }
  const start = list[matched]?.start ?? prompt.length
  if (record?.interrupted && start === prompt.length) return { kind: "changed", start: 0, matched }
  const missed = list.slice(matched)
  const kind = missed.some((group) => group.role !== "user") ? "catch-up" : "continue"
  return notes.length > 0 ? { kind, start, matched, notes } : { kind, start, matched }
}

/**
 * The last checkpoint to branch from: a snapshot whose groups all still match
 * the prompt, never between a tool call and its result, and never the final
 * user group (an undo can resubmit identical input; it is the new turn).
 */
export function branchPoint(
  prompt: LanguageModelV3Prompt,
  record?: SyncRecord,
): { snap: string; start: number; history: Checkpoint[]; notes: string[]; annotations: Annotation[] } | undefined {
  const list = groups(prompt)
  const history = record?.history ?? []
  const messages = prompt as unknown as LooseMessage[]
  const pending = new Set<string>()
  const annotations: Annotation[] = []
  let found: { snap: string; start: number; history: Checkpoint[]; notes: string[]; annotations: Annotation[] } | undefined
  for (let i = 0; i < list.length; i++) {
    const group = list[i]
    if (i === list.length - 1 && group.role === "user") break
    const checkpoint = history[i]
    if (!checkpoint) break
    if (checkpoint.hash !== group.hash) {
      const note = annotation(prompt, group, checkpoint, i)
      if (!note) break
      annotations.push(note)
    }
    for (const message of messages.slice(group.start, group.end)) {
      for (const part of contentParts(message)) {
        const id = typeof part.toolCallId === "string" ? part.toolCallId : undefined
        if (!id) continue
        if (part.type === "tool-call") pending.add(id)
        if (part.type === "tool-result") pending.delete(id)
      }
    }
    if (checkpoint.snap && pending.size === 0) {
      found = {
        snap: checkpoint.snap,
        start: group.end,
        history: history.slice(0, i + 1).map((item) => ({ ...item })),
        // What the snapshot lacks: annotations delivered after it was taken,
        // and those of its groups that this prompt adds.
        notes: [...(checkpoint.missing ?? []), ...annotations.map((item) => item.note)],
        annotations: [...annotations],
      }
    }
  }
  return found
}

/**
 * The record after a step: the prompt's groups, then agy's reply. A recorded
 * snapshot is kept only while every group up to it is unchanged or only
 * annotated; a kept snapshot remembers the annotations it lacks.
 */
export function buildHistory(input: {
  prompt: LanguageModelV3Prompt
  previous?: readonly Checkpoint[]
  /** Hash and text of agy's reply in this step, when it produced one. */
  reply?: { hash: string; text: string }
  /** Snapshots taken during this request (history parts), by group index. */
  snaps?: ReadonlyMap<number, string>
  /** Annotations delivered with this request, by group index. */
  notes?: ReadonlyMap<number, Annotation>
  /** Indices whose annotation was not delivered: keep the recorded checkpoint. */
  keep?: ReadonlySet<number>
}): Checkpoint[] {
  const list = groups(input.prompt)
  const history: Checkpoint[] = []
  const delivered = [...(input.notes?.values() ?? [])]
  let consistent = true
  for (let i = 0; i < list.length; i++) {
    const group = list[i]
    const previous = input.previous?.[i]
    if (previous && input.keep?.has(i)) {
      history.push(previous)
      continue
    }
    const annotated = input.notes?.get(i)
    if (!previous || (previous.hash !== group.hash && !annotated)) consistent = false
    const fresh = input.snaps?.get(i)
    const snap = fresh ?? (consistent ? previous?.snap : undefined)
    const text = annotated?.text ?? (consistent && previous?.hash === group.hash ? previous?.text : undefined)
    // A snapshot taken before this request lacks the annotations delivered now
    // for its own and earlier groups.
    const lacking = snap && !fresh ? delivered.filter((note) => note.index <= i).map((note) => note.note) : []
    const missing = [...(snap && !fresh ? (previous?.missing ?? []) : []), ...lacking]
    history.push({
      hash: group.hash,
      ...(snap ? { snap } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(missing.length > 0 ? { missing } : {}),
    })
  }
  if (input.reply) history.push({ hash: input.reply.hash, text: input.reply.text })
  return history
}

/** The text that tells agy about annotations, before the rest of a request. */
export function annotationText(notes: readonly string[]): string {
  if (notes.length === 0) return ""
  return ["<opencode-annotations>", ...notes.map((note) => `- ${note}`), "</opencode-annotations>"].join("\n")
}

/** Key of the snapshot for a history prefix: identical prefixes share it. */
export function snapKey(conversationID: string, history: readonly Checkpoint[]): string {
  return createHash("sha256")
    .update(conversationID)
    .update("\0")
    .update(history.map((item) => item.hash).join(","))
    .digest("hex")
    .slice(0, 32)
}
