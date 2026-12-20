import { afterEach, describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"

import { __resetProviderConnectionsForTest } from "~/lib/provider-connections"
import {
  ompPassAllowance,
  fetchOmpPassQuota,
} from "~/lib/quota/fetchers/omp-pass"
import { quotaAvailability } from "~/lib/quota/allowance"
import { getBuiltinProviderModule } from "~/services/providers/builtins"
import { getOmpPassFallbackModels } from "~/services/providers/model-catalogs/omp-pass"
import {
  ompPassCallbackConfig,
  OMP_PASS_CALLBACK_PORT,
} from "~/services/providers/callbacks/omp-pass"
import {
  ompPassEndpointsOf,
  ompPassModelMappings,
  ompPassNativeAdapter,
  ompPassWireOf,
} from "~/services/protocols/omp-pass-native"
import {
  ompPassClientIdentity,
  OMP_PASS_CLIENT_ID,
  OMP_PASS_REDIRECT_URI,
  OMP_PASS_SCOPE,
} from "~/services/oauth/omp-pass"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  __resetProviderConnectionsForTest()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function createConnection(overrides: Partial<ProviderConnection> = {}) {
  const now = Date.now()
  return {
    id: "omp-pass-test",
    name: "OMP Pass",
    protocol: "omp-pass-native",
    baseUrl: "https://cloud.stencil.so/v1",
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [
      {
        id: "cred-omp",
        authMode: "bearer",
        value: "access-token",
        enabled: true,
        status: "ready",
        context: { refreshToken: "refresh-token" },
        createdAt: now,
        updatedAt: now,
      },
    ],
    models: [],
    metadata: { provider: "omp-pass" },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as ProviderConnection
}

describe("OMP Pass model families", () => {
  test("the vendor prefix picks the protocol", () => {
    expect(ompPassWireOf("openai/gpt-6-luna")).toBe("responses")
    expect(ompPassWireOf("anthropic/claude-haiku-5-5")).toBe("messages")
    expect(ompPassWireOf("google/gemini-4-neon")).toBe("chat")
    expect(ompPassWireOf("deepseek/deepseek-v4.1-flash")).toBe("chat")
  })

  test("a model exposes only the endpoint its family is served on", () => {
    expect(ompPassEndpointsOf("openai/gpt-6-luna")).toEqual(["responses"])
    expect(ompPassEndpointsOf("anthropic/claude-haiku-5-5")).toEqual([
      "messages",
    ])
    expect(ompPassEndpointsOf("google/gemini-4-neon")).toEqual(["chat"])
  })

  test("the fallback catalog holds only the free default model, like omp's seed list", () => {
    // The roster is account-specific: an account without a paid pass only
    // gets the free slice. Seeding every model would list paid rows that the
    // account cannot use, so the seed is one free default and the upstream
    // roster replaces it after sign-in.
    const models = getOmpPassFallbackModels()
    expect(models.map((model) => model.publicId)).toEqual([
      "meta/muse-glimmer-1.5",
    ])
    expect(models[0].endpoints).toEqual(["chat"])
    // omp's `thinking-efforts`: the template takes exactly these four.
    expect(models[0].efforts).toEqual(["low", "medium", "high", "xhigh"])
  })

  test("the roster's pool tier marks free rows apart from paid ones", () => {
    const mappings = ompPassModelMappings([
      {
        id: "deepseek/deepseek-v4.1-flash",
        capabilities: ["streaming"],
        poolTier: "free",
      },
      {
        id: "anthropic/claude-opus-5-5",
        capabilities: ["streaming"],
        poolTier: "included",
      },
      { id: "openai/gpt-6-luna", capabilities: ["streaming"] },
    ])
    const byId = new Map(mappings.map((model) => [model.publicId, model]))
    expect(byId.get("deepseek/deepseek-v4.1-flash")?.metadata?.poolTier).toBe(
      "free",
    )
    expect(byId.get("anthropic/claude-opus-5-5")?.metadata?.poolTier).toBe(
      "included",
    )
    // A row without a tier is not free: an absent tier means "not known free".
    expect(byId.get("openai/gpt-6-luna")?.metadata?.poolTier).toBe("included")
  })

  test("discovery keeps streaming models and drops the ones without a stream", () => {
    const mappings = ompPassModelMappings([
      {
        id: "openai/gpt-6-luna",
        name: "GPT-6 Luna",
        capabilities: ["streaming", "tools"],
        contextWindow: 1050000,
      },
      { id: "openai/ranker", capabilities: ["tools"] },
      { id: "openai/hidden", available: false, capabilities: ["streaming"] },
      { id: "", capabilities: ["streaming"] },
    ])
    expect(mappings.map((model) => model.publicId)).toEqual([
      "openai/gpt-6-luna",
    ])
    expect(mappings[0].endpoints).toEqual(["responses"])
    expect(mappings[0].metadata?.contextWindow).toBe(1050000)
  })
})

describe("OMP Pass allowance", () => {
  test("both windows are read from the upstream reading", () => {
    const allowance = ompPassAllowance({
      plan: { name: "Pass" },
      windows: {
        rolling5h: { usedFraction: 0.25, resetsAt: 1800000000 },
        weekly7d: { usedFraction: 0.4, resetsAt: 1800000000000 },
      },
    })
    expect(allowance.state).toBe("known")
    const fiveHour = allowance.windows.find((w) => w.id === "five-hour")
    const weekly = allowance.windows.find((w) => w.id === "weekly")
    expect(fiveHour?.used).toBe(0.25)
    expect(fiveHour?.resetsAtMs).toBe(1800000000000)
    expect(fiveHour?.spanMs).toBe(5 * 3600_000)
    expect(weekly?.used).toBe(0.4)
    expect(weekly?.spanMs).toBe(7 * 24 * 3600_000)
  })

  test("a missing reading stays unknown instead of becoming zero", () => {
    const allowance = ompPassAllowance({
      plan: { name: "Pass" },
      windows: { rolling5h: { resetsAt: 1800000000 } },
    })
    const fiveHour = allowance.windows.find((w) => w.id === "five-hour")
    expect(fiveHour?.used).toBeUndefined()
  })

  test("an exhausted window counts as fully used", () => {
    const allowance = ompPassAllowance({
      plan: { name: "Pass" },
      windows: {
        rolling5h: {
          usedFraction: 0.1,
          state: "exhausted",
          resetsAt: 1800000000,
        },
      },
    })
    expect(allowance.windows.find((w) => w.id === "five-hour")?.used).toBe(1)
  })

  test("a plan without metering is unlimited, not empty", () => {
    const allowance = ompPassAllowance({
      plan: { name: "Pass", exempt: true },
      windows: { rolling5h: { usedFraction: 0 } },
    })
    expect(allowance.state).toBe("unlimited")
  })

  test("an account without a pass keeps its free models usable", () => {
    // The shape a free-only account gets: no plan, no windows at all. The
    // pass windows do not govern the free pool, so the reading is unknown —
    // not "not included", which would exhaust the account and take its own
    // free model out of routing.
    const allowance = ompPassAllowance({
      plan: { status: "none", name: "No active pass" },
      windows: null as never,
    })
    expect(allowance.state).toBe("unknown")
    expect(allowance.windows).toEqual([])
    expect(quotaAvailability({ allowance } as never)).toBe("unknown")
  })

  test("the pass allowance does not restrain a free model", () => {
    // A depleted pass on a paid model must not lock the free model out: the
    // windows are scoped per pool, so each model reads its own pool's state.
    const allowance = ompPassAllowance(
      {
        plan: { name: "Pass" },
        windows: {
          rolling5h: { usedFraction: 1, resetsAt: 1800000000 },
          weekly7d: { usedFraction: 1, resetsAt: 1800000000000 },
        },
      },
      {
        paid: ["anthropic/claude-opus-5-5"],
        free: ["meta/muse-glimmer-1.5"],
      },
    )
    const snapshot = { allowance } as never
    // The paid model is held back.
    expect(quotaAvailability(snapshot, "anthropic/claude-opus-5-5")).toBe(
      "exhausted",
    )
    // The free model is not: the free pool is not metered by the pass.
    expect(quotaAvailability(snapshot, "meta/muse-glimmer-1.5")).toBe(
      "available",
    )
  })

  test("a free-only account reads as available", () => {
    // The real shape of an account without a pass: no plan, no windows, and
    // one free model. It must stay routable.
    const allowance = ompPassAllowance(
      {
        plan: { status: "none", name: "No active pass" },
        windows: null as never,
      },
      { paid: [], free: ["meta/muse-glimmer-1.5"] },
    )
    expect(allowance.state).toBe("known")
    expect(
      quotaAvailability({ allowance } as never, "meta/muse-glimmer-1.5"),
    ).toBe("available")
  })

  test("a pass with no free model leaves the free models unrestrained", () => {
    const allowance = ompPassAllowance(
      {
        plan: { name: "Pass" },
        windows: {
          rolling5h: { usedFraction: 1, resetsAt: 1800000000 },
        },
      },
      { paid: ["anthropic/claude-opus-5-5"], free: [] },
    )
    expect(
      quotaAvailability({ allowance } as never, "meta/muse-glimmer-1.5"),
    ).toBe("unknown")
  })
})

describe("OMP Pass quota read", () => {
  test("the usage endpoint is read with the account's bearer token", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = {
        url: String(url),
        headers: init.headers as Record<string, string>,
      }
      return jsonResponse({
        plan: { name: "OMP Pass" },
        windows: { rolling5h: { usedFraction: 0.5, resetsAt: 1800000000 } },
      })
    }) as unknown as typeof fetch

    const snapshot = await fetchOmpPassQuota(createConnection())
    expect(seen?.url).toBe("https://cloud.stencil.so/v1/usage")
    expect(seen?.headers.authorization).toBe("Bearer access-token")
    expect(seen?.headers["X-Stencil-Client"]).toBe(ompPassClientIdentity())
    expect(snapshot.allowance.windows).toHaveLength(1)
  })
})

describe("OMP Pass requests", () => {
  test("a chat model goes to chat completions with the client fingerprint", async () => {
    let seen:
      | { url: string; headers: Record<string, string>; body: string }
      | undefined
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = {
        url: String(url),
        headers: init.headers as Record<string, string>,
        body: String(init.body),
      }
      return jsonResponse({ id: "chat", choices: [] })
    }) as unknown as typeof fetch

    await ompPassNativeAdapter.createChatCompletions!({
      target: { upstreamModelId: "google/gemini-4-neon" } as never,
      connection: createConnection(),
      credential: createConnection().credentials[0],
      payload: { model: "gemini-4-neon", messages: [] } as never,
    })

    expect(seen?.url).toBe("https://cloud.stencil.so/v1/chat/completions")
    expect(seen?.headers.Authorization).toBe("Bearer access-token")
    expect(seen?.headers["X-Stencil-Client"]).toMatch(/^omp\/\d+\.\d+\.\d+ /)
    expect(seen?.headers["X-Session-ID"]).toBeTruthy()
    expect(JSON.parse(seen!.body).model).toBe("google/gemini-4-neon")
  })

  test("an anthropic model goes to messages and names the session twice", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = {
        url: String(url),
        headers: init.headers as Record<string, string>,
      }
      return jsonResponse({ id: "msg", type: "message", content: [] })
    }) as unknown as typeof fetch

    await ompPassNativeAdapter.createMessages!({
      target: { upstreamModelId: "anthropic/claude-haiku-5-5" } as never,
      connection: createConnection(),
      credential: createConnection().credentials[0],
      payload: { model: "claude-haiku-5-5", messages: [] } as never,
    })

    expect(seen?.url).toBe("https://cloud.stencil.so/v1/messages")
    expect(seen?.headers["X-Claude-Code-Session-Id"]).toBe(
      seen?.headers["X-Session-ID"],
    )
  })

  test("an openai model goes to responses", async () => {
    let seen: string | undefined
    globalThis.fetch = (async (url: string) => {
      seen = String(url)
      return jsonResponse({ id: "resp", model: "openai/gpt-6-luna" })
    }) as unknown as typeof fetch

    await ompPassNativeAdapter.createResponses!({
      target: { upstreamModelId: "openai/gpt-6-luna" } as never,
      connection: createConnection(),
      credential: createConnection().credentials[0],
      payload: { model: "gpt-6-luna", input: [] } as never,
    })

    expect(seen).toBe("https://cloud.stencil.so/v1/responses")
  })

  test("a restricted model is refused as a model, not as the account", async () => {
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: { code: "grant_client_restricted", message: "nope" } },
        403,
      )) as unknown as typeof fetch

    const error = await ompPassNativeAdapter.createChatCompletions!({
      target: { upstreamModelId: "google/gemini-4-neon" } as never,
      connection: createConnection(),
      credential: createConnection().credentials[0],
      payload: { model: "gemini-4-neon", messages: [] } as never,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    const status = (error as { response?: Response }).response?.status
    expect(status).toBe(403)
    expect((error as Error).message).not.toContain("grant_client_restricted")
  })
})

describe("OMP Pass sign-in", () => {
  test("the public client signs in with PKCE and no secret", () => {
    expect(OMP_PASS_CLIENT_ID).toBe("omp")
    expect(OMP_PASS_SCOPE).toBe("openid profile email offline_access")
  })

  test("the callback config and the OAuth module agree on the port", () => {
    // The callback config is read while the provider modules initialize, so
    // it must not depend on a constant the OAuth module has not evaluated
    // yet: importing them in one order and reading the port has to work.
    expect(ompPassCallbackConfig.port).toBe(OMP_PASS_CALLBACK_PORT)
    expect(OMP_PASS_REDIRECT_URI).toBe(
      `http://127.0.0.1:${OMP_PASS_CALLBACK_PORT}/callback`,
    )
  })

  test("the module discovers the upstream roster, not the seed catalog", () => {
    // Without a module-level discovery the runtime falls back to the seed
    // list, which carries no pool tier and therefore cannot tell the free
    // slice from the paid one.
    const module = getBuiltinProviderModule("omp-pass")
    expect(module?.discoverModels).toBeFunction()
  })
})
