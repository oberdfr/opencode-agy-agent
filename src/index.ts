/**
 * opencode-agy-agent
 *
 * Registers the local Antigravity CLI as an OpenCode v2 model provider. The
 * CLI owns inference, authentication, tools, and permissions; this plugin only
 * spawns it, relays its stream, and keeps OpenCode's session/history mapping.
 */

import { Integration, Model, Plugin, Provider } from "@opencode/plugin"
import { classifyAgyFailure } from "./agy.js"
import { hostContext, type SystemPartLike } from "./host.js"
import { AgyLanguageModel, KIND_HEADER, SESSION_HEADER } from "./language-model.js"
import { discoverModels, FALLBACK_MODELS, groupModels, type AgyModel, type RawModel } from "./models.js"
import { makeTitle } from "./prompt.js"
import { AgyRunner } from "./session-manager.js"
import { readSettings, INTEGRATION_ID, PACKAGE, PROVIDER_ID } from "./settings.js"
import { SessionStore, type StorageLike } from "./state.js"

const CACHE_KEY = "catalog"
const CACHE_TTL = 24 * 60 * 60 * 1000
const REFRESH_CHECK = 6 * 60 * 60 * 1000
const LOGIN_URL = "https://antigravity.google/docs/cli/using"

interface CatalogCache {
  at: number
  raw: RawModel[]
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
    const runner = new AgyRunner(ctx, store, () => readSettings(ctx))

    // Prefer a cached catalog so the model picker is populated immediately;
    // refresh in the background when it is stale.
    let catalog: AgyModel[] = groupModels(FALLBACK_MODELS)
    let cachedAt = 0
    try {
      const cached = await ctx.storage.get(CACHE_KEY)
      if (isCache(cached)) {
        catalog = groupModels(cached.raw)
        cachedAt = cached.at
      }
    } catch {
      // fall through to the built-in fallback list
    }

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
      event.options.agyDirectory = host.directory
      event.options.agyAgentID = event.agent
      event.options.agySessionID = event.sessionID
    }
    await ctx.session.hook("context", applyHost, { providerID: PROVIDER_ID })
    await ctx.session.hook("generate", applyHost, { providerID: PROVIDER_ID })
    await ctx.session.hook("compaction", applyHost, { providerID: PROVIDER_ID })

    // Titles are cheap and local; using agy for them would add a 20s process
    // to every new chat and consume a quota turn.
    await ctx.session.hook(
      "title",
      (event) => {
        const title = makeTitle(event.messages)
        if (title) event.result = title
      },
      { providerID: PROVIDER_ID },
    )

    // agy retries API failures itself. Replaying the whole OpenCode turn would
    // send the same user message to agy twice.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    const binaryFromOptions = (): string => {
      const options = ctx.options as Record<string, unknown>
      return typeof options.binary === "string" && options.binary.trim()
        ? options.binary
        : process.env.AGY_BIN || "agy"
    }

    const refresh = async (): Promise<void> => {
      const settings = await readSettings(ctx)
      const raw = await discoverModels(settings.binary)
      if (raw.length === 0) return
      catalog = groupModels(raw)
      await ctx.storage.set(CACHE_KEY, { at: Date.now(), raw } as never)
      await ctx.provider.reload()
    }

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
        const raw = await discoverModels(settings.binary, 25_000)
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
    if (Date.now() - cachedAt > CACHE_TTL) {
      void refresh().catch((error) => {
        console.error("[agy-agent] model refresh failed:", error instanceof Error ? error.message : error)
      })
    }
    void checkStatus().catch(() => {})

    const refreshTimer = setInterval(() => {
      void refresh().catch(() => {})
    }, REFRESH_CHECK)
    refreshTimer.unref?.()

    const reapTimer = setInterval(() => {
      void runner.reap().catch(() => {})
    }, 60_000)
    reapTimer.unref?.()

    void store.prune().catch(() => {})

    const events = new AbortController()
    const subscription = (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.deleted"],
        signal: events.signal,
      })) {
        if (event.type !== "session.deleted") continue
        await runner.stopSession(event.data.sessionID)
      }
    })().catch((error) => {
      if (!events.signal.aborted) {
        console.error("[agy-agent] event subscription failed:", error instanceof Error ? error.message : error)
      }
    })

    return async () => {
      events.abort()
      clearInterval(refreshTimer)
      clearInterval(reapTimer)
      await subscription.catch(() => {})
      await runner.stopAll()
    }
  },
})
