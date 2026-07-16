import { expect, test } from "bun:test"
import { createServer, type IncomingMessage } from "node:http"
import net, { type AddressInfo, type Server as NetServer, type Socket } from "node:net"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import WebSocket, { WebSocketServer } from "ws"
import { CodexAuthPlugin } from "@/plugin/openai/codex"
import { OpenAIWebSocketPool } from "@/plugin/openai/ws-pool"
import * as ProviderInstance from "@/provider/instance"
import { Provider } from "@/provider/provider"
import { ProviderError } from "@/provider/error"
import { MessageV2 } from "@/session/message-v2"
import { SessionRetry } from "@/session/retry"

const providerID = ProviderV2.ID.openai

test("caller abort remains MessageAbortedError and does not retry", async () => {
  await using server = await createWebSocketServer(() => {})
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    firstEventTimeout: 1_000,
    idleTimeout: 1_000,
  })
  const controller = new AbortController()
  const pending = fetch(server.url, streamRequest("caller-abort", controller.signal))
  setTimeout(() => controller.abort(new DOMException("Cancelled by caller", "AbortError")), 20)

  const error = await captureError(pending)
  expect(error).toBeInstanceOf(DOMException)
  expect(error.name).toBe("AbortError")
  const message = MessageV2.fromError(error, { providerID })
  expect(message.name).toBe("MessageAbortedError")
  expect(SessionRetry.retryable(message, "openai")).toBeUndefined()
  fetch.close()
})

test("Codex HTTP header timeout is visible and retryable", async () => {
  await using server = await createWebSocketServer(() => {}, 100)
  const hooks = await CodexAuthPlugin({} as never, { experimentalWebSockets: true })
  const loaded = await hooks.auth!.loader!(
    async () => ({ type: "api", key: "test" }) as never,
    providerInfo("openai", { headerTimeout: 20 }) as never,
  )

  const error = await captureError(
    loaded.fetch!(server.url, {
      method: "POST",
      headers: { authorization: "Bearer test" },
      body: JSON.stringify({ stream: true, input: "hello" }),
    }),
  )
  expect(error).toBeInstanceOf(ProviderError.HeaderTimeoutError)
  expectRetryable(error, "Provider response headers timed out after 20ms")
  await hooks.dispose?.()
})

test("false disables Codex HTTP header timeout", async () => {
  await using server = await createWebSocketServer(() => {}, 50)
  const hooks = await CodexAuthPlugin({} as never, { experimentalWebSockets: true })
  const loaded = await hooks.auth!.loader!(
    async () => ({ type: "api", key: "test" }) as never,
    providerInfo("openai", { headerTimeout: false }) as never,
  )

  const response = await loaded.fetch!(server.url, {
    method: "POST",
    headers: { authorization: "Bearer test" },
    body: JSON.stringify({ stream: true, input: "hello" }),
  })
  expect(await response.text()).toBe("http")
  await hooks.dispose?.()
})

test("WebSocket connect failure becomes a retryable stream error", async () => {
  await using server = await createHangingTcpServer()
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    connectTimeout: 20,
    firstEventTimeout: 100,
  })

  const response = await fetch(server.url, streamRequest("connect-timeout"))
  const error = await readTextError(response.text())
  expect(error).toBeInstanceOf(ProviderError.ResponseStreamError)
  expect(error.message).toContain("WebSocket connect timed out")
  expectRetryable(error, error.message)
  fetch.close()
})

test("WebSocket first-event timeout becomes a retryable stream error", async () => {
  await using server = await createWebSocketServer(() => {})
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    firstEventTimeout: 20,
    idleTimeout: 1_000,
  })

  const response = await fetch(server.url, streamRequest("first-event-timeout"))
  const error = await readTextError(response.text())
  expect(error).toBeInstanceOf(ProviderError.ResponseStreamError)
  expect(error.message).toBe("WebSocket first event timed out after 20ms")
  expectRetryable(error, error.message)
  fetch.close()
})

test("first-event timeouts accumulate into HTTP fallback", async () => {
  await using server = await createWebSocketServer(() => {})
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    firstEventTimeout: 20,
    idleTimeout: 1_000,
    streamRetries: 1,
  })

  const first = await fetch(server.url, streamRequest("fallback-timeout"))
  expect(await readTextError(first.text())).toBeInstanceOf(ProviderError.ResponseStreamError)
  const second = await fetch(server.url, streamRequest("fallback-timeout"))
  expect(await second.text()).toBe("http")
  const third = await fetch(server.url, streamRequest("fallback-timeout"))
  expect(await third.text()).toBe("http")
  expect(server.httpRequests).toHaveLength(2)
  fetch.close()
})

test("typed transport abort reason stays retryable instead of becoming AbortError", async () => {
  await using server = await createWebSocketServer(() => {})
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    firstEventTimeout: 1_000,
    idleTimeout: 1_000,
  })
  const controller = new AbortController()
  const pending = fetch(server.url, streamRequest("typed-abort", controller.signal))
  setTimeout(() => controller.abort(new ProviderError.ResponseStreamError("typed transport timeout")), 20)

  const response = await pending
  const error = await readTextError(response.text())
  expect(error).toBeInstanceOf(ProviderError.ResponseStreamError)
  expectRetryable(error, "typed transport timeout")
  fetch.close()
})

test("delayed first event within the configured bound succeeds", async () => {
  await using server = await createWebSocketServer((socket) => {
    socket.once("message", () => {
      setTimeout(() => {
        socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_delayed" } }))
      }, 25)
    })
  })
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({
    url: server.url,
    firstEventTimeout: 250,
  })

  const response = await fetch(server.url, streamRequest("delayed-success"))
  expect(await response.text()).toContain("data: [DONE]")
  expect(server.httpRequests).toHaveLength(0)
  fetch.close()
})

test("typed OpenAI instances inherit route-specific timeout behavior", async () => {
  await using server = await createWebSocketServer((socket) => {
    socket.once("message", () => {
      setTimeout(() => {
        socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_typed" } }))
      }, 50)
    })
  })
  const base = await CodexAuthPlugin({} as never, { experimentalWebSockets: true })
  const hooks = ProviderInstance.plugins(
    [base],
    {
      openai3: { type: "openai" },
      aux: { type: "openai" },
    },
  )
  const authHooks = hooks.flatMap((hook) => (hook.auth ? [hook.auth] : []))
  expect(authHooks.map((hook) => hook.provider).sort()).toEqual(["aux", "openai", "openai3"])

  for (const hook of authHooks) {
    const firstEventTimeout = hook.provider === "openai3" ? 20 : hook.provider === "aux" ? false : 250
    const loaded = await hook.loader!(
      async () => ({ type: "api", key: "test" }) as never,
      providerInfo(hook.provider, {
        headerTimeout: 20,
        websocketFirstEventTimeout: firstEventTimeout,
      }) as never,
    )
    expect(Provider.headerTimeoutForFetch(loaded.fetch, 20)).toBeUndefined()
    const response = await loaded.fetch!(server.url, streamRequest(`typed-${hook.provider}`))
    if (hook.provider === "openai3") {
      const error = await readTextError(response.text())
      expect(error).toBeInstanceOf(ProviderError.ResponseStreamError)
      expectRetryable(error, "WebSocket first event timed out after 20ms")
      continue
    }
    expect(await response.text()).toContain("data: [DONE]")
  }
  expect(server.httpRequests).toHaveLength(0)
  await base.dispose?.()
})

function expectRetryable(error: Error, message: string) {
  const parsed = MessageV2.fromError(error, { providerID })
  expect(SessionV1.APIError.isInstance(parsed)).toBe(true)
  expect(SessionRetry.retryable(parsed, "openai")).toEqual({ message })
}

function streamRequest(sessionID: string, signal?: AbortSignal): RequestInit {
  return {
    method: "POST",
    headers: {
      "session-id": sessionID,
      authorization: "Bearer test",
    },
    body: JSON.stringify({ stream: true, input: "hello" }),
    signal,
  }
}

function providerInfo(id: string, options: Record<string, unknown>) {
  return {
    id,
    type: id === "openai" ? undefined : "openai",
    name: id,
    source: "config",
    env: [],
    options,
    models: {},
  }
}

async function captureError<T>(promise: Promise<T>) {
  return promise.then(
    () => {
      throw new Error("Expected promise to reject")
    },
    (error) => {
      expect(error).toBeInstanceOf(Error)
      return error as Error
    },
  )
}

async function readTextError(promise: Promise<string>) {
  return captureError(promise)
}

async function createWebSocketServer(onConnection: (socket: WebSocket) => void, httpDelay = 0) {
  const httpRequests: IncomingMessage[] = []
  const http = createServer((request, response) => {
    httpRequests.push(request)
    setTimeout(() => {
      response.writeHead(200, { "content-type": "text/plain" })
      response.end("http")
    }, httpDelay)
  })
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  const address = http.address() as AddressInfo
  const server = new WebSocketServer({ server: http })
  server.on("connection", onConnection)
  return {
    url: `http://127.0.0.1:${address.port}/v1/responses`,
    httpRequests,
    async [Symbol.asyncDispose]() {
      for (const socket of server.clients) socket.terminate()
      server.close()
      http.close()
    },
  }
}

async function createHangingTcpServer() {
  const sockets = new Set<Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/v1/responses`,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy()
      await closeHttpServer(server)
    },
  }
}

function closeHttpServer(server: NetServer) {
  return new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}
