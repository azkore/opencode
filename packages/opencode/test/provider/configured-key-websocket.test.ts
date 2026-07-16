import { afterEach, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "@/env"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const layer = LayerNode.compile(
  LayerNode.group([Provider.node, FSUtil.node, Env.node, Config.node, Auth.node, Plugin.node, ModelsDev.node]),
  [[RuntimeFlags.node, RuntimeFlags.layer({ experimentalWebSockets: true })]],
)
const it = testEffect(layer)

afterEach(disposeAllInstances)

it.instance(
  "configured OpenAI providers install websocket transport without stored auth",
  Effect.gen(function* () {
    const providers = yield* Provider.use.list()
    const canonical = providers[ProviderV2.ID.openai]
    const instance = providers[ProviderV2.ID.make("aux")]

    expect(canonical.options.apiKey).toBe("canonical-configured-key")
    expect(canonical.options.fetch).toBeFunction()
    expect(instance.options.apiKey).toBe("aux-configured-key")
    expect(instance.options.fetch).toBeFunction()
  }),
  {
    config: {
      provider: {
        openai: { options: { apiKey: "canonical-configured-key" } },
        aux: { type: "openai", options: { apiKey: "aux-configured-key" } },
      },
    },
  },
)
