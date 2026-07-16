import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Record, Result, Schema, Context } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"

export const OAUTH_DUMMY_KEY = "opencode-oauth-dummy-key"

const file = path.join(Global.Path.data, "auth.json")
const lockKey = `auth:${file}`

const fail = (message: string) => (cause: unknown) => new AuthError({ message, cause })

export class Oauth extends Schema.Class<Oauth>("OAuth")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
  accountId: Schema.optional(Schema.String),
  enterpriseUrl: Schema.optional(Schema.String),
}) {}

export class Api extends Schema.Class<Api>("ApiAuth")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export class WellKnown extends Schema.Class<WellKnown>("WellKnownAuth")({
  type: Schema.Literal("wellknown"),
  key: Schema.String,
  token: Schema.String,
}) {}

export const Info = Schema.Union([Oauth, Api, WellKnown]).annotate({ discriminator: "type", identifier: "Auth" })
export type Info = Schema.Schema.Type<typeof Info>

export class AuthError extends Schema.TaggedErrorClass<AuthError>()("AuthError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly get: (providerID: string) => Effect.Effect<Info | undefined, AuthError>
  readonly all: () => Effect.Effect<Record<string, Info>, AuthError>
  readonly set: (key: string, info: Info) => Effect.Effect<void, AuthError>
  readonly remove: (key: string) => Effect.Effect<void, AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Auth") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fsys = yield* FSUtil.Service
    const flock = yield* EffectFlock.Service
    const decode = Schema.decodeUnknownOption(Info)

    function readContent() {
      if (process.env.OPENCODE_AUTH_CONTENT) {
        try {
          return JSON.parse(process.env.OPENCODE_AUTH_CONTENT) as Record<string, Info>
        } catch (err) {}
      }
    }

    const readFile = Effect.fn("Auth.readFile")(function* () {
      const data = (yield* fsys.readJson(file).pipe(Effect.orElseSucceed(() => ({})))) as Record<string, unknown>
      return Record.filterMap(data, (value) => Result.fromOption(decode(value), () => undefined))
    })

    const read = Effect.fn("Auth.read")(function* () {
      const content = readContent()
      if (content !== undefined) return content
      return yield* readFile()
    })

    const all = Effect.fn("Auth.all")(function* () {
      const content = readContent()
      if (content !== undefined) return content
      return yield* readFile().pipe(flock.withLock(lockKey), Effect.mapError(fail("Failed to read auth data")))
    })

    const get = Effect.fn("Auth.get")(function* (providerID: string) {
      return (yield* all())[providerID]
    })

    const mutate = Effect.fn("Auth.mutate")(function* (update: (data: Record<string, Info>) => Record<string, Info>) {
      yield* Effect.gen(function* () {
        const data = yield* read()
        yield* fsys.writeJson(file, update(data), 0o600)
      }).pipe(flock.withLock(lockKey), Effect.mapError(fail("Failed to write auth data")))
    })

    const set = Effect.fn("Auth.set")(function* (key: string, info: Info) {
      yield* mutate((data) => {
        const norm = key.replace(/\/+$/, "")
        if (norm !== key) delete data[key]
        delete data[norm + "/"]
        return { ...data, [norm]: info }
      })
    })

    const remove = Effect.fn("Auth.remove")(function* (key: string) {
      yield* mutate((data) => {
        const norm = key.replace(/\/+$/, "")
        delete data[key]
        delete data[norm]
        return data
      })
    })

    return Service.of({ get, all, set, remove })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node, EffectFlock.node] })

export * as Auth from "."
