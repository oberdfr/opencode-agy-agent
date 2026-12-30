/**
 * Antigravity accounts and quota, shared by the OpenCode plugin, the
 * OpenChamber usage extension and the `agy-accounts` CLI. Plain Node ESM so
 * every one of them can load it without a build step.
 *
 * How accounts stay separate without touching credentials:
 *
 *   - The "system" account is whatever `agy` is signed in to for this user
 *     (the system keyring). It runs with the normal environment.
 *   - Every added account runs agy with its own HOME and with the D-Bus
 *     session bus disabled. agy then cannot reach the shared keyring and
 *     keeps that account's sign-in in its own file storage under that HOME.
 *     agy performs the sign-in itself (`agy acp` → `authenticate`, Google's
 *     loopback redirect); this module only shows the sign-in URL to the user.
 *     It never reads, copies, writes or refreshes a token.
 *   - The added HOME links back to the user's real Antigravity data that must
 *     be shared (`~/.gemini/config`, conversations, brain, settings), so a
 *     conversation started with one account can continue with another.
 *
 * Quota comes from agy's own read-only `/quota` slash command in print mode
 * (one tab-separated record per line), run once per account.
 */

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

export const SYSTEM_ACCOUNT = "system"
const QUOTA_TTL_MS = 2 * 60 * 1000
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/** Directory for the plugin's own account data. Never inside ~/.gemini. */
export function dataRoot() {
  const configured = process.env.AGY_AGENT_DATA_DIR
  if (configured && configured.trim()) return resolve(configured)
  const base = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim()
    ? process.env.XDG_DATA_HOME
    : join(homedir(), ".local", "share")
  return join(base, "opencode-agy-agent")
}

/**
 * Isolated Antigravity config directory (`mcp_config.json` + `agents/` only).
 * Keeps spawned `agy` processes from loading the user's personal Antigravity
 * plugins and external MCP servers on every cold start (which otherwise adds
 * 20+ seconds or hangs when an external MCP server is unreachable).
 */
export function managedConfigDir() {
  return join(dataRoot(), "config")
}

/** Lightweight HOME wrapper for the system sign-in when isolated config is used. */
export function systemHome() {
  return join(dataRoot(), "system-home")
}

/** The user's real Antigravity directory (shared by every account). */
export function realGeminiDir() {
  const configured = process.env.ANTIGRAVITY_GEMINI_DIR || process.env.GEMINI_DIR
  return configured && configured.trim() ? configured : join(homedir(), ".gemini")
}

const registryPath = () => join(dataRoot(), "accounts.json")
const quotaPath = () => join(dataRoot(), "quota.json")
const accountsDir = () => join(dataRoot(), "accounts")

function validId(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
}

export function accountHome(id) {
  if (!validId(id) || id === SYSTEM_ACCOUNT) throw new Error(`Invalid Antigravity account id: ${id}`)
  return join(accountsDir(), id, "home")
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch {
    return fallback
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
  await rename(temp, path)
}

function normalizeRegistry(value) {
  const accounts = Array.isArray(value?.accounts)
    ? value.accounts.filter((account) => validId(account?.id) && account.id !== SYSTEM_ACCOUNT)
    : []
  return {
    version: 1,
    /** false: the system sign-in is not offered for auto-switching. */
    useSystem: value?.useSystem !== false,
    accounts: accounts.map((account) => ({
      id: account.id,
      email: typeof account.email === "string" ? account.email : undefined,
      label: typeof account.label === "string" ? account.label : undefined,
      addedAt: typeof account.addedAt === "number" ? account.addedAt : Date.now(),
      disabled: account.disabled === true,
    })),
  }
}

export async function readRegistry() {
  return normalizeRegistry(await readJson(registryPath(), {}))
}

function updateRegistry(update) {
  return serialized(async () => {
    const next = normalizeRegistry(update(await readRegistry()))
    await writeJson(registryPath(), next)
    return next
  })
}

let systemEmailCache = { at: 0, email: undefined }

/** The Google account the user's own `agy` is signed in to, from agy's logs. */
export async function systemEmail() {
  if (Date.now() - systemEmailCache.at < 10 * 60 * 1000) return systemEmailCache.email
  const email = await emailFromLogs(join(realGeminiDir(), ".."), join(realGeminiDir(), "antigravity-cli", "log"))
  systemEmailCache = { at: Date.now(), email: email ?? systemEmailCache.email }
  return systemEmailCache.email
}

/**
 * Every account OpenCode may run agy as, in switching order.
 *
 * The system sign-in is whatever account the user's own `agy` (or the
 * Antigravity app) is signed in to right now, and it changes whenever the user
 * switches account there. So once accounts were added in OpenCode/OpenChamber,
 * only those are used: each keeps its own sign-in in its own HOME, which no
 * outside account change touches. The system sign-in is used only when no
 * account was added, or when it is the selected connection.
 */
export async function listAccounts() {
  const registry = await readRegistry()
  const cache = await readQuotaCache()
  const email = await systemEmail().catch(() => undefined)
  const added = registry.accounts.map((account) => ({
    ...account,
    system: false,
    label: account.label || account.email || account.id,
  }))
  const useSystem = added.length === 0 || cache.selected === SYSTEM_ACCOUNT
  if (!useSystem) return added
  const system = {
    id: SYSTEM_ACCOUNT,
    system: true,
    email,
    label: email ? `${email} (agy sign-in)` : "agy sign-in",
    disabled: !registry.useSystem,
  }
  // The same Google account added again shares the system sign-in's quota.
  return [system, ...added.filter((account) => !email || account.email !== email)]
}

/**
 * Environment for an agy process that must run as `id`. The system account
 * runs with the caller's environment unchanged unless `isolatedConfig` is set
 * (which points HOME at `systemHome()` so agy skips personal plugins/MCPs
 * while still keeping the real D-Bus keyring and `antigravity-cli` data).
 */
export function accountEnv(id, options = {}) {
  if (!id || id === SYSTEM_ACCOUNT) {
    return options?.isolatedConfig ? { HOME: systemHome() } : {}
  }
  const home = accountHome(id)
  return {
    HOME: home,
    // No session bus: agy cannot use the shared Linux keyring and keeps this
    // account's sign-in in its own file storage under HOME.
    DBUS_SESSION_BUS_ADDRESS: "disabled:",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    // On macOS/Windows (no D-Bus), agy 1.5 uses per-profile file storage when
    // SSH_CONNECTION is present instead of the shared OS keychain/credential store.
    ...(process.platform !== "linux"
      ? { SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
  }
}

async function ensureLink(link, target, kind) {
  try {
    const info = await lstat(link)
    if (!info.isSymbolicLink()) return
    const current = await readlink(link).catch(() => undefined)
    if (current === target) return
    await unlink(link).catch(() => {})
  } catch {
    // missing: create below
  }
  if (!existsSync(target)) {
    if (kind === "dir") await mkdir(target, { recursive: true })
    else return
  }
  await mkdir(dirname(link), { recursive: true })
  await symlink(target, link, kind === "dir" ? "dir" : "file").catch(() => {})
}

/**
 * Create (or repair) an account HOME. Conversations/brain/knowledge/settings
 * are linked to the real Antigravity directory so conversations survive an
 * account switch, while `.gemini/config` defaults to `managedConfigDir()` so
 * spawned agy processes never load slow/hanging personal plugins or external
 * MCP servers. Pass `{ shareRealConfig: true }` only when nativePrompt mode
 * explicitly wants the user's personal `~/.gemini/config`.
 */
export async function prepareHome(id, options = {}) {
  const home = accountHome(id)
  const real = realGeminiDir()
  const configTarget = options?.shareRealConfig ? join(real, "config") : managedConfigDir()
  await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 })
  await chmod(join(accountsDir(), id), 0o700).catch(() => {})
  await mkdir(configTarget, { recursive: true })
  await ensureLink(join(home, ".gemini", "config"), configTarget, "dir")
  for (const name of ["conversations", "brain", "knowledge"]) {
    await ensureLink(join(home, ".gemini", "antigravity-cli", name), join(real, "antigravity-cli", name), "dir")
  }
  await ensureLink(
    join(home, ".gemini", "antigravity-cli", "settings.json"),
    join(real, "antigravity-cli", "settings.json"),
    "file",
  )
  return home
}

/**
 * Create (or repair) the lightweight HOME wrapper used for the system account
 * in isolated-config mode (and for `/quota` / `models`). Links `antigravity-cli`
 * directly to the user's real directory, `config` to `managedConfigDir()`, and
 * `antigravity-unified-session` when present so `agy` 1.6+ keeps using the
 * unified keyring login instead of failing silent auth.
 */
export async function prepareSystemHome() {
  const home = systemHome()
  const real = realGeminiDir()
  const configTarget = managedConfigDir()
  await mkdir(join(home, ".gemini"), { recursive: true, mode: 0o700 })
  await mkdir(configTarget, { recursive: true })
  await ensureLink(join(home, ".gemini", "config"), configTarget, "dir")
  await ensureLink(join(home, ".gemini", "antigravity-cli"), join(real, "antigravity-cli"), "dir")
  const unifiedLink = join(home, ".gemini", "antigravity-unified-session")
  const unifiedTarget = join(real, "antigravity-unified-session")
  if (existsSync(unifiedTarget)) {
    await ensureLink(unifiedLink, unifiedTarget, "file")
  } else {
    const info = await lstat(unifiedLink).catch(() => undefined)
    if (info?.isSymbolicLink() && (await readlink(unifiedLink).catch(() => undefined)) === unifiedTarget) {
      await unlink(unifiedLink).catch(() => {})
    }
  }
  return home
}

// ---------------------------------------------------------------- quota

/**
 * Parse agy's `/quota` print-mode output:
 * `<group>\t<window label>\t<NN%>\t<reset ISO time>` per line.
 */
export function parseQuota(text) {
  const windows = []
  for (const line of String(text).split(/\r?\n/)) {
    const cells = line.split("\t").map((cell) => cell.trim())
    if (cells.length < 3) continue
    const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(cells[2])
    if (!match) continue
    const label = cells[1]
    const resetAt = cells[3] ? Date.parse(cells[3]) : NaN
    windows.push({
      group: cells[0],
      label,
      kind: windowKind(label),
      windowSeconds: windowSeconds(label),
      remainingPercent: Math.max(0, Math.min(100, Number(match[1]))),
      resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : undefined,
    })
  }
  return windows
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ten: 10, twelve: 12, twenty: 20 }

function windowKind(label) {
  if (/week/i.test(label)) return "weekly"
  if (/day|daily/i.test(label)) return "daily"
  const hours = /(\d+|[a-z]+)[\s-]*hour/i.exec(label)
  if (hours) {
    const value = Number(hours[1]) || NUMBER_WORDS[hours[1].toLowerCase()]
    if (value) return `${value}h`
  }
  return label.replace(/\s*(limit|remaining)\s*/gi, " ").trim().toLowerCase() || "window"
}

function windowSeconds(label) {
  const kind = windowKind(label)
  if (kind === "weekly") return 7 * 24 * 3600
  if (kind === "daily") return 24 * 3600
  const hours = /^(\d+)h$/.exec(kind)
  return hours ? Number(hours[1]) * 3600 : undefined
}

/** Short group name for display: "Gemini", "Claude/GPT". */
export function groupShortName(group) {
  if (/claude|gpt/i.test(group)) return "Claude/GPT"
  if (/gemini/i.test(group)) return "Gemini"
  return group.replace(/\s*models?\s*$/i, "").trim() || group
}

/** Which quota group a model slug draws from, by name only. */
export function groupMatchesModel(group, model) {
  const slug = String(model || "").toLowerCase()
  const name = String(group || "").toLowerCase()
  const thirdParty = /^(claude|gpt|o\d)/.test(slug)
  if (thirdParty) return /claude|gpt|openai|anthropic/.test(name)
  if (/gemini|orchestrator/.test(slug)) return /gemini/.test(name)
  return false
}

const STRIPPED_ISOLATED_ENV = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "GEMINI_HOME",
])

function cleanSpawnEnv(extra) {
  const isolated = Boolean(
    extra?.AGY_ACP_FORCE_FILE_STORAGE || extra?.DBUS_SESSION_BUS_ADDRESS === "disabled:",
  )
  const out = {}
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    if (upper === "CHROME_CRASHPAD_PIPE_NAME") continue
    if (isolated && STRIPPED_ISOLATED_ENV.has(upper)) continue
    out[key] = value
  }
  return { ...out, AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...extra }
}

function runAgy(binary, args, env, timeoutMs, stopWhen) {
  return new Promise((resolvePromise) => {
    let stdout = ""
    let stderr = ""
    let done = false
    let child
    try {
      child = spawn(binary, args, {
        cwd: tmpdir(),
        env: cleanSpawnEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout, stderr: String(error?.message ?? error) })
      return
    }
    const finish = (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish(-2)
    }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      if (stopWhen && stopWhen(stdout)) {
        try {
          child.kill("SIGKILL")
        } catch {}
        finish(-3)
      }
    })
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8000)
    })
    child.on("error", (error) => {
      stderr += String(error?.message ?? error)
      finish(-1)
    })
    child.on("close", (code) => finish(code ?? -1))
  })
}

const NEEDS_AUTH = /authentication required|not logged in|please visit the url to log in/i

/** Read one account's quota with agy's own `/quota` command. */
export async function fetchQuota(id, options = {}) {
  const binary = options.binary || process.env.AGY_BIN || "agy"
  if (id && id !== SYSTEM_ACCOUNT) await prepareHome(id)
  else await prepareSystemHome()
  const env = accountEnv(id, { isolatedConfig: true })
  const result = await runAgy(binary, ["-p", "/quota"], env, options.timeoutMs ?? 60_000, (out) => NEEDS_AUTH.test(out))
  const fetchedAt = Date.now()
  if (NEEDS_AUTH.test(result.stdout) || NEEDS_AUTH.test(result.stderr)) {
    return { ok: false, needsAuth: true, error: "This Antigravity account is signed out.", windows: [], fetchedAt }
  }
  const windows = parseQuota(result.stdout)
  if (windows.length === 0) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 500)
    return { ok: false, error: detail || `agy /quota returned nothing (exit ${result.code}).`, windows, fetchedAt }
  }
  return { ok: true, windows, fetchedAt }
}

export async function readQuotaCache() {
  const value = await readJson(quotaPath(), {})
  return {
    active: typeof value?.active === "string" ? value.active : SYSTEM_ACCOUNT,
    /** The account selected in OpenCode/OpenChamber (the active connection). */
    selected: typeof value?.selected === "string" ? value.selected : undefined,
    accounts: value?.accounts && typeof value.accounts === "object" ? value.accounts : {},
  }
}

// Read-modify-write of the shared JSON files, one at a time in this process,
// so a background quota refresh cannot undo an account switch.
let fileQueue = Promise.resolve()
function serialized(work) {
  const run = fileQueue.then(work, work)
  fileQueue = run.catch(() => {})
  return run
}

function updateQuotaCache(update) {
  return serialized(async () => {
    const next = update(await readQuotaCache())
    await writeJson(quotaPath(), next)
    return next
  })
}

/** Refresh quota for every enabled account whose cached value is stale. */
export async function refreshQuotas(options = {}) {
  const accounts = (await listAccounts()).filter((account) => !account.disabled)
  const cache = await readQuotaCache()
  const ttl = options.maxAgeMs ?? QUOTA_TTL_MS
  const stale = accounts.filter((account) => {
    const entry = cache.accounts[account.id]
    return options.force || !entry || Date.now() - (entry.fetchedAt ?? 0) > ttl
  })
  const results = await Promise.all(stale.map(async (account) => [account.id, await fetchQuota(account.id, options)]))
  if (results.length > 0) {
    await updateQuotaCache((current) => {
      for (const [id, quota] of results) {
        const previous = current.accounts[id] ?? {}
        // A fresh reading replaces a recorded exhaustion of a group that now
        // reports quota again.
        const exhausted = { ...(previous.exhausted ?? {}) }
        for (const window of quota.windows) {
          if (window.remainingPercent > 0 && exhausted[window.group]) {
            const stillZero = quota.windows.some((w) => w.group === window.group && w.remainingPercent <= 0)
            if (!stillZero) delete exhausted[window.group]
          }
        }
        current.accounts[id] = { ...quota, exhausted }
      }
      return current
    })
  }
  return { accounts, cache: await readQuotaCache() }
}

const DURATION_UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  "µs": 1e-3,
  "μs": 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

function parseDurationMs(text) {
  let ms = 0
  for (const [, value, unit] of String(text).matchAll(/(\d+(?:\.\d+)?)\s*(ns|us|µs|μs|ms|[dhms])/gi)) {
    const factor = DURATION_UNIT_MS[unit.toLowerCase()] ?? DURATION_UNIT_MS[unit] ?? 0
    ms += Number(value) * factor
  }
  return ms > 0 ? Math.round(ms) : undefined
}

/**
 * Parse reset timing from Antigravity / Google API quota errors:
 * - `quotaResetTimeStamp:<ISO>`
 * - `quotaResetDelay:<go-duration>` / `retryDelay:<go-duration>`
 * - `Resets in 2h26m1s` (including decimals and `ms`/`µs`)
 */
export function parseResetDelay(message, now = Date.now()) {
  const text = String(message || "")
  const ts = /\bquotaResetTimeStamp:([^\s\]"',]+)/.exec(text)?.[1]
  if (ts) {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed) && parsed > now) return parsed - now
  }
  const structured =
    /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|[dhms]))+)(?=[\s\]"',]|$)/i.exec(text)?.[1] ??
    /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|[dhms]))+)(?=[\s\]"',]|$)/i.exec(text)?.[1] ??
    /\bresets?\s+in\s+((?:\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|[dhms])\s*)+)/i.exec(text)?.[1]
  return structured ? parseDurationMs(structured) : undefined
}

/** Record that `id` cannot be used right now (needs sign-in, Google verification, or subscription). */
export async function markUnavailable(id, reason, message) {
  await updateQuotaCache((current) => {
    const entry = current.accounts[id] ?? { ok: false, windows: [], fetchedAt: 0 }
    current.accounts[id] = {
      ...entry,
      ok: false,
      needsAuth: true,
      error: message || reason,
      fetchedAt: Date.now(),
    }
    return current
  })
}

/** Record that `id` ran out of quota for `model`'s group. */
export async function markExhausted(id, model, message) {
  // Only an explicit reset time is trusted for a long cooldown. A generic 429
  // (or a rate limit on a different model) is retried after two minutes, so a
  // broad or wrong mark can never lock an account out for an hour.
  const delay = parseResetDelay(message) ?? 2 * 60 * 1000
  const until = Date.now() + delay
  await updateQuotaCache((current) => {
    const entry = current.accounts[id] ?? { ok: true, windows: [], fetchedAt: 0 }
    const groups = (entry.windows ?? []).map((window) => window.group).filter((group) => groupMatchesModel(group, model))
    const exhausted = { ...(entry.exhausted ?? {}) }
    const keys = groups.length > 0 ? [...new Set(groups)] : [`model:${groupKeyForModel(model)}`]
    for (const key of keys) exhausted[key] = until
    current.accounts[id] = { ...entry, exhausted }
    return current
  })
}

function groupKeyForModel(model) {
  return /^(claude|gpt|o\d)/i.test(String(model || "")) ? "claude-gpt" : "gemini"
}

/** Whether cached data says `id` can serve `model` now. Unknown counts as yes. */
export function accountAvailable(entry, model, now = Date.now()) {
  if (!entry) return true
  for (const [group, until] of Object.entries(entry.exhausted ?? {})) {
    if (typeof until !== "number" || until <= now) continue
    if (group === `model:${groupKeyForModel(model)}` || groupMatchesModel(group, model)) return false
  }
  if (entry.needsAuth) return false
  for (const window of entry.windows ?? []) {
    if (!groupMatchesModel(window.group, model)) continue
    if (window.remainingPercent <= 0 && (!window.resetAt || window.resetAt > now)) return false
  }
  return true
}

/**
 * Pick the account for a new agy turn. Keeps the current account while it has
 * quota for the model; otherwise the first other enabled account that has.
 * Returns undefined when no account is known to have quota.
 *
 * `force` is for retrying after an account actually failed: cached quota data
 * then only chooses the order. A cached "exhausted" can be stale or mean a
 * different model, and it must never stop the turn from trying an account that
 * might still serve it — otherwise one bad mark silently turns into a turn
 * failure even though another account is healthy.
 */
export async function chooseAccount(model, options = {}) {
  const accounts = (await listAccounts()).filter((account) => !account.disabled)
  const cache = await readQuotaCache()
  const exclude = new Set(options.exclude ?? [])
  // The selected account comes first whenever it has quota again; then the
  // one this session already runs on; then the rest in order.
  const preferred = [options.preferred ?? cache.selected, options.current ?? cache.active].filter(Boolean)
  const ordered = [
    ...preferred.flatMap((id) => accounts.filter((account) => account.id === id)),
    ...accounts.filter((account) => !preferred.includes(account.id)),
  ].filter((account, index, list) => !exclude.has(account.id) && list.indexOf(account) === index)
  const available = ordered.find((account) => accountAvailable(cache.accounts[account.id], model))
  if (available) return available
  return options.force ? ordered[0] : undefined
}

/**
 * Remember the account selected in OpenCode/OpenChamber. Selecting an account
 * also makes it the one in use, so the sidebar follows the selection at once.
 */
export async function setSelectedAccount(id) {
  const cache = await readQuotaCache()
  if (cache.selected === id && cache.active === id) return
  await updateQuotaCache((current) => ({ ...current, selected: id, active: id }))
}

export async function setActiveAccount(id) {
  const cache = await readQuotaCache()
  if (cache.active === id) return
  await updateQuotaCache((current) => ({ ...current, active: id }))
}

// ---------------------------------------------------------------- sign-in

const SHIM = `#!/bin/sh
# Installed by opencode-agy-agent: agy opens its sign-in page through this
# script; it only records the URL so OpenCode can show it to the user.
if [ -n "$AGY_AGENT_URL_FILE" ]; then printf '%s\\n' "$1" >> "$AGY_AGENT_URL_FILE"; fi
`

async function ensureShim() {
  const dir = join(dataRoot(), "shim")
  await mkdir(dir, { recursive: true })
  const opener = join(dir, "xdg-open")
  let current = ""
  try {
    current = await readFile(opener, "utf8")
  } catch {}
  if (current !== SHIM) await writeFile(opener, SHIM, { mode: 0o755 })
  for (const name of ["x-www-browser", "www-browser", "sensible-browser", "open"]) {
    await symlink("xdg-open", join(dir, name)).catch(() => {})
  }
  return dir
}

function newAccountId() {
  return `acct-${randomBytes(4).toString("hex")}`
}

async function emailFromLogs(home, logDir) {
  const dir = logDir ?? join(home, ".gemini", "antigravity-cli", "log")
  let names = []
  try {
    const logs = (await readdir(dir)).filter((name) => name.endsWith(".log"))
    const dated = await Promise.all(
      logs.map(async (name) => ({ name, at: (await stat(join(dir, name)).catch(() => undefined))?.mtimeMs ?? 0 })),
    )
    names = dated.sort((a, b) => b.at - a.at).slice(0, 20).map((entry) => entry.name)
  } catch {
    return undefined
  }
  for (const name of names) {
    let text = ""
    try {
      text = await readFile(join(dir, name), "utf8")
    } catch {
      continue
    }
    const matches = [...text.matchAll(/authenticated successfully as ([^\s,]+@[^\s,]+)/g)]
    if (matches.length > 0) return matches[matches.length - 1][1]
  }
  return undefined
}

/**
 * Start signing in a new account. agy runs the whole OAuth flow with its own
 * loopback redirect; this returns the URL to open and a promise for the new
 * account. `submit(redirectUrl)` forwards a pasted redirect URL to agy's own
 * loopback listener when the browser could not reach it.
 */
export async function startLogin(options = {}) {
  const binary = options.binary || process.env.AGY_BIN || "agy"
  const id = newAccountId()
  const home = await prepareHome(id)
  const shim = await ensureShim()
  const urlFile = join(dataRoot(), "accounts", id, "login-url.txt")
  await rm(urlFile, { force: true })
  const env = cleanSpawnEnv({
    ...accountEnv(id),
    PATH: `${shim}${process.env.PATH ? `:${process.env.PATH}` : ""}`,
    BROWSER: join(shim, "xdg-open"),
    AGY_AGENT_URL_FILE: urlFile,
  })
  const child = spawn(binary, ["acp", "--stdio"], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] })
  let buffer = ""
  const pending = new Map()
  let nextId = 0
  let exited = false
  const send = (method, params) =>
    new Promise((resolveCall, rejectCall) => {
      const rid = ++nextId
      pending.set(rid, { resolve: resolveCall, reject: rejectCall })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n")
    })
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && !message.method && pending.has(message.id)) {
        const call = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) call.reject(new Error(message.error.message || "agy sign-in failed"))
        else call.resolve(message.result)
      } else if (message.id !== undefined && message.method) {
        // No tools run during sign-in; refuse anything agy asks.
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } }) + "\n")
      }
    }
  })
  child.stderr.resume()
  const exit = new Promise((resolveExit) => {
    child.on("close", () => {
      exited = true
      for (const call of pending.values()) call.reject(new Error("agy stopped before the sign-in finished."))
      pending.clear()
      resolveExit()
    })
    child.on("error", (error) => {
      exited = true
      for (const call of pending.values()) call.reject(error)
      pending.clear()
      resolveExit()
    })
  })
  const stop = async () => {
    if (!exited) {
      try {
        child.stdin.end()
        child.kill("SIGTERM")
      } catch {}
    }
    await Promise.race([exit, new Promise((r) => setTimeout(r, 2000).unref?.())])
  }
  const abandon = async () => {
    await stop()
    await rm(join(accountsDir(), id), { recursive: true, force: true })
  }

  let authenticated
  try {
    await send("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "opencode-agy-agent", version: "0.2.0" },
    })
    authenticated = send("authenticate", { methodId: options.methodId || "oauth-personal" })
    authenticated.catch(() => {})
  } catch (error) {
    await abandon()
    throw error
  }

  // Wait for agy to open its sign-in page through the shim.
  let url
  const deadline = Date.now() + 30_000
  while (!url && Date.now() < deadline && !exited) {
    try {
      const text = await readFile(urlFile, "utf8")
      url = text.split("\n").map((line) => line.trim()).find((line) => /^https:\/\//.test(line))
    } catch {}
    if (!url) await new Promise((r) => setTimeout(r, 200))
  }
  if (!url) {
    await abandon()
    throw new Error("agy did not start a sign-in. Is `agy` installed and up to date?")
  }
  let redirect
  try {
    redirect = new URL(new URL(url).searchParams.get("redirect_uri") || "")
  } catch {}

  const timeout = new Promise((_, rejectTimeout) => {
    const timer = setTimeout(() => rejectTimeout(new Error("The Antigravity sign-in timed out.")), options.timeoutMs ?? LOGIN_TIMEOUT_MS)
    timer.unref?.()
  })
  const done = (async () => {
    try {
      const result = await Promise.race([authenticated, timeout])
      await stop()
      const email = await emailFromLogs(home)
      // Signing in the same Google account again replaces the older entry.
      const replaced = email ? (await readRegistry()).accounts.filter((account) => account.email === email) : []
      await updateRegistry((registry) => ({
        ...registry,
        accounts: [
          ...registry.accounts.filter((account) => account.id !== id && !replaced.some((old) => old.id === account.id)),
          { id, email, addedAt: Date.now() },
        ],
      }))
      for (const old of replaced) await rm(join(accountsDir(), old.id), { recursive: true, force: true })
      await rm(urlFile, { force: true })
      const tier = result?._meta?.antigravity?.tier?.name
      return { id, email, tier }
    } catch (error) {
      await abandon()
      throw error
    }
  })()

  const submit = async (pasted) => {
    let target
    try {
      target = new URL(String(pasted).trim())
    } catch {
      throw new Error("Paste the full address from the browser's address bar.")
    }
    if (!redirect || target.host !== redirect.host || target.pathname !== redirect.pathname) {
      throw new Error("That address is not this sign-in's callback.")
    }
    if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
      throw new Error("That address is not a local sign-in callback.")
    }
    const response = await fetch(target, { redirect: "manual" })
    if (response.status >= 400) throw new Error(`agy refused the sign-in callback (HTTP ${response.status}).`)
  }

  return { id, url, done, submit, cancel: abandon }
}

/** Forget an added account: removes its HOME, including agy's sign-in there. */
export async function removeAccount(id) {
  if (!validId(id) || id === SYSTEM_ACCOUNT) throw new Error("The system sign-in cannot be removed here; use `agy` itself.")
  const dir = join(accountsDir(), id)
  if (!resolve(dir).startsWith(resolve(accountsDir()) + sep)) throw new Error("Refusing to remove outside the account store.")
  await rm(dir, { recursive: true, force: true })
  await updateRegistry((registry) => ({ ...registry, accounts: registry.accounts.filter((account) => account.id !== id) }))
  await updateQuotaCache((current) => {
    delete current.accounts[id]
    if (current.active === id) current.active = SYSTEM_ACCOUNT
    return current
  })
}

export async function setAccountEnabled(id, enabled) {
  if (id === SYSTEM_ACCOUNT) {
    await updateRegistry((registry) => ({ ...registry, useSystem: enabled }))
    return
  }
  await updateRegistry((registry) => ({
    ...registry,
    accounts: registry.accounts.map((account) => (account.id === id ? { ...account, disabled: !enabled } : account)),
  }))
}

/** Usage windows in OpenChamber's quota wire shape (usage.read data). */
export async function openChamberUsage(options = {}) {
  const { accounts, cache } = await refreshQuotas(options)
  const active = accounts.find((account) => account.id === cache.active) ?? accounts[0]
  const others = accounts.filter((account) => account !== active)
  const toWire = (window) => ({
    usedPercent: Math.round((100 - window.remainingPercent) * 100) / 100,
    windowSeconds: window.windowSeconds ?? null,
    resetAt: typeof window.resetAt === "number" && window.resetAt > 0 ? window.resetAt : null,
    valueLabel: `${window.remainingPercent}% left`,
  })

  // OpenChamber's sidebar shows every window and only the models picked in
  // Settings → Usage; Settings shows both. So the current account is the
  // windows, and every other account is listed as "models", one per window
  // (OpenChamber shows a model's first window only).
  const windows = {}
  const entry = active ? cache.accounts[active.id] : undefined
  for (const window of entry?.ok ? entry.windows : []) {
    if (Object.keys(windows).length >= 32) break
    windows[`${groupShortName(window.group)} ${window.kind}`.slice(0, 128)] = toWire(window)
  }

  const models = {}
  const errors = []
  for (const account of others) {
    const other = cache.accounts[account.id]
    if (!other?.ok) {
      const error = other?.error ?? "no quota reading yet"
      errors.push(`${account.label}: ${error}`)
      const status = other?.needsAuth
        ? "Signed out"
        : /verify your account|eligib/i.test(error)
          ? "Needs Google verification"
          : "Unavailable"
      models[`${account.label} · ${status}`.slice(0, 128)] = {
        windows: { [status]: { usedPercent: null, windowSeconds: null, resetAt: null, valueLabel: status } },
      }
      continue
    }
    for (const window of other.windows) {
      if (Object.keys(models).length >= 64) break
      const name = `${account.label} · ${groupShortName(window.group)} ${window.kind}`.slice(0, 128)
      models[name] = { windows: { [`${groupShortName(window.group)} ${window.kind}`.slice(0, 128)]: toWire(window) } }
    }
  }

  if (Object.keys(windows).length === 0) {
    const reason = entry?.error ?? "no quota reading yet"
    return {
      ok: false,
      configured: true,
      error: `${active?.label ?? "Antigravity"}: ${reason}`.slice(0, 2000),
      planLabel: null,
      usage: null,
    }
  }
  const usable = accounts.filter((account) => cache.accounts[account.id]?.ok).length
  const usage = { windows }
  if (Object.keys(models).length > 0) usage.models = models
  return {
    ok: true,
    configured: true,
    planLabel: (accounts.length > 1
      ? `${active?.label ?? "agy"} · ${usable}/${accounts.length} accounts${errors.length ? ` · ${errors.length} unavailable` : ""}`
      : (active?.label ?? "agy")
    ).slice(0, 128),
    usage,
  }
}
