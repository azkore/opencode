import { expect } from "bun:test"
import { Effect } from "effect"
import type { ModelMessage } from "ai"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { MessageID, SessionID } from "@/session/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Agent } from "@/agent/agent"
import type { Plugin } from "@/plugin"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LLMRequestPrep } from "@/session/llm/request"
import { ProviderTest } from "../fake/provider"
import { testEffect } from "../lib/effect"

const it = testEffect(RuntimeFlags.layer())

it.effect("typed OAuth instance uses provider behavior and keeps instance identity", () =>
  Effect.gen(function* () {
    const flags = yield* RuntimeFlags.Service
    const instanceID = ProviderV2.ID.make("background")
    const model = ProviderTest.model({ providerID: instanceID, providerType: ProviderV2.ID.openai })
    const provider = ProviderTest.info(
      {
        id: instanceID,
        type: ProviderV2.ID.openai,
        options: { baseURL: "https://background.example/v1" },
      },
      model,
    )
    const seen: Array<{ hook: string; model: string; provider?: string }> = []
    const plugin = {
      trigger: (hook: string, input: any, output: any) =>
        Effect.sync(() => {
          seen.push({ hook, model: input.model.providerID, provider: input.provider?.id })
          return output
        }),
    } as unknown as Plugin.Interface
    const sessionID = SessionID.make("ses_provider_instance")
    const user = {
      id: MessageID.make("msg_provider_instance"),
      sessionID,
      role: "user",
      time: { created: Date.now() },
      agent: "test",
      model: { providerID: instanceID, modelID: model.id },
    } satisfies SessionV1.User
    const agent = {
      name: "test",
      mode: "primary",
      prompt: "agent guidance",
      options: {},
      permission: [],
    } satisfies Agent.Info
    const messages: ModelMessage[] = [{ role: "user", content: "hello" }]

    const prepared = yield* LLMRequestPrep.prepare({
      user,
      sessionID,
      model,
      agent,
      system: ["system guidance"],
      messages,
      tools: {},
      provider,
      auth: { type: "oauth", refresh: "refresh", access: "access", expires: 1 },
      plugin,
      flags,
      isWorkflow: false,
    })

    expect(seen).toEqual([
      { hook: "experimental.chat.system.transform", model: "background", provider: undefined },
      { hook: "chat.params", model: "background", provider: "background" },
      { hook: "chat.headers", model: "background", provider: "background" },
    ])
    expect(prepared.messages).toEqual(messages)
    expect(prepared.params.options.instructions).toBe("agent guidance\nsystem guidance")
    expect(model.providerID).toBe(instanceID)
    expect(provider.id).toBe(instanceID)
  }),
)
