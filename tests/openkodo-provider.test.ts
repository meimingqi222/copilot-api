import { afterEach, describe, expect, test } from "bun:test"

import {
  managedConnectionFromInput,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { openKodoQuotaWindows } from "~/lib/quota/fetchers/openkodo"
import { replaysReasoningText } from "~/services/protocols/reasoning-replay"
import { openkodoNativeAdapter } from "~/services/protocols/openkodo-native"
import {
  discoverOpenKodoModels,
  fetchOpenKodoUsage,
  OPENKODO_BASE,
} from "~/services/openkodo/client"
import { getOpenKodoModule } from "~/services/providers/modules/openkodo"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

function connection(
  overrides: Partial<ProviderConnection> = {},
): ProviderConnection {
  const conn = managedConnectionFromInput({
    id: "openkodo-test",
    name: "OpenKodo",
    provider: "openkodo",
    credentials: { apiKey: "ok_live_test_key" },
    settings: {},
  })
  return { ...conn, ...overrides }
}

function prepare(apiKey: string, settings?: Record<string, unknown>) {
  return getOpenKodoModule().accountCreation!.prepare({
    body: { credentials: { apiKey }, ...(settings && { settings }) },
    label: "OpenKodo",
    registerDeviceFlow() {
      throw new Error("Unexpected device flow")
    },
  })
}

interface Call {
  url: string
  headers: Headers
  proxy?: string
}

function mockFetch(handler: (call: Call) => Response | Promise<Response>) {
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const call = {
      url: String(input),
      headers: new Headers(init?.headers),
      proxy: (init as { proxy?: string } | undefined)?.proxy,
    }
    return handler(call)
  }) as typeof fetch
}

describe("OpenKodo account creation", () => {
  test("validates the ok_live_ key against the usage endpoint through the proxy", async () => {
    const calls: Array<Call> = []
    mockFetch((call) => {
      calls.push(call)
      return json({ plan: "pro", email: "user@example.invalid" })
    })
    const result = await prepare("  Bearer ok_live_test_key  ", {
      proxyUrl: "http://proxy.test:8080",
    })
    expect(result).toMatchObject({
      provider: "openkodo",
      credentials: { apiKey: "ok_live_test_key" },
      settings: { proxyUrl: "http://proxy.test:8080" },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("https://api.openkodo.dev/api/plugin/usage")
    expect(calls[0].headers.get("authorization")).toBe(
      "Bearer ok_live_test_key",
    )
    expect(calls[0].proxy).toBe("http://proxy.test:8080")
  })

  test("rejects missing or non-ok_live_ keys without calling upstream", async () => {
    let called = 0
    mockFetch(() => {
      called += 1
      return json({})
    })
    expect(await prepare("")).toEqual({
      error: "OpenKodo API key is required.",
    })
    expect(await prepare("sk-other")).toEqual({
      error: "OpenKodo API keys start with ok_live_.",
    })
    expect(called).toBe(0)
  })

  test("maps 401/403 to a rejected key and other failures to 502", async () => {
    mockFetch(() => json({ error: { message: "bad key" } }, 401))
    expect(await prepare("ok_live_revoked")).toEqual({
      error: "OpenKodo rejected this API key (401/403).",
      status: 400,
    })
    mockFetch(() => new Response("upstream down", { status: 503 }))
    expect(await prepare("ok_live_live")).toMatchObject({ status: 502 })
  })
})

describe("OpenKodo quota windows", () => {
  test("reads used percentages and model-scoped 5h request caps", () => {
    const windows = openKodoQuotaWindows({
      window_5h_used_pct: 25.5,
      window_7d_used_pct: 10,
      plan_used_pct: 50,
      resets_5h_at: "2026-12-16T15:00:00Z",
      oldest_7d: 1_700_000_000,
      period_end: "2027-01-01T00:00:00Z",
      model_window: { model: "deepseek-v4.1-flash", used: 30, limit: 100 },
    })
    expect(windows).toEqual([
      {
        id: "5h",
        used: 0.255,
        unit: "percent",
        spanMs: 18_000_000,
        resetsAtMs: Date.parse("2026-12-16T15:00:00Z"),
      },
      {
        id: "7d",
        used: 0.1,
        unit: "percent",
        spanMs: 604_800_000,
        resetsAtMs: 1_700_000_000_000 + 604_800_000,
      },
      {
        id: "monthly",
        used: 0.5,
        unit: "percent",
        spanMs: 2_592_000_000,
        resetsAtMs: Date.parse("2027-01-01T00:00:00Z"),
      },
      {
        id: "requests-5h",
        used: 0.3,
        remaining: 70,
        total: 100,
        unit: "requests",
        spanMs: 18_000_000,
        scope: { models: ["deepseek-v4.1-flash"] },
      },
    ])
  })

  test("falls back to micros usage/limits and keeps an unscoped request cap aside", () => {
    const windows = openKodoQuotaWindows({
      cost_5h_micros: 100,
      credits_per_5h_micros: 400,
      cost_7d_micros: 100,
      credits_per_week_micros: 0,
      credits_included_micros: 1000,
      credits_remaining_micros: 250,
      requests_5h: 5,
      requests_limit_5h: 20,
    })
    expect(windows).toEqual([
      {
        id: "5h",
        used: 0.25,
        unit: "percent",
        spanMs: 18_000_000,
      },
      {
        id: "monthly",
        used: 0.75,
        unit: "percent",
        spanMs: 2_592_000_000,
      },
      {
        id: "requests-5h",
        used: 0.25,
        remaining: 15,
        total: 20,
        unit: "requests",
        spanMs: 18_000_000,
        aside: true,
      },
    ])
  })

  test("a usage payload without measurable fields yields no windows", () => {
    expect(openKodoQuotaWindows({ plan: "free" })).toEqual([])
  })
})

describe("OpenKodo model discovery", () => {
  test("merges account IDs/efforts with the public catalog and filters unusable models", async () => {
    const calls: Array<Call> = []
    mockFetch((call) => {
      calls.push(call)
      if (call.url.endsWith("/v1/models")) {
        return json({
          data: [
            {
              code: "deepseek-v4.1-flash",
              reasoning: { efforts: ["low", "high"] },
            },
            { id: "video-1", kind: "video" },
            { id: "inactive", is_active: false },
            { id: "soon", coming_soon: true },
            { id: "gpt-x", kind: "chat" },
          ],
        })
      }
      return json({
        models: [
          {
            code: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            context_window: 1_000_000,
            max_output: 65_536,
            architecture: { input_modalities: ["text"] },
            capabilities: ["vision", "tools", "responses"],
          },
          {
            code: "gpt-x",
            name: "GPT X",
            capabilities: ["anthropic", "reasoning"],
            reasoning_efforts: ["low", "max"],
            context_length: 200_000,
            max_completion_tokens: 32_000,
          },
        ],
      })
    })
    const models = await discoverOpenKodoModels(
      "ok_live_test_key",
      OPENKODO_BASE,
      { proxyUrl: "http://proxy.test:8080" },
    )
    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      publicId: "deepseek-v4.1-flash",
      upstreamId: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      endpoints: ["chat", "responses"],
      efforts: ["low", "high"],
      metadata: {
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        inputModalities: ["text", "image"],
        supportsVision: true,
      },
    })
    expect(models[1]).toMatchObject({
      publicId: "gpt-x",
      endpoints: ["chat", "messages"],
      efforts: ["low", "max"],
      metadata: {
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        inputModalities: ["text"],
        supportsVision: false,
      },
    })
    const accountCall = calls.find((call) => call.url.endsWith("/v1/models"))
    const publicCall = calls.find((call) =>
      call.url.endsWith("/api/public/models"),
    )
    expect(accountCall?.headers.get("authorization")).toBe(
      "Bearer ok_live_test_key",
    )
    expect(accountCall?.proxy).toBe("http://proxy.test:8080")
    expect(publicCall?.headers.get("authorization")).toBeNull()
  })

  test("falls back to the public catalog when the account list fails, and throws when both fail", async () => {
    mockFetch((call) =>
      call.url.endsWith("/v1/models") ?
        new Response("nope", { status: 500 })
      : json({ models: [{ code: "glm-5.3", capabilities: ["tools"] }] }),
    )
    const models = await discoverOpenKodoModels("ok_live_x", OPENKODO_BASE)
    expect(models.map((m) => m.publicId)).toEqual(["glm-5.3"])
    expect(models[0].endpoints).toEqual(["chat"])

    mockFetch(() => new Response("down", { status: 502 }))
    await expect(
      discoverOpenKodoModels("ok_live_x", OPENKODO_BASE),
    ).rejects.toThrow("OpenKodo model list was empty or unavailable")
  })

  test("the usage fetch exposes the upstream status", async () => {
    mockFetch(() => json({}, 401))
    await expect(fetchOpenKodoUsage("ok_live_bad")).rejects.toMatchObject({
      response: { status: 401 },
    })
  })
})

describe("openkodo-native adapter", () => {
  test.each([
    ["chat", "createChatCompletions", "/chat/completions"],
    ["responses", "createResponses", "/responses"],
    ["messages", "createMessages", "/messages"],
  ] as const)(
    "%s goes to the OpenKodo base with Bearer auth",
    async (_wire, method, suffix) => {
      let seen = ""
      let headers: Headers | undefined
      mockFetch((call) => {
        seen = call.url
        headers = call.headers
        return (
          method === "createMessages" ? json({ id: "m", content: [] })
          : method === "createResponses" ? json({ id: "r", output: [] })
          : json({
              id: "c",
              object: "chat.completion",
              choices: [],
            })
        )
      })
      const conn = connection()
      const params = {
        target: { upstreamModelId: "deepseek-v4.1-flash" } as never,
        connection: conn,
        credential: conn.credentials[0]!,
        payload: {
          model: "deepseek-v4.1-flash",
          messages: [],
          input: [],
          stream: false,
        } as never,
      }
      await (
        openkodoNativeAdapter[method] as (p: typeof params) => Promise<unknown>
      )(params)
      expect(seen).toBe(`${OPENKODO_BASE}${suffix}`)
      expect(headers?.get("authorization")).toBe("Bearer ok_live_test_key")
    },
  )

  test("a saved connection baseUrl (api.openkodo.ai) is honored", async () => {
    let seen = ""
    mockFetch((call) => {
      seen = call.url
      return json({ id: "c", object: "chat.completion", choices: [] })
    })
    const conn = connection({ baseUrl: "https://api.openkodo.ai/v1" })
    await openkodoNativeAdapter.createChatCompletions!({
      target: { upstreamModelId: "deepseek-v4.1-flash" } as never,
      connection: conn,
      credential: conn.credentials[0]!,
      payload: { model: "x", messages: [] } as never,
    })
    expect(seen).toBe("https://api.openkodo.ai/v1/chat/completions")
  })

  test("DeepSeek readable thinking replay applies to openkodo-native", () => {
    const conn = connection()
    expect(replaysReasoningText(conn, "deepseek-v4.1-flash")).toBe(true)
    expect(replaysReasoningText(conn, "gpt-x")).toBe(false)
  })
})
