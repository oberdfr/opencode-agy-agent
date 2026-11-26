/**
 * Model discovery for the models the user's Antigravity account can run.
 *
 * `agy models` prints `id<TAB>Display Name` rows. Effort tiers are separate
 * slugs (`…-low`, `…-high`), so they are collapsed into one OpenCode model with
 * variants, matching how Claude Agent exposes effort.
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export interface RawModel {
  id: string
  name: string
}

export interface AgyModel {
  id: string
  name: string
  /** Slug passed to `--model` when no variant is selected. */
  modelID: string
  variants: Array<{ id: string; modelID: string }>
  context: number
  output: number
}

/** Used until the first `agy models` answer; the Pro catalog of agy 1.5.13. */
export const FALLBACK_MODELS: RawModel[] = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
  { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
  { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" },
  { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
  { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
]

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
const EFFORT_LABEL: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}
const DEFAULT_EFFORT_ORDER = ["high", "medium", "low", "xhigh", "max"]

function parseEffort(id: string): { base: string; effort: string } | undefined {
  for (const effort of EFFORTS) {
    if (id.endsWith(`-${effort}`)) return { base: id.slice(0, -(effort.length + 1)), effort }
  }
  return undefined
}

function cleanName(name: string): string {
  return name.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, "").trim()
}

function limits(id: string): { context: number; output: number } {
  if (id.startsWith("gemini-")) return { context: 1_048_576, output: 65_536 }
  if (id.startsWith("claude-")) return { context: 200_000, output: 64_000 }
  if (id.startsWith("gpt-oss")) return { context: 131_072, output: 32_768 }
  return { context: 200_000, output: 32_768 }
}

/** Collapse effort-suffixed slugs into variants when a base has two or more tiers. */
export function groupModels(raw: readonly RawModel[]): AgyModel[] {
  const groups = new Map<string, Array<RawModel & { effort: string }>>()
  const singles: RawModel[] = []
  for (const model of raw) {
    const parsed = parseEffort(model.id)
    if (!parsed) {
      singles.push(model)
      continue
    }
    const list = groups.get(parsed.base) ?? []
    list.push({ ...model, effort: parsed.effort })
    groups.set(parsed.base, list)
  }

  const result: AgyModel[] = []
  for (const [base, list] of groups) {
    const byEffort = new Map(list.map((model) => [model.effort, model]))
    if (byEffort.size < 2) {
      for (const model of list) {
        const limit = limits(model.id)
        result.push({
          id: model.id,
          name: model.name,
          modelID: model.id,
          variants: [],
          ...limit,
        })
      }
      continue
    }
    const ordered = EFFORTS.filter((effort) => byEffort.has(effort)).map((effort) => byEffort.get(effort)!)
    const defaultEffort = DEFAULT_EFFORT_ORDER.find((effort) => byEffort.has(effort)) ?? ordered[0].effort
    const defaultSlug = byEffort.get(defaultEffort)!.id
    const limit = limits(base)
    result.push({
      id: base,
      name: cleanName(ordered[0].name) || base,
      modelID: defaultSlug,
      variants: ordered.map((model) => ({
        id: model.effort,
        modelID: model.id,
      })),
      ...limit,
    })
  }
  for (const model of singles) {
    const limit = limits(model.id)
    result.push({
      id: model.id,
      name: model.name,
      modelID: model.id,
      variants: [],
      ...limit,
    })
  }
  // Keep the source order for a stable picker: grouped models first in the order
  // their base appeared, then singles. The sort below only removes duplicates.
  return result
}

/**
 * The models `env`'s account can run (its tier decides: Pro accounts also list
 * Neon/Carbon/Argon and the newest Claude models).
 */
export async function discoverModels(
  binary = "agy",
  timeoutMs = 45_000,
  env?: Record<string, string>,
): Promise<RawModel[]> {
  const { stdout, stderr } = await run(binary, ["models"], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, ...env },
  })
  const text = `${stdout}\n${stderr}`
  const found: RawModel[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([^\s\t]+)\t(.+?)\s*$/.exec(line.trim())
    if (!match) continue
    const id = match[1]
    const name = match[2]
    if (id.startsWith("Fetching") || seen.has(id)) continue
    seen.add(id)
    found.push({ id, name })
  }
  return found
}

export function modelOptions(model: AgyModel): { context: number; output: number } {
  return { context: model.context, output: model.output }
}

export const EFFORT_ORDER = EFFORTS
export const EFFORT_NAMES = EFFORT_LABEL
