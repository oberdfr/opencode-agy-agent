export declare const SYSTEM_ACCOUNT: "system"

export interface Account {
  id: string
  system: boolean
  label: string
  email?: string
  addedAt?: number
  disabled?: boolean
}

export interface QuotaWindow {
  group: string
  label: string
  kind: string
  windowSeconds?: number
  remainingPercent: number
  resetAt?: number
}

export interface QuotaEntry {
  ok: boolean
  needsAuth?: boolean
  error?: string
  windows: QuotaWindow[]
  fetchedAt: number
  exhausted?: Record<string, number>
}

export interface QuotaCache {
  active: string
  selected?: string
  accounts: Record<string, QuotaEntry>
}

export interface Registry {
  version: 1
  useSystem: boolean
  accounts: Array<{ id: string; email?: string; label?: string; addedAt: number; disabled: boolean }>
}

export interface LoginSession {
  id: string
  url: string
  done: Promise<{ id: string; email?: string; tier?: string }>
  submit(redirect: string): Promise<void>
  cancel(): Promise<void>
}

export interface QuotaOptions {
  binary?: string
  timeoutMs?: number
  maxAgeMs?: number
  force?: boolean
}

export interface UsageWindow {
  usedPercent: number | null
  windowSeconds: number | null
  resetAt: number | null
  valueLabel: string
}

export declare function systemEmail(): Promise<string | undefined>
export declare function dataRoot(): string
export declare function managedConfigDir(): string
export declare function systemHome(): string
export declare function realGeminiDir(): string
export declare function accountHome(id: string): string
export declare function readRegistry(): Promise<Registry>
export declare function listAccounts(): Promise<Account[]>
export declare function accountEnv(id: string | undefined, options?: { isolatedConfig?: boolean }): Record<string, string>
export declare function prepareHome(id: string, options?: { shareRealConfig?: boolean }): Promise<string>
export declare function prepareSystemHome(): Promise<string>
export declare function parseQuota(text: string): QuotaWindow[]
export declare function groupShortName(group: string): string
export declare function groupMatchesModel(group: string, model: string): boolean
export declare function fetchQuota(id: string, options?: QuotaOptions): Promise<QuotaEntry>
export declare function readQuotaCache(): Promise<QuotaCache>
export declare function refreshQuotas(options?: QuotaOptions): Promise<{ accounts: Account[]; cache: QuotaCache }>
export declare function parseResetDelay(message: string | undefined, now?: number): number | undefined
export declare function markExhausted(id: string, model: string, message?: string): Promise<void>
export declare function markUnavailable(id: string, reason: string, message?: string): Promise<void>
export declare function accountAvailable(entry: QuotaEntry | undefined, model: string, now?: number): boolean
export declare function chooseAccount(
  model: string,
  options?: { current?: string; preferred?: string; exclude?: readonly string[]; force?: boolean },
): Promise<Account | undefined>
export declare function setActiveAccount(id: string): Promise<void>
export declare function setSelectedAccount(id: string): Promise<void>
export declare function startLogin(options?: { binary?: string; methodId?: string; timeoutMs?: number }): Promise<LoginSession>
export declare function removeAccount(id: string): Promise<void>
export declare function setAccountEnabled(id: string, enabled: boolean): Promise<void>
export declare function openChamberUsage(options?: QuotaOptions): Promise<{
  ok: boolean
  configured: boolean
  error?: string
  planLabel: string | null
  usage: {
    windows: Record<string, UsageWindow>
    models?: Record<string, { windows: Record<string, UsageWindow> }>
  } | null
}>
