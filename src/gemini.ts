/**
 * The one global Antigravity configuration this plugin touches: the `opencode`
 * MCP server entry pointing at the local OpenCode tool gateway client.
 *
 * Nothing else in ~/.gemini is modified. The entry carries no address or
 * credential; each agy process spawned by the plugin passes the gateway to the
 * client through its environment. In any other agy session the client reports
 * no tools.
 */

import { constants, existsSync, readFileSync } from "node:fs"
import { access, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import { CALL_TIMEOUT_SECONDS } from "./gateway.js"
import { geminiDir, LEGACY_MCP_SERVERS, MCP_SERVER } from "./host.js"

export interface McpServerEntry {
  command: string
  args: string[]
  disabled: boolean
  /** Register every tool as a native tool, like Claude's `anthropic/alwaysLoad`. */
  forceAllToolsEager: boolean
  /** agy's MCP call timeout; OpenCode tools include subagents and permission prompts. */
  timeoutSeconds: number
}

interface McpConfig {
  mcpServers?: Record<string, unknown>
  [key: string]: unknown
}

export function mcpConfigPath(configDir?: string): string {
  return join(configDir ?? join(geminiDir(), "config"), "mcp_config.json")
}

/** Absolute path of an executable on PATH, so the entry does not depend on agy's PATH. */
export async function resolveExecutable(command: string): Promise<string | undefined> {
  if (isAbsolute(command)) {
    try {
      await access(command, constants.X_OK)
      return command
    } catch {
      return undefined
    }
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, command)
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return undefined
}

async function read(path: string): Promise<McpConfig | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    return value as McpConfig
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
}

async function write(path: string, config: McpConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  // One backup of the user's original file; never overwritten later.
  await copyFile(path, `${path}.agy-agent-backup`, constants.COPYFILE_EXCL).catch(() => {})
  const temp = `${path}.agy-agent-${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  await rename(temp, path)
}

function isOurs(entry: unknown, clientPath: string): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const args = (entry as Record<string, unknown>).args
  // The current client, or one from another checkout of this plugin (a
  // worktree or clone under any directory name), or a stale entry whose
  // client file no longer exists. A test checkout that wrote its own path and
  // was then deleted must never lock the installed plugin out of its bridge.
  return Array.isArray(args) && args.some((arg) => typeof arg === "string" && isPluginClient(arg, clientPath))
}

function isPluginClient(arg: string, clientPath: string): boolean {
  if (arg === clientPath) return true
  if (!/[\\/]src[\\/]mcp-client\.mjs$/.test(arg)) return false
  if (/opencode-agy-agent[\\/]src[\\/]mcp-client\.mjs$/.test(arg)) return true
  if (!existsSync(arg)) return true
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(arg), "..", "package.json"), "utf8")) as { name?: unknown }
    return manifest.name === "opencode-agy-agent"
  } catch {
    return false
  }
}

function same(entry: unknown, desired: McpServerEntry): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const record = entry as Record<string, unknown>
  return (
    record.command === desired.command &&
    Array.isArray(record.args) &&
    record.args.length === desired.args.length &&
    record.args.every((value, index) => value === desired.args[index]) &&
    record.disabled === desired.disabled &&
    record.forceAllToolsEager === desired.forceAllToolsEager &&
    record.timeoutSeconds === desired.timeoutSeconds
  )
}

export function desiredEntry(clientPath: string, command: string): McpServerEntry {
  return {
    command,
    args: [clientPath],
    disabled: false,
    forceAllToolsEager: true,
    timeoutSeconds: CALL_TIMEOUT_SECONDS,
  }
}

/**
 * Add or update the gateway entry and drop entries from older versions. Returns
 * ok: false without writing when the file is not a JSON object or a server of
 * the same name belongs to someone else.
 */
export async function ensureMcpServer(input: {
  clientPath: string
  command: string
  configDir?: string
}): Promise<{ ok: boolean; error?: string; entry?: McpServerEntry }> {
  const path = mcpConfigPath(input.configDir)
  const command = await resolveExecutable(input.command)
  if (!command) return { ok: false, error: `${input.command} was not found on PATH. Install Node.js or set nodeBinary.` }
  const entry = desiredEntry(input.clientPath, command)
  let config: McpConfig | undefined
  try {
    config = await read(path)
  } catch (error) {
    return { ok: false, error: `Could not read ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!config) return { ok: false, error: `${path} is not a JSON object` }
  const servers =
    config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
      ? (config.mcpServers as Record<string, unknown>)
      : {}
  const existing = servers[MCP_SERVER]
  if (existing !== undefined && !isOurs(existing, input.clientPath)) {
    return {
      ok: false,
      error: `${path} already has an MCP server named "${MCP_SERVER}" that this plugin did not create`,
    }
  }
  let changed = false
  for (const legacy of LEGACY_MCP_SERVERS) {
    if (isOurs(servers[legacy], input.clientPath)) {
      delete servers[legacy]
      changed = true
    }
  }
  if (!same(existing, entry)) {
    servers[MCP_SERVER] = entry
    changed = true
  }
  if (!changed) return { ok: true, entry }
  config.mcpServers = servers
  try {
    await write(path, config)
    return { ok: true, entry }
  } catch (error) {
    return { ok: false, error: `Could not write ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
}
