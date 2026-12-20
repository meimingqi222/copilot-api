import { describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  connectionModelEndpoints,
  connectionModelSupportsEndpoint,
} from "~/lib/route-target/model-support"

/**
 * A model is looked up by every name a client may send.
 *
 * OMP Pass's models carry a vendor prefix in their public id
 * (`meta/muse-glimmer-1.5`) while the client asks for the bare model
 * (`muse-glimmer-1.5`). The lookup matched only the public id, lost the
 * mapping, and fell through to the global catalog — which listed the model on
 * a wire the connection does not serve it on. The request then went out on
 * `/v1/responses` and the upstream refused it with "previous_response_id and
 * conversation are not supported".
 */
function connection(models: Array<ProviderConnection["models"]>[number]) {
  return {
    id: "conn-1",
    name: "OMP Pass",
    protocol: "omp-pass-native",
    baseUrl: "https://cloud.stencil.so/v1",
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [],
    createdAt: Date.now(),
    models,
    metadata: { provider: "omp-pass" },
  } as unknown as ProviderConnection
}

describe("model endpoint lookup", () => {
  test("a vendor-prefixed model answers to its bare name", () => {
    const conn = connection([
      {
        publicId: "meta/muse-glimmer-1.5",
        upstreamId: "meta/muse-glimmer-1.5",
        endpoints: ["chat"],
        enabled: true,
      },
    ])
    expect(connectionModelEndpoints("muse-glimmer-1.5", conn)).toEqual(["chat"])
    expect(connectionModelEndpoints("meta/muse-glimmer-1.5", conn)).toEqual([
      "chat",
    ])
    // The lookup must not fall through to the global catalog.
    expect(
      connectionModelSupportsEndpoint("muse-glimmer-1.5", conn, "responses"),
    ).toBe(false)
  })

  test("the model keeps the endpoint its own family is served on", () => {
    const conn = connection([
      {
        publicId: "meta/muse-glimmer-1.5",
        upstreamId: "meta/muse-glimmer-1.5",
        endpoints: ["chat"],
        enabled: true,
      },
      {
        publicId: "openai/gpt-6-luna",
        upstreamId: "openai/gpt-6-luna",
        endpoints: ["responses"],
        enabled: true,
      },
      {
        publicId: "anthropic/claude-opus-5-5",
        upstreamId: "anthropic/claude-opus-5-5",
        endpoints: ["messages"],
        enabled: true,
      },
    ])
    expect(connectionModelEndpoints("muse-glimmer-1.5", conn)).toEqual(["chat"])
    expect(connectionModelEndpoints("gpt-6-luna", conn)).toEqual(["responses"])
    expect(connectionModelEndpoints("claude-opus-5-5", conn)).toEqual([
      "messages",
    ])
  })

  test("a model the connection does not have stays unknown", () => {
    const conn = connection([
      {
        publicId: "meta/muse-glimmer-1.5",
        upstreamId: "meta/muse-glimmer-1.5",
        endpoints: ["chat"],
        enabled: true,
      },
    ])
    expect(
      connectionModelSupportsEndpoint("claude-opus-5-5", conn, "chat"),
    ).toBe(false)
  })

  test("an upstream id that differs from the public id is found", () => {
    const conn = connection([
      {
        publicId: "my-model",
        upstreamId: "vendor/my-model",
        endpoints: ["chat"],
        enabled: true,
      },
    ])
    expect(connectionModelEndpoints("my-model", conn)).toEqual(["chat"])
  })
})
