/**
 * AI SDK v3 language model backed by the local Antigravity CLI.
 *
 * The model emits normal text parts and marks agy's own tool steps as
 * provider-executed calls, so OpenCode records them without trying to execute
 * tools it does not have.
 */

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { classifyAgyFailure, type AgyEvent, type AgyResult, type AgyStep } from "./agy.js"
import type { ModelRequest, RequestKind, RunOutput, UsageDelta } from "./session-manager.js"
import { PROVIDER_ID } from "./settings.js"
import { isAbortError, toolName } from "./util.js"

export const KIND_HEADER = "x-opencode-agy-kind"
export const SESSION_HEADER = "x-opencode-agy-session"

const HIDDEN_TOOLS = new Set([
  "ask_permission",
  "ask_custom_permission",
  "ask_question",
  "finish",
  "list_permissions",
  "wait",
  "wait_5_seconds",
])

export interface Dependencies {
  run: (request: ModelRequest) => Promise<RunOutput>
}

let counter = 0

function stringifyInput(value: unknown): string {
  try {
    const result = JSON.stringify(value ?? {})
    return result === undefined ? "{}" : result
  } catch {
    return "{}"
  }
}

function usage(delta: UsageDelta): LanguageModelV3Usage {
  const input = delta.input || undefined
  const cacheRead = delta.cacheRead || undefined
  const output = delta.output || undefined
  const thinking = delta.thinking || undefined
  const totalInput = delta.input + delta.cacheRead || undefined
  const text = Math.max(0, delta.output - delta.thinking) || undefined
  return {
    inputTokens: {
      total: totalInput,
      noCache: input,
      cacheRead,
      cacheWrite: 0,
    },
    outputTokens: {
      total: output,
      text,
      reasoning: thinking,
    },
    raw: delta.raw,
  }
}

function stepKey(step: AgyStep, fallback: number): string {
  return `${step.step_index ?? fallback}`
}

export class AgyLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = PROVIDER_ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
  ) {}

  async doGenerate(): Promise<never> {
    throw new Error("Antigravity (agy) models only support streaming.")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const providerOptions = (options.providerOptions?.[PROVIDER_ID] ?? {}) as Record<string, unknown>
    const headers = options.headers ?? {}
    const headerKind = headers[KIND_HEADER]
    const kind: RequestKind =
      headerKind === "primary" || headerKind === "compaction" || headerKind === "title" || headerKind === "generate"
        ? headerKind
        : "primary"
    const sessionID =
      typeof providerOptions.agySessionID === "string"
        ? providerOptions.agySessionID
        : typeof headers[SESSION_HEADER] === "string"
          ? headers[SESSION_HEADER]
          : undefined
    const model =
      typeof providerOptions.agyModel === "string" ? providerOptions.agyModel : this.modelId
    const host = typeof providerOptions.agyHost === "string" ? providerOptions.agyHost : ""
    const directory =
      typeof providerOptions.agyDirectory === "string" ? providerOptions.agyDirectory : process.cwd()
    const agentID = typeof providerOptions.agyAgentID === "string" ? providerOptions.agyAgentID : "build"

    const turn = ++counter
    let textSequence = 0
    let textID = `agy-text-${turn}-${textSequence}`
    let textOpen = false
    let text = ""
    let closed = false
    let cancelled = false
    let task: Promise<void> | undefined
    const tools = new Map<string, { id: string; name: string; settled: boolean }>()
    let fallbackStep = 0

    return new Promise<LanguageModelV3StreamResult>((resolve) => {
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          const enqueue = (part: LanguageModelV3StreamPart) => {
            if (closed || cancelled) return
            controller.enqueue(part)
          }
          const closeText = () => {
            if (!textOpen) return
            enqueue({ type: "text-end", id: textID })
            textOpen = false
          }
          const emitText = (delta: string) => {
            if (!delta) return
            if (!textOpen) {
              textID = `agy-text-${turn}-${++textSequence}`
              enqueue({ type: "text-start", id: textID })
              textOpen = true
            }
            text += delta
            enqueue({ type: "text-delta", id: textID, delta })
          }
          const emitToolCall = (step: AgyStep) => {
            const info = step.tool_info
            const raw = info?.name || step.tool_name || "tool"
            if (HIDDEN_TOOLS.has(raw)) return undefined
            const key = stepKey(step, fallbackStep)
            const existing = tools.get(key)
            if (existing) return existing
            const id = `agy-tool-${turn}-${key}`
            const name = toolName(raw)
            const input = stringifyInput(info?.parameters)
            closeText()
            enqueue({ type: "tool-input-start", id, toolName: name, providerExecuted: true })
            enqueue({ type: "tool-input-delta", id, delta: input })
            enqueue({ type: "tool-input-end", id })
            enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: name,
              input,
              providerExecuted: true,
            })
            const call = { id, name, settled: false }
            tools.set(key, call)
            return call
          }
          const emitToolResult = (step: AgyStep) => {
            const info = step.tool_info
            const raw = info?.name || step.tool_name || "tool"
            if (HIDDEN_TOOLS.has(raw)) return
            const call = emitToolCall(step)
            if (!call || call.settled) return
            call.settled = true
            const error = info?.error
            const result = error
              ? { error: error.message ?? "Antigravity CLI tool failed.", type: error.type }
              : { output: info?.output ?? "" }
            enqueue({
              type: "tool-result",
              toolCallId: call.id,
              toolName: call.name,
              result,
              isError: error !== undefined,
            })
          }
          const emitSubagent = (step: AgyStep) => {
            const key = stepKey(step, fallbackStep)
            const existing = tools.get(key)
            if (existing) return
            const id = `agy-subagent-${turn}-${key}`
            closeText()
            const input = stringifyInput(step.subagent_info)
            enqueue({ type: "tool-input-start", id, toolName: "agy_subagent", providerExecuted: true })
            enqueue({ type: "tool-input-delta", id, delta: input })
            enqueue({ type: "tool-input-end", id })
            enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: "agy_subagent",
              input,
              providerExecuted: true,
            })
            enqueue({
              type: "tool-result",
              toolCallId: id,
              toolName: "agy_subagent",
              result: { output: "Subagent finished." },
              isError: false,
            })
            tools.set(key, { id, name: "agy_subagent", settled: true })
          }

          const onEvent = (event: AgyEvent) => {
            if (closed || cancelled) return
            if (event.event === "init") {
              enqueue({
                type: "response-metadata",
                id: event.conversation_id,
                modelId: model,
                timestamp: new Date(),
              })
              return
            }
            if (event.event === "raw") {
              if (process.env.AGY_AGENT_DEBUG) console.error("[agy-agent] raw:", event.line)
              return
            }
            if (event.event === "warning") {
              console.error("[agy-agent]", event.message)
              return
            }
            if (event.event !== "step_update") return
            const step = event.step_update
            if (step.step_type === "agent_response" || (!step.step_type && step.text_delta)) {
              if (typeof step.text_delta === "string") emitText(step.text_delta)
              return
            }
            if (step.step_type === "tool") {
              if (step.subagent_info && !step.tool_info) {
                emitSubagent(step)
              } else if (step.state === "DONE" || step.state === "ERROR") {
                emitToolResult(step)
              } else {
                emitToolCall(step)
              }
            }
          }

          enqueue({ type: "stream-start", warnings: [] })
          task = this.dependencies
            .run({
              sessionID,
              model,
              prompt: options.prompt,
              directory,
              host,
              agentID,
              kind,
              signal,
              onEvent,
            })
            .then(
              (output) => {
                if (closed || cancelled) return
                const result = output.result
                const finalText = result.response ?? ""
                if (finalText) {
                  if (!text) {
                    emitText(finalText)
                  } else if (finalText.startsWith(text)) {
                    emitText(finalText.slice(text.length))
                  } else if (finalText !== text) {
                    console.error("[agy-agent] agy's final response did not match the streamed text")
                  }
                }
                const status = result.status ?? "SUCCESS"
                if (status === "ERROR") {
                  closeText()
                  closed = true
                  controller.error(classifyAgyFailure(result.error || "Antigravity CLI reported an error."))
                  return
                }
                if ((status === "CANCELED" || status === "INTERRUPTED") && signal.aborted) {
                  closeText()
                  closed = true
                  const error = new Error("Antigravity CLI turn was cancelled.")
                  error.name = "AbortError"
                  controller.error(error)
                  return
                }
                closeText()
                enqueue({
                  type: "finish",
                  usage: usage(output.usage),
                  finishReason: {
                    unified: status === "SUCCESS" ? "stop" : "other",
                    raw: status,
                  },
                })
                closed = true
                controller.close()
              },
              (error: unknown) => {
                if (closed || cancelled) return
                closeText()
                closed = true
                if (isAbortError(error)) {
                  const abortError = error instanceof Error ? error : new Error("Aborted")
                  if (abortError.name === "Error") abortError.name = "AbortError"
                  controller.error(abortError)
                  return
                }
                controller.error(error)
              },
            )
        },
        cancel: () => {
          cancelled = true
          abort.abort()
          return task
        },
      })
      resolve({ stream })
    })
  }
}
