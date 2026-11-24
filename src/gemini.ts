/**
 * The one global Antigravity configuration this plugin touches: an MCP server
 * entry pointing at the local OpenCode tool gateway client.
 *
 * Nothing else in ~/.gemini is modified. The entry is added when the plugin
 * starts and removed when it stops; other agy sessions simply see a server
 * whose client reports that it was not launched by OpenCode.
 */

import { constants } from "node:fs"
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { geminiDir, MCP_SERVER } from "./host.js"

export interface McpServerEntry {
  command: string
  args: string[]
  disabled: boolean
}

interface McpConfig {
  mcpServers?: Record<string, unknown>
  [key: string]: unknown
}

export function mcpConfigPath(): string {
  return join(geminiDir(), "config", "mcp_config.json")
}

async function read(): Promise<McpConfig | undefined> {
  try {
    const text = await readFile(mcpConfigPath(), "utf8")
    const value = JSON.parse(text) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    return value as McpConfig
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return {}
    throw error
  }
}

let backedUp = false

async function write(config: McpConfig): Promise<void> {
  const path = mcpConfigPath()
  await mkdir(dirname(path), { recursive: true })
  if (!backedUp) {
    backedUp = true
    await copyFile(path, `${path}.agy-agent-backup`, constants.COPYFILE_EXCL).catch(() => {})
  }
  const temp = `${path}.agy-agent-${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  await rename(temp, path)
}

function same(entry: unknown, desired: McpServerEntry): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const record = entry as Record<string, unknown>
  return (
    record.command === desired.command &&
    Array.isArray(record.args) &&
    record.args.length === desired.args.length &&
    record.args.every((value, index) => value === desired.args[index]) &&
    record.disabled === desired.disabled
  )
}

function isOurs(entry: unknown, clientPath: string): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const args = (entry as Record<string, unknown>).args
  return Array.isArray(args) && args.includes(clientPath)
}

/**
 * Add or update the gateway entry. Returns false when the existing file is not
 * valid JSON; in that case the plugin runs with native Antigravity tools rather
 * than overwriting a user's configuration.
 */
export async function ensureMcpServer(input: {
  clientPath: string
  command?: string
}): Promise<{ ok: boolean; error?: string; entry: McpServerEntry }> {
  const entry: McpServerEntry = {
    command: input.command || process.env.AGY_AGENT_NODE || "node",
    args: [input.clientPath],
    disabled: false,
  }
  let config: McpConfig | undefined
  try {
    config = await read()
  } catch (error) {
    return {
      ok: false,
      error: `Could not read ${mcpConfigPath()}: ${error instanceof Error ? error.message : String(error)}`,
      entry,
    }
  }
  if (!config) {
    return { ok: false, error: `${mcpConfigPath()} is not a JSON object`, entry }
  }
  const servers =
    config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
      ? (config.mcpServers as Record<string, unknown>)
      : {}
  if (same(servers[MCP_SERVER], entry)) return { ok: true, entry }
  servers[MCP_SERVER] = entry
  config.mcpServers = servers
  try {
    await write(config)
    return { ok: true, entry }
  } catch (error) {
    return {
      ok: false,
      error: `Could not write ${mcpConfigPath()}: ${error instanceof Error ? error.message : String(error)}`,
      entry,
    }
  }
}

/** Remove the gateway entry, but never remove a user's replacement. */
export async function removeMcpServer(clientPath: string): Promise<void> {
  let config: McpConfig | undefined
  try {
    config = await read()
  } catch {
    return
  }
  if (!config || !config.mcpServers || typeof config.mcpServers !== "object") return
  const servers = config.mcpServers as Record<string, unknown>
  if (!isOurs(servers[MCP_SERVER], clientPath)) return
  delete servers[MCP_SERVER]
  try {
    await write(config)
  } catch {
    // Best effort.
  }
}
