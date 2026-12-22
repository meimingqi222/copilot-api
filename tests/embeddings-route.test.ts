import { afterEach, expect, mock, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  __resetProviderConnectionsForTest,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { embeddingRoutes } from "~/routes/embeddings/route"

import { setTestConnections } from "./helpers/set-connections"

const originalFetch = globalThis.fetch

function connection(
  id: string,
  protocol: ProviderConnection["protocol"],
  priority: number,
): ProviderConnection {
  return {
    id,
    name: id,
    protocol,
    baseUrl: `https://${id}.test/v1`,
    enabled: true,
    priority,
    credentials: [
      {
        id: `${id}-cred`,
        authMode: "bearer",
        value: "sk-test",
        enabled: true,
        priority: 0,
        status: "ready",
        createdAt: 0,
      },
    ],
    models: [
      {
        publicId: "embed-model",
        upstreamId: `up-${id}`,
        endpoints: ["embeddings"],
        enabled: true,
      },
    ],
    createdAt: 0,
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch
  resetAdaptiveRateLimiterForTest()
  __resetProviderConnectionsForTest()
})

test("embeddings route fails over past a protocol without embeddings", async () => {
  setTestConnections([
    connection("no-embed", "anthropic-compatible", 0),
    connection("openai", "openai-compatible", 1),
  ])
  const fetchMock = mock(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", embedding: [0.1], index: 0 }],
          model: "up-openai",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ),
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await embeddingRoutes.request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "embed-model", input: "hello" }),
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    model: "up-openai",
    data: [{ embedding: [0.1] }],
  })
  const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
  expect(calls).toHaveLength(1)
  expect(calls[0]?.[0]).toBe("https://openai.test/v1/embeddings")
  expect(JSON.parse(calls[0]?.[1].body as string)).toMatchObject({
    model: "up-openai",
    input: "hello",
  })
})

test("embeddings route serves an endpoint connection instead of returning 501", async () => {
  upsertProviderConnection(connection("endpoint", "openai-compatible", 0))
  const fetchMock = mock(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", embedding: [0.5], index: 0 }],
          model: "up-endpoint",
          usage: { prompt_tokens: 2, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ),
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await embeddingRoutes.request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "embed-model", input: "hello" }),
  })

  expect(response.status).toBe(200)
  const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
  expect(calls[0]?.[0]).toBe("https://endpoint.test/v1/embeddings")
})
