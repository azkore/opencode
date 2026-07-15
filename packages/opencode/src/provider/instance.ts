import type { AuthHook, AuthOAuthResult, Hooks } from "@opencode-ai/plugin"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"

type ModelLike = {
  providerID: string
  providerType?: string
}

type ProviderLike<M extends ModelLike = ModelLike> = {
  id: string
  type?: string
  name: string
  source: string
  env: string[]
  key?: string
  options: Record<string, unknown>
  models: Record<string, M>
}

type Config = Record<string, { type?: string; name?: string; env?: string[] }> | undefined

function oauthResult(input: AuthOAuthResult, provider: string): AuthOAuthResult {
  if (input.method === "auto") {
    return {
      ...input,
      callback: async () => {
        const result = await input.callback()
        return result.type === "success" ? { ...result, provider } : result
      },
    }
  }
  return {
    ...input,
    callback: async (code: string) => {
      const result = await input.callback(code)
      return result.type === "success" ? { ...result, provider } : result
    },
  }
}

function instanceAuthHook(input: AuthHook, instanceID: string): AuthHook {
  return {
    ...input,
    provider: instanceID,
    ...(input.loader && {
      loader: (
        auth: Parameters<NonNullable<AuthHook["loader"]>>[0],
        item: Parameters<NonNullable<AuthHook["loader"]>>[1],
      ) => input.loader!(auth, provider(item as never) as never),
    }),
    methods: input.methods.map((method) => {
      if (method.type === "oauth") {
        return {
          ...method,
          authorize: async (values?: Record<string, string>) => oauthResult(await method.authorize(values), instanceID),
        }
      }
      if (!method.authorize) return method
      return {
        ...method,
        authorize: async (values?: Record<string, string>) => {
          const result = await method.authorize!(values)
          return result.type === "success" ? { ...result, provider: instanceID } : result
        },
      }
    }),
  }
}

export function providerID(input: { id: string; type?: string }) {
  return ProviderV2.ID.make(input.type ?? input.id)
}

export function modelID(input: ModelLike) {
  return ProviderV2.ID.make(input.providerType ?? input.providerID)
}

export function model<T extends ModelLike>(input: T): T {
  const type = modelID(input)
  return type === input.providerID ? input : ({ ...input, providerID: type } as T)
}

export function provider<T extends ProviderLike>(input: T): T {
  const type = providerID(input)
  if (type === input.id) return input
  return {
    ...input,
    id: type,
    models: Object.fromEntries(Object.entries(input.models).map(([id, item]) => [id, model(item)])),
  } as T
}

export function providerDescriptor<T extends ProviderLike>(input: T): T {
  const type = providerID(input)
  return type === input.id ? input : ({ ...input, id: type } as T)
}

export function seed<T extends ProviderLike>(database: Record<string, T>, config: Config, clone: (provider: T) => T) {
  const issues: Array<{ instanceID: string; type: string; reason: "collision" | "unknown_type" }> = []
  for (const [instanceID, item] of Object.entries(config ?? {})) {
    if (!item.type || item.type === instanceID) continue
    if (database[instanceID]) {
      issues.push({ instanceID, type: item.type, reason: "collision" })
      continue
    }
    const base = database[item.type]
    if (!base) {
      issues.push({ instanceID, type: item.type, reason: "unknown_type" })
      continue
    }

    const id = ProviderV2.ID.make(instanceID)
    const type = ProviderV2.ID.make(item.type)
    const instance = clone(base)
    Object.assign(instance, { id, type, name: instanceID, source: "custom", env: [], options: {} })
    delete instance.key
    instance.models = Object.fromEntries(
      Object.entries(instance.models).map(([modelID, value]) => [
        modelID,
        { ...value, providerID: id, providerType: type },
      ]),
    ) as T["models"]
    database[instanceID] = instance
  }
  return issues
}

export function plugins(input: Hooks[], config: Config) {
  const result = [...input]
  for (const [instanceID, item] of Object.entries(config ?? {})) {
    if (!item.type || item.type === instanceID) continue
    for (const hook of input) {
      const providerHook = hook.provider?.id === item.type ? hook.provider : undefined
      const authHook = hook.auth?.provider === item.type ? hook.auth : undefined
      if (!providerHook && !authHook) continue
      result.push({
        ...(providerHook && {
          provider: {
            ...providerHook,
            id: instanceID,
            ...(providerHook.models && {
              models: (
                item: Parameters<NonNullable<typeof providerHook.models>>[0],
                ctx: Parameters<NonNullable<typeof providerHook.models>>[1],
              ) => providerHook.models!(provider(item as never) as never, ctx),
            }),
          },
        }),
        ...(authHook && { auth: instanceAuthHook(authHook, instanceID) }),
      })
    }
  }
  return result
}

export function catalog<T extends { id: string; name: string }>(input: Record<string, T>, config: Config) {
  const result = { ...input }
  for (const [instanceID, item] of Object.entries(config ?? {})) {
    if (!item.type || !input[item.type]) continue
    result[instanceID] = { ...input[item.type], id: instanceID, name: item.name ?? instanceID }
  }
  return result
}

export function customLoaders<
  D extends {
    auth: (id: string) => Effect.Effect<unknown, unknown, unknown>
    config: () => Effect.Effect<{ provider?: Record<string, unknown> }, unknown, unknown>
    env: () => Effect.Effect<Record<string, string | undefined>, unknown, unknown>
    get: (key: string) => Effect.Effect<string | undefined, unknown, unknown>
  },
  L,
>(factory: (dep: D) => Record<string, L>, dep: D, config: Config, providers: Record<string, { env: string[] }>) {
  const result = factory(dep)
  for (const [instanceID, item] of Object.entries(config ?? {})) {
    if (!item.type || !result[item.type]) continue
    const inherited = new Set(item.env ?? [])
    const isolated = new Set((providers[item.type]?.env ?? []).filter((key) => !inherited.has(key)))
    const scoped = {
      ...dep,
      instance: true,
      auth: (id: string) => dep.auth(id === item.type ? instanceID : id),
      config: () =>
        dep.config().pipe(
          Effect.map((cfg) => {
            const provider = { ...cfg.provider }
            const instance = provider[instanceID]
            delete provider[instanceID]
            provider[item.type!] = instance
            return { ...cfg, provider }
          }),
        ),
      env: () =>
        dep
          .env()
          .pipe(Effect.map((env) => Object.fromEntries(Object.entries(env).filter(([key]) => !isolated.has(key))))),
      get: (key: string) => (isolated.has(key) ? Effect.succeed(undefined) : dep.get(key)),
    } as D
    result[instanceID] = factory(scoped)[item.type]
  }
  return result
}

export function discover<T extends ProviderLike>(
  loaders: Record<string, () => Promise<Record<string, T["models"][string]>>>,
  providers: Record<string, T>,
  config: Config,
  allowed: (id: ProviderV2.ID) => boolean,
) {
  return Effect.promise(async () => {
    for (const [instanceID, item] of Object.entries(config ?? {})) {
      if (!item.type) continue
      const loader = loaders[instanceID]
      const provider = providers[instanceID]
      if (!loader || !provider || !allowed(ProviderV2.ID.make(instanceID))) continue
      try {
        const discovered = await loader()
        for (const [modelID, model] of Object.entries(discovered)) {
          provider.models[modelID] ??= {
            ...model,
            providerID: ProviderV2.ID.make(instanceID),
            providerType: ProviderV2.ID.make(item.type),
          }
        }
      } catch {}
    }
  })
}
