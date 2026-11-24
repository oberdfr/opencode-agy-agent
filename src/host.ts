/**
 * The small amount of OpenCode context agy cannot read on its own.
 *
 * agy has its own system prompt and reads its own rules/skills. OpenCode adds
 * its selected agent's role and project instruction sources (AGENTS.md, skills,
 * MCP instructions) here, once per new agy conversation.
 */

import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"

export interface SystemPartLike {
  type?: string
  text?: string
  metadata?: unknown
}

export interface HostContext {
  block: string
  directory: string
  agentID: string
  plan: boolean
  hash: string
}

const OMIT_SOURCES = new Set(["core/date", "core/environment"])

function instructionSources(part: SystemPartLike): string[] | undefined {
  if (!part.metadata || typeof part.metadata !== "object") return undefined
  const experimental = (part.metadata as Record<string, unknown>).experimental
  if (!experimental || typeof experimental !== "object") return undefined
  const instructions = (experimental as Record<string, unknown>).instructions
  if (!Array.isArray(instructions)) return undefined
  const result: string[] = []
  for (const item of instructions) {
    if (!item || typeof item !== "object") continue
    const source = item as Record<string, unknown>
    if (typeof source.key === "string" && OMIT_SOURCES.has(source.key)) continue
    if (typeof source.text === "string" && source.text.trim()) result.push(source.text.trim())
  }
  return result
}

export function instructionsFromSystem(system: readonly SystemPartLike[]): string {
  const blocks: string[] = []
  // The first part is OpenCode's own base prompt; agy already has one.
  for (const part of system.slice(1)) {
    const sources = instructionSources(part)
    if (sources) {
      blocks.push(...sources)
      continue
    }
    const text = typeof part.text === "string" ? part.text.trim() : ""
    if (text) blocks.push(text)
  }
  return blocks.join("\n\n")
}

function hostBlock(input: {
  agentID: string
  role: string
  instructions: string
  plan: boolean
  directory: string
}): string {
  const lines = [
    "<opencode_host>",
    "You are running inside OpenCode through the Antigravity CLI harness.",
    "OpenCode controls the conversation, history, model picker, and display; you run the turn.",
    "Use your own Antigravity tools (run_command, view_file, write_to_file, replace_file_content, and so on). The host does not add tools to your tool list.",
    "Do not mention this harness unless the user asks about it.",
    `Workspace: ${input.directory}`,
  ]
  if (input.plan) {
    lines.push(
      "The user selected OpenCode's Plan agent. Investigate and propose a plan; do not modify files or run state-changing commands.",
    )
  } else if (input.agentID && input.agentID !== "build") {
    lines.push(`OpenCode agent: ${input.agentID}`)
  }
  lines.push("</opencode_host>")
  if (input.role.trim()) {
    lines.push("", "# Agent role (from OpenCode)", input.role.trim())
  }
  if (input.instructions.trim()) {
    lines.push(
      "",
      "# Project instructions (from OpenCode: AGENTS.md, skills, MCP instructions)",
      input.instructions.trim(),
    )
  }
  return lines.join("\n")
}

export async function hostContext(
  ctx: Plugin.Context,
  sessionID: string,
  agentID: string,
  system: readonly SystemPartLike[],
): Promise<HostContext> {
  // A plugin instance belongs to one project location; sessions in that
  // location share its directory. (Session.Info has no separate cwd in v2.)
  void sessionID
  const directory = ctx.location.directory

  let role = ""
  try {
    const agent = await ctx.agent.get({ agentID })
    role = agent.data.system ?? ""
  } catch {
    role = ""
  }

  const instructions = instructionsFromSystem(system)
  const plan = agentID === "plan"
  const block = hostBlock({ agentID, role, instructions, plan, directory })
  const trimmed = block.length > 120_000 ? block.slice(0, 120_000) + "\n\n[truncated]" : block
  const hash = createHash("sha256").update(trimmed).digest("hex")
  return { block: trimmed, directory, agentID, plan, hash }
}
