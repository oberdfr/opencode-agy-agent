/**
 * OpenCode context and per-session Antigravity custom-agent files.
 *
 * Claude Agent keeps Claude Code's native base prompt and appends OpenCode's
 * agent role, instructions, skills catalog, and tools. agy cannot accept a
 * system prompt per invocation, but a custom agent's Markdown body becomes its
 * system prompt. We therefore write one disposable agent per OpenCode session:
 *
 *   - `tools: []` removes Antigravity's built-in file/shell/edit tools, so the
 *     only tools left are `call_mcp_tool` and the host bridge.
 *   - the Markdown body carries OpenCode's role/instructions and the catalog
 *     of OpenCode tools exposed by the MCP gateway.
 *
 * The native Antigravity prompt is intentionally kept (no
 * `excludeDefaultComponents`), matching Claude Agent's use of Claude Code's
 * base prompt rather than OpenCode's.
 */

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

export interface SystemPartLike {
  type?: string
  text?: string
  metadata?: unknown
}

export interface HostContext {
  /** Old-style host block, used only when the MCP bridge is unavailable. */
  block: string
  directory: string
  agentID: string
  plan: boolean
  hash: string
  /** OpenCode's selected agent system prompt. */
  role: string
  /** AGENTS.md, skill catalog, and other instruction sources. */
  instructions: string
}

export const MCP_SERVER = "opencode-agy-tools"
export const AGENT_PREFIX = "opencode-agy-"
const AGENT_MARKER = "<!-- managed by opencode-agy-agent -->"
const OMIT_SOURCES = new Set(["core/date", "core/environment"])
const MAX_DESCRIPTION = 2_000
const MAX_SCHEMA = 8_000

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
  // The first part is OpenCode's own base prompt; Antigravity already has one.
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
  if (input.role.trim()) lines.push("", "# Agent role (from OpenCode)", input.role.trim())
  if (input.instructions.trim()) {
    lines.push(
      "",
      "# Project instructions (from OpenCode: AGENTS.md, skills, MCP instructions)",
      input.instructions.trim(),
    )
  }
  return lines.join("\n")
}

function compactJson(value: unknown, max: number): string {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = "{}"
  return text.length > max ? text.slice(0, max) + "..." : text
}

/** A compact but complete catalog of the OpenCode tools the model may call. */
export function toolCatalog(tools: readonly LanguageModelV3FunctionTool[]): string {
  if (tools.length === 0) return "No OpenCode tools are available for this turn."
  const rows: string[] = []
  for (const tool of tools) {
    const description = (tool.description ?? "").trim().replace(/\s+/g, " ")
    rows.push(
      [
        `### \`${tool.name}\``,
        description ? (description.length > MAX_DESCRIPTION ? description.slice(0, MAX_DESCRIPTION) + "..." : description) : "(no description)",
        `Input schema: \`${compactJson(tool.inputSchema, MAX_SCHEMA)}\``,
      ].join("\n"),
    )
  }
  return rows.join("\n\n")
}

function bridgeBlock(input: {
  agentID: string
  role: string
  instructions: string
  plan: boolean
  directory: string
  tools: readonly LanguageModelV3FunctionTool[]
  serverName: string
}): string {
  const lines = [
    "# OpenCode host",
    "You are running inside OpenCode through the Antigravity CLI harness.",
    "OpenCode controls the conversation, history, model picker, permissions, tools, and display; you run the turn.",
    "Antigravity's native file, shell, edit, browser, and subagent tools are disabled for this session. Do not attempt to use them.",
    `All file, shell, search, edit, task, skill, and web work must go through the OpenCode tools in the \`${input.serverName}\` MCP server.`,
    "Do not mention this harness unless the user asks about it.",
    `Workspace: ${input.directory}`,
  ]
  if (input.plan) {
    lines.push(
      "The user selected OpenCode's Plan agent. Investigate and propose a plan; do not modify files or run state-changing commands. OpenCode exposes only the tools allowed in Plan mode.",
    )
  } else if (input.agentID && input.agentID !== "build") {
    lines.push(`OpenCode agent: ${input.agentID}`)
  }
  lines.push(
    "",
    "## Calling OpenCode tools",
    `Use the \`call_mcp_tool\` tool with \`ServerName: "${input.serverName}"\`, \`ToolName\` set to one of the names below, and \`Arguments\` as a JSON object that matches the tool's input schema.`,
    'Example: `{"ServerName":"' +
      input.serverName +
      '","ToolName":"bash","Arguments":{"command":"ls","description":"List files"}}`',
    "Call tools directly; do not describe a tool call instead of making it.",
  )
  if (input.role.trim()) lines.push("", "# Agent role (from OpenCode)", input.role.trim())
  if (input.instructions.trim()) {
    lines.push(
      "",
      "# Project instructions (from OpenCode: AGENTS.md, skills, MCP instructions)",
      input.instructions.trim(),
    )
  }
  lines.push("", "# OpenCode tools", toolCatalog(input.tools))
  return joinBlocks(lines)
}

function joinBlocks(lines: string[]): string {
  return lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim()
}

export function agentBody(input: {
  agentID: string
  role: string
  instructions: string
  plan: boolean
  directory: string
  tools: readonly LanguageModelV3FunctionTool[]
  serverName: string
}): string {
  return bridgeBlock(input)
}

function hash(text: string, length = 16): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length)
}

export function agentName(sessionID: string, body: string): string {
  return `${AGENT_PREFIX}${hash(sessionID, 8)}-${hash(body, 8)}`
}

export function geminiDir(): string {
  const configured = process.env.ANTIGRAVITY_GEMINI_DIR || process.env.GEMINI_DIR
  return configured && configured.trim() ? configured : join(homedir(), ".gemini")
}

export function agentsDir(): string {
  return join(geminiDir(), "config", "agents")
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

/**
 * Write the disposable custom agent for a session. The agent name is derived
 * from the session and the complete body, so a prompt/tool change produces a
 * new name and forces a process restart.
 */
export async function ensureAgentFile(input: {
  sessionID: string
  body: string
}): Promise<{ name: string; path: string; body: string }> {
  const name = agentName(input.sessionID, input.body)
  const dir = agentsDir()
  const path = join(dir, `${name}.md`)
  const description = `OpenCode agy session ${name.slice(AGENT_PREFIX.length)}`
  const file = [
    "---",
    `name: ${yamlString(name)}`,
    `description: ${yamlString(description)}`,
    "tools: []",
    "mainAgent: true",
    "subagent: false",
    "---",
    AGENT_MARKER,
    "",
    input.body,
    "",
  ].join("\n")
  try {
    const existing = await readFile(path, "utf8")
    if (existing === file) return { name, path, body: input.body }
  } catch {
    // Missing or unreadable files are rewritten below.
  }
  await mkdir(dir, { recursive: true })
  await writeFile(path, file, { encoding: "utf8", mode: 0o600 })
  if (process.env.AGY_AGENT_DEBUG) console.error("[agy-agent] agent file", path)
  return { name, path, body: input.body }
}

export async function removeAgentFile(path: string | undefined): Promise<void> {
  if (!path) return
  await rm(path, { force: true }).catch(() => {})
}

/**
 * Remove agent files this plugin created that are no longer in use. The marker
 * keeps user-written agents safe even if they share the prefix.
 */
export async function cleanupAgentFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
  const dir = agentsDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  const cutoff = Date.now() - maxAgeMs
  for (const name of names) {
    if (!name.startsWith(AGENT_PREFIX) || !name.endsWith(".md")) continue
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (info.mtimeMs > cutoff) continue
      const text = await readFile(path, "utf8")
      if (!text.includes(AGENT_MARKER)) continue
      await rm(path, { force: true })
    } catch {
      // Best effort.
    }
  }
}

export async function hostContext(
  ctx: Plugin.Context,
  sessionID: string,
  agentID: string,
  system: readonly SystemPartLike[],
): Promise<HostContext> {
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
  const hashValue = createHash("sha256").update(trimmed).digest("hex")
  return { block: trimmed, directory, agentID, plan, hash: hashValue, role, instructions }
}
