import { describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"

import { state } from "~/lib/state"
import { connectionModelEndpoints } from "~/lib/route-target/model-support"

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
function connection(
  models?: Array<ProviderConnection["models"]>[number],
  overrides: Partial<ProviderConnection> = {},
) {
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
    ...overrides,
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
    expect(connectionModelEndpoints("muse-glimmer-1.5", conn)).not.toContain(
      "responses",
    )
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
    expect(connectionModelEndpoints("claude-opus-5-5", conn)).toEqual([])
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

  test("aliases and hidden aliases resolve to the model's own endpoints", () => {
    const conn = connection([
      {
        publicId: "meta/muse-glimmer-1.5",
        upstreamId: "meta/muse-glimmer-1.5",
        endpoints: ["chat"],
        enabled: true,
        aliases: ["glimmer-alias"],
        hiddenAliases: ["glimmer-hidden"],
      },
    ])
    expect(connectionModelEndpoints("glimmer-alias", conn)).toEqual(["chat"])
    expect(connectionModelEndpoints("glimmer-hidden", conn)).toEqual(["chat"])
    expect(connectionModelEndpoints("GLIMMER-ALIAS", conn)).toEqual(["chat"])
  })

  test("a loaded catalog that lacks the model does not consult the global catalog", () => {
    const original = state.models
    state.models = {
      object: "list",
      data: [
        {
          id: "ghost-model",
          object: "model",
          name: "Ghost",
          preview: false,
          vendor: "Test",
          version: "1",
          model_picker_enabled: true,
          supported_endpoints: ["/v1/responses"],
          capabilities: {
            family: "ghost",
            object: "capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
        },
      ],
    }
    try {
      const conn = connection([
        {
          publicId: "meta/muse-glimmer-1.5",
          upstreamId: "meta/muse-glimmer-1.5",
          endpoints: ["chat"],
          enabled: true,
        },
      ])
      // state.models lists ghost-model on /v1/responses, but this connection's
      // catalog is loaded and does not have it: no fallthrough, no responses.
      expect(connectionModelEndpoints("ghost-model", conn)).toEqual([])
      expect(connectionModelEndpoints("ghost-model", conn)).not.toContain(
        "responses",
      )
      // Only an unloaded catalog may read state.models — and an OAuth
      // provider's native_responses still applies there.
      const wildcard = connection(undefined, {
        protocol: "codex-native",
        metadata: { provider: "codex" },
      })
      expect(connectionModelEndpoints("ghost-model", wildcard)).toEqual([
        "responses",
      ])
      expect(connectionModelEndpoints("never-listed-model", wildcard)).toEqual([
        "responses",
      ])
    } finally {
      state.models = original
    }
  })

  test("a disabled model is ignored even when it declares endpoints", () => {
    const conn = connection([
      {
        publicId: "meta/muse-glimmer-1.5",
        upstreamId: "meta/muse-glimmer-1.5",
        endpoints: ["chat"],
        enabled: false,
      },
    ])
    // Disabled mappings do not match (same as buildRouteTargets), so the
    // declared endpoints answer nothing — not even the ["chat"] default.
    expect(connectionModelEndpoints("muse-glimmer-1.5", conn)).toEqual([])
    expect(connectionModelEndpoints("meta/muse-glimmer-1.5", conn)).toEqual([])
  })

  test("native_responses does not override a model's declared endpoints", () => {
    const original = state.models
    state.models = undefined
    try {
      // factory is a multi-family OAuth provider with native_responses, but a
      // model's own endpoints win over the provider-level capability.
      const conn = connection(
        [
          {
            publicId: "claude-opus",
            upstreamId: "claude-opus",
            endpoints: ["messages"],
            enabled: true,
          },
          {
            publicId: "gpt-chat",
            upstreamId: "gpt-chat",
            endpoints: ["chat"],
            enabled: true,
          },
        ],
        {
          protocol: "factory-native",
          metadata: { provider: "factory" },
        },
      )
      expect(connectionModelEndpoints("claude-opus", conn)).toEqual([
        "messages",
      ])
      expect(connectionModelEndpoints("gpt-chat", conn)).toEqual(["chat"])
      expect(connectionModelEndpoints("claude-opus", conn)).not.toContain(
        "responses",
      )
    } finally {
      state.models = original
    }
  })
})
