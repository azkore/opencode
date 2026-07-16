import { describe, expect, test } from "bun:test"
import type { Hooks } from "@opencode-ai/plugin"
import { ProviderV2 } from "@opencode-ai/core/provider"
import * as ProviderInstance from "@/provider/instance"
import { Effect } from "effect"

describe("provider instances", () => {
  test("seeds an isolated instance from its provider type", () => {
    const database: Record<
      string,
      {
        id: ProviderV2.ID
        type?: ProviderV2.ID
        name: string
        source: string
        env: string[]
        key?: string
        options: Record<string, unknown>
        models: Record<string, { providerID: ProviderV2.ID; providerType?: ProviderV2.ID }>
      }
    > = {
      openai: {
        id: ProviderV2.ID.openai,
        name: "OpenAI",
        source: "env",
        env: ["OPENAI_API_KEY"],
        key: "canonical-key",
        options: { apiKey: "canonical-key" },
        models: {
          model: { providerID: ProviderV2.ID.openai },
        },
      },
    }

    ProviderInstance.seed(database, { background: { type: "openai" } }, structuredClone)
    const instance = database.background
    expect(instance.id).toBe(ProviderV2.ID.make("background"))
    expect(instance.type).toBe(ProviderV2.ID.openai)
    expect(instance.key).toBeUndefined()
    expect(instance.env).toEqual([])
    expect(instance.options).toEqual({})
    expect(instance.models.model).toEqual({
      providerID: ProviderV2.ID.make("background"),
      providerType: ProviderV2.ID.openai,
    })
  })

  test("reports unknown types and provider ID collisions", () => {
    const base = {
      id: ProviderV2.ID.openai,
      name: "OpenAI",
      source: "custom",
      env: [],
      options: {},
      models: {},
    }
    expect(
      ProviderInstance.seed(
        { openai: base },
        { missing: { type: "unknown" }, openai: { type: "anthropic" } },
        structuredClone,
      ),
    ).toEqual([
      { instanceID: "missing", type: "unknown", reason: "unknown_type" },
      { instanceID: "openai", type: "anthropic", reason: "collision" },
    ])
  })

  test("decorates provider and auth hooks without changing other hooks", async () => {
    let providerSeen = ""
    let providerTypeSeen = ""
    let authProviderSeen = ""
    const hooks: Hooks[] = [
      {
        event: async () => {},
        provider: {
          id: "openai",
          models: async (provider) => {
            providerSeen = provider.id
            providerTypeSeen = (provider as typeof provider & { type?: string }).type ?? ""
            return {}
          },
        },
        auth: {
          provider: "openai",
          loader: async (_auth, provider) => {
            authProviderSeen = provider.id
            return {}
          },
          methods: [
            {
              type: "oauth",
              label: "OAuth",
              authorize: async () => ({
                url: "https://example.com",
                instructions: "",
                method: "auto",
                callback: async () => ({
                  type: "success",
                  provider: "openai",
                  refresh: "refresh",
                  access: "access",
                  expires: 1,
                }),
              }),
            },
          ],
        },
      },
    ]

    const decorated = ProviderInstance.plugins(hooks, { background: { type: "openai" } })
    const instance = decorated.find((item) => item.provider?.id === "background")!
    expect(instance.event).toBeUndefined()

    await instance.provider!.models!(
      {
        id: "background",
        name: "Background",
        source: "config",
        env: [],
        options: {},
        models: {},
        type: "openai",
      } as never,
      {},
    )
    expect(providerSeen).toBe("background")
    expect(providerTypeSeen).toBe("openai")

    await instance.auth!.loader!(
      async () => ({ type: "oauth", refresh: "refresh", access: "access", expires: 1 }) as never,
      {
        id: "background",
        type: "openai",
        name: "Background",
        source: "config",
        env: [],
        options: {},
        models: {},
      } as never,
    )
    expect(authProviderSeen).toBe("background")

    const authorized = await instance.auth!.methods[0].authorize!()
    const result = await (authorized as Extract<typeof authorized, { method: "auto" }>).callback()
    expect(result).toMatchObject({ type: "success", provider: "background" })
  })

  test("scopes custom-loader credentials and config to the instance", async () => {
    const authIDs: string[] = []
    const dep = {
      auth: (id: string) => {
        authIDs.push(id)
        return Effect.succeed(id)
      },
      config: () =>
        Effect.succeed({
          provider: {
            openai: { options: { apiKey: "canonical" } },
            background: { options: { apiKey: "instance" } },
          },
        }),
      env: () => Effect.succeed({ OPENAI_API_KEY: "canonical", PROJECT: "keep" }),
      get: (key: string) => Effect.succeed(key),
    }
    const factory = (input: typeof dep) => ({
      openai: Effect.fn(function* () {
        const auth = yield* input.auth("openai")
        const config = yield* input.config()
        const env = yield* input.env()
        const value = yield* input.get("OPENAI_API_KEY")
        return { auth, config: config.provider?.openai, env, value }
      }),
    })

    const loaders = ProviderInstance.customLoaders(
      factory,
      dep,
      { background: { type: "openai", env: ["PROJECT"] } },
      {
        openai: { env: ["OPENAI_API_KEY", "PROJECT"] },
      },
    )
    const result = await Effect.runPromise(loaders.background())
    expect(authIDs).toEqual(["background"])
    expect(result as unknown).toEqual({
      auth: "background",
      config: { options: { apiKey: "instance" } },
      env: { PROJECT: "keep" },
      value: undefined,
    })
  })

  test("adds configured instances to provider catalogs", () => {
    expect(
      ProviderInstance.catalog(
        { openai: { id: "openai", name: "OpenAI" } },
        { background: { type: "openai", name: "Background" } },
      ),
    ).toEqual({
      openai: { id: "openai", name: "OpenAI" },
      background: { id: "background", name: "Background" },
    })
  })

  test("retags discovered models with instance identity", async () => {
    const providers = {
      background: {
        id: ProviderV2.ID.make("background"),
        type: ProviderV2.ID.make("gitlab"),
        name: "Background",
        source: "config",
        env: [],
        options: {},
        models: {} as Record<string, { providerID: ProviderV2.ID; providerType?: ProviderV2.ID }>,
      },
    }
    await Effect.runPromise(
      ProviderInstance.discover(
        {
          background: async () => ({ discovered: { providerID: ProviderV2.ID.make("gitlab") } }),
        },
        providers,
        { background: { type: "gitlab" } },
        () => true,
      ),
    )
    expect(providers.background.models.discovered).toEqual({
      providerID: ProviderV2.ID.make("background"),
      providerType: ProviderV2.ID.make("gitlab"),
    })
  })
})
