import type { Plugin } from "@opencode/plugin"

export const PROVIDER_ID = "agy-agent"
export const INTEGRATION_ID = "agy-agent"
export const PACKAGE = "opencode-agy-agent"

export type AgyMode = "plan" | "accept-edits" | "auto"

export interface AgySettings {
  binary: string
  mode?: AgyMode
  agent?: string
  permissions?: Record<string, unknown>
  /** Arbitrary agy settings.json keys passed with `--settings`. */
  agySettings?: Record<string, unknown>
  idleMinutes: number
  timeoutMinutes: number
  /** Seconds to wait for a newly spawned agy process to emit its first event. */
  startupTimeoutSeconds?: number
  includeHost: boolean
  /** Use the OpenCode MCP tool bridge and disposable custom agent files. */
  bridge: boolean
  /** Runtime used to launch the tiny MCP client (default: node). */
  nodeBinary: string
  /**
   * Keep Antigravity's own prompt. Default false: the session agent excludes
   * agy's default components and ambient skills/rules, as Claude Agent turns
   * off Claude Code's.
   */
  nativePrompt: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function positive(value: unknown, fallback: number, max: number): number {
  const number = typeof value === "string" ? Number(value) : value
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) return fallback
  return Math.min(number, max)
}

function mode(value: unknown): AgyMode | undefined {
  return value === "plan" || value === "accept-edits" || value === "auto" ? value : undefined
}

/**
 * Read plugin options first, then the provider's settings block. Both are
 * ordinary opencode.json configuration; no credentials are involved.
 */
export async function readSettings(ctx: Plugin.Context): Promise<AgySettings> {
  let providerSettings: Record<string, unknown> = {}
  try {
    const provider = await ctx.provider.get({ providerID: PROVIDER_ID })
    providerSettings = record(provider.data.settings) ?? {}
  } catch {
    // The provider may not have been registered yet during setup.
  }
  const options = record(ctx.options) ?? {}
  const merged = { ...providerSettings, ...options }

  const rawSettings = record(merged.settings) ?? {}
  const permissions = record(merged.permissions)
  const agySettings: Record<string, unknown> = { ...rawSettings }
  if (permissions) agySettings.permissions = permissions

  return {
    binary:
      typeof merged.binary === "string" && merged.binary.trim()
        ? merged.binary
        : process.env.AGY_BIN || "agy",
    mode: mode(merged.mode),
    agent: typeof merged.agent === "string" && merged.agent.trim() ? merged.agent : undefined,
    permissions,
    agySettings: Object.keys(agySettings).length > 0 ? agySettings : undefined,
    idleMinutes: positive(
      merged.idleMinutes ?? process.env.AGY_AGENT_IDLE_MINUTES,
      5,
      180,
    ),
    timeoutMinutes: positive(
      merged.timeoutMinutes ?? process.env.AGY_AGENT_TIMEOUT_MINUTES,
      30,
      240,
    ),
    startupTimeoutSeconds: positive(
      merged.startupTimeoutSeconds ?? process.env.AGY_AGENT_STARTUP_TIMEOUT_SECONDS,
      45,
      300,
    ),
    includeHost: merged.includeHost !== false,
    bridge: merged.bridge !== false,
    nativePrompt: merged.nativePrompt === true,
    nodeBinary:
      typeof merged.nodeBinary === "string" && merged.nodeBinary.trim()
        ? merged.nodeBinary
        : process.env.AGY_AGENT_NODE || "node",
  }
}
