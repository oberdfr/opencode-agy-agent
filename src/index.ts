/**
 * opencode-agy-agent
 *
 * Registers the local Antigravity CLI as an OpenCode v2 model provider. The
 * CLI owns inference, authentication, tools, and permissions; this plugin only
 * spawns it, relays its stream, and keeps OpenCode's session/history mapping.
 */

import { AssistantMessage, ToolMessage, type ToolResultPart } from "@opencode/ai"
import { Integration, Model, Plugin, Provider } from "@opencode/plugin"
import { fileURLToPath } from "node:url"
import type { Credential } from "@opencode/schema/credential"
import { classifyAgyFailure } from "./agy.js"
import {
  SYSTEM_ACCOUNT,
  accountEnv,
  managedConfigDir,
  prepareHome,
  prepareSystemHome,
  readQuotaCache,
  readRegistry,
  refreshQuotas,
  removeAccount,
  setSelectedAccount,
  startLogin,
} from "./accounts-core.mjs"
import { cleanupAgentFiles, hostContext, type SystemPartLike } from "./host.js"
import { sharedGateway, type AgyToolGateway } from "./gateway.js"
import { ensureMcpServer } from "./gemini.js"
import { AgyLanguageModel, KIND_HEADER, SESSION_HEADER } from "./language-model.js"
import { discoverModels, FALLBACK_MODELS, groupModels, type AgyModel, type RawModel } from "./models.js"
import { AgyRunner } from "./session-manager.js"
import { readSettings, INTEGRATION_ID, PACKAGE, PROVIDER_ID } from "./settings.js"
import { SessionStore, type StorageLike } from "./state.js"

/** OpenCode records stopped tools (a plain permission rejection included) with this structured error. */
function isAborted(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const error = (value as { error?: unknown }).error
  return !!error && typeof error === "object" && (error as { type?: unknown }).type === "aborted"
}

function flagToolError(part: ToolResultPart): ToolResultPart {
  if (part.result.type !== "error") return part
  const flags = { ...part.providerMetadata?.[PROVIDER_ID], toolError: true, toolAborted: isAborted(part.result.value) }
  return { ...part, providerMetadata: { ...part.providerMetadata, [PROVIDER_ID]: flags } }
}

const CACHE_KEY = "catalog"
const CACHE_TTL = 24 * 60 * 60 * 1000
const REFRESH_CHECK = 6 * 60 * 60 * 1000
const SELECTION_CHECK = 30 * 1000
const LOGIN_URL = "https://antigravity.google/docs/cli/using"
const ACCOUNT_METHOD = "agy-account"
const ACCOUNT_REFERENCE_EXPIRES = 4_102_444_800_000

interface CatalogCache {
  at: number
  raw: RawModel[]
  /** Account whose `agy models` produced this list. */
  account?: string
}

function isCache(value: unknown): value is CatalogCache {
  if (value === null || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.at === "number" &&
    Array.isArray(record.raw) &&
    record.raw.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        typeof (item as RawModel).id === "string" &&
        typeof (item as RawModel).name === "string",
    )
  )
}

function toModelInfo(providerID: Provider.ID, model: AgyModel): Model.Info {
  const defaults = Model.Info.default(providerID, Model.ID.make(model.id))
  return {
    ...defaults,
    modelID: Model.ID.make(model.modelID),
    name: model.name,
    limit: { context: model.context, output: model.output },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: model.variants.map((variant) => ({
      id: Model.VariantID.make(variant.id),
      settings: { agyModel: variant.modelID },
    })),
    cost: [],
    status: "active",
    enabled: true,
  }
}

interface HostEvent {
  readonly sessionID: string
  readonly agent: string
  readonly system: ReadonlyArray<SystemPartLike>
  readonly options: Record<string, unknown>
}

export default Plugin.define({
  id: "opencode.agy-agent",
  async setup(ctx) {
    const providerID = Provider.ID.make(PROVIDER_ID)
    const integrationID = Integration.ID.make(INTEGRATION_ID)
    const store = new SessionStore(ctx.storage as unknown as StorageLike)

    // Prefer a cached catalog so the model picker is populated immediately;
    // refresh in the background when it is stale.
    let catalog: AgyModel[] = groupModels(FALLBACK_MODELS)
    let cachedAt = 0
    let catalogAccount: string | undefined
    try {
      const cached = await ctx.storage.get(CACHE_KEY)
      if (isCache(cached)) {
        catalog = groupModels(cached.raw)
        cachedAt = cached.at
        catalogAccount = cached.account
      }
    } catch {
      // fall through to the built-in fallback list
    }

    /**
     * The account selected in OpenCode/OpenChamber: the integration's active
     * connection. An "Add another account" connection stores only the plugin's
     * account id (never a token); the plain `agy` sign-in method means the
     * system sign-in. undefined when it cannot be read.
     */
    const selectedAccount = async (): Promise<string | undefined> => {
      try {
        const connection = await ctx.integration.connection.active(INTEGRATION_ID)
        if (!connection) return undefined
        const credential = await ctx.integration.connection.resolve(connection)
        const metadata =
          credential && typeof credential === "object" && "metadata" in credential
            ? (credential.metadata as Record<string, unknown> | undefined)
            : undefined
        const id = metadata?.accountID
        if (typeof id === "string") {
          const known = (await readRegistry()).accounts.some((account) => account.id === id)
          return known ? id : undefined
        }
        return SYSTEM_ACCOUNT
      } catch {
        return undefined
      }
    }

    /** Account the model list should come from: the selected one, else the one in use. */
    const catalogAccountNow = async (): Promise<string> =>
      (await selectedAccount()) ?? (await readQuotaCache().catch(() => undefined))?.active ?? SYSTEM_ACCOUNT

    await ctx.integration.transform((editor) => {
      editor.update(INTEGRATION_ID, (integration) => {
        integration.id = INTEGRATION_ID
        integration.name = "Antigravity (agy)"
      })
      editor.method.update({
        integrationID: INTEGRATION_ID,
        method: {
          id: "agy-login",
          type: "external",
          label: "Run `agy` in a terminal and sign in",
        },
      })
      // Extra accounts for automatic switching when one runs out of quota.
      // agy runs the whole Google sign-in itself, in that account's own
      // HOME; the credential OpenCode stores is only a reference to it.
      editor.method.update({
        integrationID: INTEGRATION_ID,
        method: {
          id: ACCOUNT_METHOD,
          type: "oauth",
          label: "Add another Antigravity account (auto-switch on quota)",
        },
        authorize: async () => {
          const settings = await readSettings(ctx)
          const login = await startLogin({ binary: settings.binary })
          const callback = login.done.then(
            (account): Credential.OAuth => ({
              type: "oauth",
              methodID: Integration.MethodID.make(ACCOUNT_METHOD),
              access: `agy-account:${account.id}`,
              refresh: account.id,
              // Not a token: agy refreshes its own sign-in. Never expires here.
              expires: ACCOUNT_REFERENCE_EXPIRES,
              metadata: { accountID: account.id, email: account.email, tier: account.tier },
            }),
          )
          callback.then(
            () => refreshQuotas({ binary: settings.binary, force: true }).catch(() => {}),
            () => {},
          )
          return {
            url: login.url,
            instructions:
              "Sign in with the Google account to add. Antigravity CLI completes the sign-in on this machine and keeps it in a separate profile.",
            expiresAt: Date.now() + 10 * 60 * 1000,
            mode: "auto",
            callback,
            submit: login.submit,
          }
        },
        refresh: async (credential) => credential,
        revoke: async (credential) => {
          const id = credential.metadata?.accountID
          if (typeof id === "string") await removeAccount(id)
        },
        label: (credential) => {
          const email = credential.metadata?.email
          return typeof email === "string" ? email : undefined
        },
      })
    })

    await ctx.provider.transform((editor) => {
      const existing = editor.get(providerID)
      const info: Provider.Info = {
        ...(existing?.provider ?? Provider.Info.empty(providerID)),
        id: providerID,
        name: "Antigravity (agy)",
        activation: existing?.provider.activation === "disabled" ? "disabled" : "enabled",
        package: `aisdk:${PACKAGE}`,
        integrationID,
      }
      const models = catalog.map((model) => toModelInfo(providerID, model))
      if (existing) {
        editor.models.set(providerID, models)
        editor.update(providerID, (draft) => {
          draft.id = providerID
          draft.name = "Antigravity (agy)"
          if (draft.activation !== "disabled") draft.activation = "enabled"
          draft.package = `aisdk:${PACKAGE}`
          draft.integrationID = integrationID
        })
      } else {
        editor.add({ info, models })
      }
    })

    const settings = await readSettings(ctx)
    const clientPath = fileURLToPath(new URL("./mcp-client.mjs", import.meta.url))
    const isolatedConfig = settings.bridge && !settings.nativePrompt
    const configDir = isolatedConfig ? managedConfigDir() : undefined
    // One gateway per server process, shared by every location's instance and
    // kept across reloads; see sharedGateway().
    let gateway: AgyToolGateway | undefined
    let bridge = false
    if (settings.bridge) {
      try {
        gateway = await sharedGateway()
        const mcp = await ensureMcpServer({ clientPath, command: settings.nodeBinary, configDir })
        bridge = gateway.available && mcp.ok
        if (!mcp.ok) console.error("[agy-agent] OpenCode tool bridge disabled:", mcp.error)
      } catch (error) {
        console.error("[agy-agent] OpenCode tool bridge disabled:", error instanceof Error ? error.message : error)
      }
    }
    if (!gateway) {
      // Never started: the runner only uses it in bridge mode.
      const { AgyToolGateway: Gateway } = await import("./gateway.js")
      gateway = new Gateway()
    }
    const runner = new AgyRunner(ctx, store, () => readSettings(ctx), gateway, bridge, selectedAccount)
    void cleanupAgentFiles(undefined, AgyRunner.agentPathInUse, managedConfigDir()).catch(() => {})
    void cleanupAgentFiles(undefined, AgyRunner.agentPathInUse).catch(() => {})

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PACKAGE) return
        // The language hook supplies the model; no SDK package is imported.
        event.sdk = {}
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.aisdk.hook(
      "language",
      (event) => {
        if (event.model.providerID !== PROVIDER_ID) return
        event.language = new AgyLanguageModel(event.model.modelID, {
          run: (request) => runner.run(request),
          bridge,
          defaultDirectory: ctx.location.directory,
        })
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers[KIND_HEADER] = event.kind
        event.headers[SESSION_HEADER] = event.sessionID
      },
      { providerID: PROVIDER_ID },
    )

    const applyHost = async (event: HostEvent) => {
      const host = await hostContext(ctx, event.sessionID, event.agent, event.system)
      event.options.agyHost = host.block
      event.options.agyBase = host.base
      event.options.agyEnvironment = host.environment
      event.options.agyRole = host.role
      event.options.agyInstructions = host.instructions
      event.options.agyPlan = host.plan
      event.options.agyDirectory = host.directory
      event.options.agyAgentID = event.agent
      event.options.agySessionID = event.sessionID
    }
    await ctx.session.hook(
      "context",
      async (event) => {
        await applyHost(event)
        // Keep a tool's error status, and whether OpenCode stopped it (a
        // permission rejection included), before the AI SDK bridge flattens
        // error results to text: the gateway answers agy's MCP call with it.
        // Claude Agent's session hook does the same.
        event.messages = event.messages.map((message) => {
          if (message.role === "tool") return new ToolMessage({ ...message, content: message.content.map(flagToolError) })
          if (message.role !== "assistant") return message
          const content = message.content.map((part) => (part.type === "tool-result" ? flagToolError(part) : part))
          return new AssistantMessage({ ...message, content })
        }) as typeof event.messages
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.session.hook("generate", applyHost, { providerID: PROVIDER_ID })
    await ctx.session.hook("compaction", applyHost, { providerID: PROVIDER_ID })

    // Titles are deliberately not intercepted: OpenCode's title agent uses the
    // normal model path, exactly as it does for Claude Agent. The title prompt
    // is handled by the one-shot branch in AgyRunner.runOnce.

    // agy retries API failures itself. Replaying the whole OpenCode turn would
    // send the same user message to agy twice.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    const cleanAccountEnv = async (account: string): Promise<{ env: Record<string, string>; strip: boolean }> => {
      const current = await readSettings(ctx)
      if (account === SYSTEM_ACCOUNT) {
        await prepareSystemHome().catch(() => {})
        return { env: accountEnv(SYSTEM_ACCOUNT, { isolatedConfig: true }), strip: false }
      }
      await prepareHome(account, { shareRealConfig: current.nativePrompt }).catch(() => {})
      return { env: accountEnv(account), strip: true }
    }

    let refreshing: Promise<void> | undefined
    const refresh = (): Promise<void> =>
      (refreshing ??= (async () => {
        const settings = await readSettings(ctx)
        const account = await catalogAccountNow()
        const { env, strip } = await cleanAccountEnv(account)
        const raw = await discoverModels(settings.binary, 45_000, env, strip)
        if (raw.length === 0) return
        catalog = groupModels(raw)
        catalogAccount = account
        cachedAt = Date.now()
        await ctx.storage.set(CACHE_KEY, { at: cachedAt, raw, account } as never)
        await ctx.provider.reload()
      })().finally(() => {
        refreshing = undefined
      }))

    const checkStatus = async (): Promise<void> => {
      let connection
      try {
        connection = await ctx.integration.connection.active(INTEGRATION_ID)
      } catch {
        return
      }
      if (!connection) return
      try {
        const settings = await readSettings(ctx)
        const account = await catalogAccountNow()
        const { env, strip } = await cleanAccountEnv(account)
        const raw = await discoverModels(settings.binary, 25_000, env, strip)
        if (raw.length === 0) throw new Error("`agy models` returned no models")
        await ctx.integration.connection.status({
          integrationID: INTEGRATION_ID,
          connection,
          status: undefined,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const failure = /not found|ENOENT|no such file/i.test(message)
          ? new Error("Antigravity CLI was not found. Install `agy` or set AGY_BIN to its path.")
          : classifyAgyFailure(message)
        await ctx.integration.connection.status({
          integrationID: INTEGRATION_ID,
          connection,
          status: {
            status: "needs_auth",
            message: failure.message,
            url: LOGIN_URL,
          },
        })
      }
    }

    // Keep startup cheap: cached/fallback models are already registered.
    void (async () => {
      if (Date.now() - cachedAt > CACHE_TTL || catalogAccount !== (await catalogAccountNow())) await refresh()
    })().catch((error) => {
      console.error("[agy-agent] model refresh failed:", error instanceof Error ? error.message : error)
    })
    void checkStatus().catch(() => {})

    const refreshTimer = setInterval(() => {
      void refresh().catch(() => {})
    }, REFRESH_CHECK)
    refreshTimer.unref?.()

    // Follow the selection made in OpenChamber (Settings → Providers →
    // Antigravity accounts): record it for the quota display and load that
    // account's model list. Turns read the selection themselves.
    let lastSelected: string | undefined
    const followSelection = async (): Promise<void> => {
      const selected = await selectedAccount()
      if (!selected || selected === lastSelected) return
      lastSelected = selected
      await setSelectedAccount(selected).catch(() => {})
      if (selected !== catalogAccount) await refresh().catch(() => {})
    }
    void followSelection().catch(() => {})
    const selectionTimer = setInterval(() => {
      void followSelection().catch(() => {})
    }, SELECTION_CHECK)
    selectionTimer.unref?.()

    const reapTimer = setInterval(() => {
      void runner.reap().catch(() => {})
    }, 60_000)
    reapTimer.unref?.()

    void store.prune().catch(() => {})
    void runner.pruneSnapshots().catch(() => {})

    const events = new AbortController()
    const subscription = (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
        signal: events.signal,
      })) {
        const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
        if (!sessionID) continue
        if (event.type === "session.deleted") await runner.stopSession(sessionID)
        else await runner.idle(sessionID)
      }
    })().catch((error) => {
      if (!events.signal.aborted) {
        console.error("[agy-agent] event subscription failed:", error instanceof Error ? error.message : error)
      }
    })

    return async () => {
      events.abort()
      clearInterval(refreshTimer)
      clearInterval(selectionTimer)
      clearInterval(reapTimer)
      await subscription.catch(() => {})
      await runner.stopAll()
      // Keep the global MCP entry: multiple OpenCode servers share it, and
      // removing it from one server would break another's warm sessions. The
      // client returns an empty tool list when agy was not launched by us.
      // The shared gateway stays up for other instances and their agy processes.
      await cleanupAgentFiles(undefined, AgyRunner.agentPathInUse)
    }
  },
})
