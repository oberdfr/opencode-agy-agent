/**
 * OpenCode context and per-session Antigravity custom-agent files.
 *
 * Claude Agent runs Claude Code with its own settings, skills, MCP servers and
 * hooks turned off, exposes OpenCode's tools as native MCP tools, and builds
 * the system prompt from a harness note, OpenCode's agent role, and OpenCode's
 * instruction sources. agy cannot take a system prompt per invocation, but a
 * custom agent's Markdown body becomes its system prompt, so each OpenCode
 * session gets one disposable agent file:
 *
 *   - `excludeDefaultComponents: true` drops Antigravity's default prompt
 *     sections, built-in tools, and its ambient skills/rules/subagents. It is
 *     the agy equivalent of Claude's `settingSources: []`, `skills: []`,
 *     `tools: []`: without it, every installed Antigravity plugin skill and
 *     rule leaks into the session.
 *   - OpenCode's tools come from the `opencode` MCP server. For a custom agent
 *     agy exposes them only through `call_mcp_tool` and lists none of them,
 *     so the agent body carries the complete tool catalog (see toolAccess).
 *
 * `nativePrompt: true` keeps Antigravity's own prompt instead; the ambient
 * skills then return.
 */

import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash, randomBytes } from "node:crypto"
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
  /** Legacy host block, used only when the MCP bridge is unavailable. */
  block: string
  directory: string
  agentID: string
  plan: boolean
  hash: string
  /** OpenCode's own base prompt (the first system part). */
  base: string
  /** OpenCode's selected agent system prompt. */
  role: string
  /** AGENTS.md, skill catalog, MCP and other instruction sources (no date/environment). */
  instructions: string
  /** OpenCode's environment source. Antigravity does not supply one in isolated mode. */
  environment: string
}

export const MCP_SERVER = "opencode"
export const LEGACY_MCP_SERVERS = ["opencode-agy-tools"]
export const AGENT_PREFIX = "opencode-agy-"
const AGENT_MARKER = "<!-- managed by opencode-agy-agent -->"
const RUNTIME_INFO =
  "<runtime_info>You are running in OpenCode through the Antigravity CLI harness. Mention this only when asked.</runtime_info>"
const UTILITY_FALLBACK = "You are a text generation helper. Return only the requested output."
// The date changes daily; a changed agent body restarts the process, so it is
// left out as Claude Agent leaves it to Claude Code.
const OMIT_SOURCES = new Set(["core/date", "core/environment"])

function instructionSources(part: SystemPartLike): Array<{ key?: string; text: string }> | undefined {
  if (!part.metadata || typeof part.metadata !== "object") return undefined
  const experimental = (part.metadata as Record<string, unknown>).experimental
  if (!experimental || typeof experimental !== "object") return undefined
  const instructions = (experimental as Record<string, unknown>).instructions
  if (!Array.isArray(instructions)) return undefined
  const result: Array<{ key?: string; text: string }> = []
  for (const item of instructions) {
    if (!item || typeof item !== "object") continue
    const source = item as Record<string, unknown>
    if (typeof source.text !== "string" || !source.text.trim()) continue
    result.push({ key: typeof source.key === "string" ? source.key : undefined, text: source.text.trim() })
  }
  return result
}

/** Same selection as Claude Agent's `instructions()`: everything after the base prompt, minus date/environment. */
export function instructionsFromSystem(system: readonly SystemPartLike[]): string {
  const blocks: string[] = []
  for (const part of system.slice(1)) {
    const sources = instructionSources(part)
    if (sources) {
      for (const source of sources) if (!source.key || !OMIT_SOURCES.has(source.key)) blocks.push(source.text)
      continue
    }
    const text = typeof part.text === "string" ? part.text.trim() : ""
    if (text) blocks.push(text)
  }
  return blocks.join("\n\n")
}

export function environmentFromSystem(system: readonly SystemPartLike[]): string {
  for (const part of system) {
    for (const source of instructionSources(part) ?? []) {
      if (source.key === "core/environment") return source.text
    }
  }
  return ""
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
  if (input.instructions.trim()) lines.push("", input.instructions.trim())
  return lines.join("\n")
}

function compactJson(value: unknown): string {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text === undefined ? "{}" : text
}

/**
 * The OpenCode tools, complete. agy gives an isolated custom agent no list of
 * its MCP tools (only `call_mcp_tool`), so this catalog is the model's tool
 * definition: descriptions and input schemas are never shortened. The body
 * is content-addressed and stable between turns, so agy's prompt cache keeps
 * it.
 */
export function toolCatalog(tools: readonly LanguageModelV3FunctionTool[]): string {
  if (tools.length === 0) return "No OpenCode tools are available for this turn."
  return tools
    .map((tool) => {
      const description = (tool.description ?? "").trim()
      return [
        `<tool name="${tool.name}">`,
        description || "(no description)",
        `<input_schema>${compactJson(tool.inputSchema)}</input_schema>`,
        "</tool>",
      ].join("\n")
    })
    .join("\n\n")
}

export interface AgentBodyInput {
  /** true: keep Antigravity's prompt (lazy MCP, ambient skills). false: isolated, like Claude Agent. */
  nativePrompt: boolean
  base: string
  role: string
  instructions: string
  environment: string
  tools: readonly LanguageModelV3FunctionTool[]
  serverName: string
  /** Directory where attached images/media are staged for agy's scoped `read_file`. */
  mediaDir?: string
}

/**
 * How to reach the OpenCode tools. agy (1.5.x) registers MCP tools as native
 * `mcp_<server>_<tool>` declarations only for its default agent; a custom
 * agent, which is the only way to drop Antigravity's own tools and skills,
 * always gets them through `call_mcp_tool`. Both routes reach the same
 * gateway, so a direct declaration is used when a future agy offers one.
 */
function toolAccess(
  serverName: string,
  tools: readonly LanguageModelV3FunctionTool[],
  mediaDir?: string,
): string {
  const mediaNote = mediaDir
    ? [
        `For attached images or media staged under \`${mediaDir}\` (shown as \`[Attached image: ...]\` or \`[Attached file: ...]\`), call \`read_file\` directly on that path to inspect the visual content. Long OpenCode tool results are saved there too (the result says so and gives the path): page through them with \`read_file\`. \`read_file\` is restricted to that directory and cannot read workspace or system files (always use OpenCode's \`read\` tool via \`call_mcp_tool\` for everything else).`,
      ]
    : []
  return [
    "# OpenCode tools",
    "Antigravity's own file, shell, edit, browser, and subagent tools are not available in this session. All work goes through the OpenCode tools below, which OpenCode runs with its own permissions.",
    ...mediaNote,
    `Call one with \`call_mcp_tool\`: \`ServerName: "${serverName}"\`, \`ToolName\` set to the tool's name, and \`Arguments\` a JSON object matching its input schema. If the tool is also offered directly as \`mcp_${serverName}_<name>\`, calling it that way is the same.`,
    `Example: \`{"ServerName":"${serverName}","ToolName":"shell","Arguments":{"command":"ls"}}\`. Make the call; do not describe it instead. Several independent calls can be made in parallel.`,
    "Each tool below is complete: its full description and its JSON input schema.",
    "",
    "<opencode_tools>",
    toolCatalog(tools),
    "</opencode_tools>",
  ].join("\n")
}

export function agentBody(input: AgentBodyInput): string {
  const blocks: string[] = [RUNTIME_INFO]
  // Isolated mode has no harness prompt, so OpenCode's own base prompt takes
  // its place, as it would for any other OpenCode provider.
  if (!input.nativePrompt && input.base.trim()) blocks.push(input.base.trim())
  if (input.role.trim()) blocks.push("# Agent role (from OpenCode)\n" + input.role.trim())
  if (input.instructions.trim()) blocks.push(input.instructions.trim())
  if (!input.nativePrompt && input.environment.trim()) blocks.push(input.environment.trim())
  blocks.push(toolAccess(input.serverName, input.tools, input.mediaDir))
  return blocks.join("\n\n").replace(/\n{4,}/g, "\n\n\n").trim()
}

/** System prompt for title, compaction and generate requests, as Claude Agent's `utility()`. */
export function utilityBody(prompt: LanguageModelV3Prompt): string {
  const blocks: string[] = []
  for (const message of prompt) {
    if (message.role === "system" && typeof message.content === "string" && message.content.trim()) {
      blocks.push(message.content.trim())
    }
  }
  return blocks.join("\n\n") || UTILITY_FALLBACK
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

export function agentsDir(configDir?: string): string {
  return join(configDir ?? join(geminiDir(), "config"), "agents")
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

export interface AgentFile {
  name: string
  path: string
  body: string
  isolated: boolean
  tools: readonly string[]
  /** Config directory the file lives in (undefined = the user's real config). */
  configDir?: string
}

/**
 * Write a custom agent. Session agents are content-addressed (a prompt change
 * produces a new name and a process restart); utility agents get a unique
 * name so parallel one-shots never remove each other's file.
 */
export async function ensureAgentFile(input: {
  sessionID: string
  body: string
  isolated: boolean
  unique?: boolean
  tools?: readonly string[]
  configDir?: string
}): Promise<AgentFile> {
  const allowedTools = input.tools ? [...input.tools] : []
  const toolLine = `tools: [${allowedTools.map(yamlString).join(", ")}]`
  const hashInput =
    (input.isolated ? "isolated\n" : "native\n") +
    (allowedTools.length > 0 ? `${toolLine}\n` : "") +
    input.body
  const name = input.unique
    ? `${AGENT_PREFIX}util-${randomBytes(6).toString("hex")}`
    : agentName(input.sessionID, hashInput)
  const dir = agentsDir(input.configDir)
  const path = join(dir, `${name}.md`)
  const description = `OpenCode agy session ${name.slice(AGENT_PREFIX.length)}`
  const front = [
    "---",
    `name: ${yamlString(name)}`,
    `description: ${yamlString(description)}`,
    toolLine,
    "mainAgent: true",
    "subagent: false",
  ]
  if (input.isolated) front.push("excludeDefaultComponents: true")
  const file = [...front, "---", AGENT_MARKER, "", input.body, ""].join("\n")
  const result = { name, path, body: input.body, isolated: input.isolated, tools: allowedTools, configDir: input.configDir }
  try {
    if ((await readFile(path, "utf8")) === file) return result
  } catch {
    // Missing or unreadable files are rewritten below.
  }
  await mkdir(dir, { recursive: true })
  await writeFile(path, file, { encoding: "utf8", mode: 0o600 })
  if (process.env.AGY_AGENT_DEBUG) console.error("[agy-agent] agent file", path)
  return result
}

export async function removeAgentFile(path: string | undefined): Promise<void> {
  if (!path) return
  await rm(path, { force: true }).catch(() => {})
}

/**
 * Remove marked agent files that are no longer in use. Files of live processes
 * in any plugin instance are skipped through `inUse`.
 */
export async function cleanupAgentFiles(
  maxAgeMs = 24 * 60 * 60 * 1000,
  inUse: (path: string) => boolean = () => false,
  configDir?: string,
): Promise<void> {
  const dir = agentsDir(configDir)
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
    if (inUse(path)) continue
    try {
      const info = await stat(path)
      // Filesystem mtimes can be slightly ahead of Date.now(); age 0 means any age.
      if (maxAgeMs > 0 && info.mtimeMs > cutoff) continue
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

  const base = typeof system[0]?.text === "string" ? system[0].text : ""
  const instructions = instructionsFromSystem(system)
  const environment = environmentFromSystem(system)
  const plan = agentID === "plan"
  const block = hostBlock({ agentID, role, instructions, plan, directory })
  const trimmed = block.length > 120_000 ? block.slice(0, 120_000) + "\n\n[truncated]" : block
  const hashValue = createHash("sha256").update(trimmed).digest("hex")
  return { block: trimmed, directory, agentID, plan, hash: hashValue, base, role, instructions, environment }
}
