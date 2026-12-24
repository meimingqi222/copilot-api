import { afterEach, describe, expect, test } from "bun:test"

import {
  managedConnectionFromInput,
  type ProviderConnection,
} from "~/lib/provider-connections"
import {
  fetchFireworksNexusQuota,
  fireworksNexusQuotaWindows,
} from "~/lib/quota/fetchers/fireworks-nexus"
import { fireworksNexusNativeAdapter } from "~/services/protocols/fireworks-nexus-native"
import { getFireworksNexusModule } from "~/services/providers/modules/fireworks-nexus"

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
  credentials: Record<string, unknown> = {
    apiKey: "fw_test_key",
    nexusUser: "accounts/acct-1/users/user-1",
  },
): ProviderConnection {
  const conn = managedConnectionFromInput({
    id: "fireworks-nexus-test",
    name: "Fireworks Nexus",
    provider: "fireworks-nexus",
    credentials,
    settings: {},
  })
  return { ...conn, ...overrides }
}

function prepare(apiKey: string, settings?: Record<string, unknown>) {
  return getFireworksNexusModule().accountCreation!.prepare({
    body: { credentials: { apiKey }, ...(settings && { settings }) },
    label: "Fireworks Nexus",
    registerDeviceFlow() {
      throw new Error("Unexpected device flow")
    },
  })
}

interface Call {
  url: string
  headers: Headers
  proxy?: string
  body?: string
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
      body: typeof init?.body === "string" ? init.body : undefined,
    }
    return handler(call)
  }) as typeof fetch
}

describe("Fireworks Nexus account creation", () => {
  test("validates the fw_ key and stores the resolved user resource through the proxy", async () => {
    const calls: Array<Call> = []
    mockFetch((call) => {
      calls.push(call)
      if (call.url.endsWith("/verifyApiKey")) {
        return new Response(null, {
          status: 200,
          headers: {
            "x-fireworks-account-id": "accounts/acct-1",
            "x-fireworks-developer-email": "user@example.invalid",
          },
        })
      }
      return json({
        users: [{ name: "accounts/acct-1/users/user-1" }],
      })
    })
    const result = await prepare("  Bearer fw_test_key  ", {
      proxyUrl: "http://proxy.test:8080",
    })
    expect(result).toMatchObject({
      provider: "fireworks-nexus",
      credentials: {
        apiKey: "fw_test_key",
        nexusUser: "accounts/acct-1/users/user-1",
      },
      settings: { proxyUrl: "http://proxy.test:8080" },
    })
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe("https://api.fireworks.ai/verifyApiKey")
    expect(calls[0].headers.get("authorization")).toBe("Bearer fw_test_key")
    expect(calls[0].proxy).toBe("http://proxy.test:8080")
    expect(calls[1].url).toContain(
      "https://api.fireworks.ai/v1/accounts/acct-1/users?",
    )
    expect(calls[1].headers.get("authorization")).toBe("Bearer fw_test_key")
  })

  test("rejects missing or non-fw_ keys without calling upstream", async () => {
    let called = 0
    mockFetch(() => {
      called += 1
      return json({})
    })
    expect(await prepare("")).toEqual({
      error: "Fireworks Nexus API key is required.",
    })
    expect(await prepare("sk-other")).toEqual({
      error: "Fireworks Nexus API keys start with fw_.",
    })
    expect(called).toBe(0)
  })

  test("maps 401/403 to a rejected key and other failures to 502", async () => {
    mockFetch(() => new Response("bad key", { status: 401 }))
    expect(await prepare("fw_revoked")).toEqual({
      error: "Fireworks Nexus rejected this API key (401/403).",
      status: 400,
    })
    mockFetch(() => new Response("upstream down", { status: 503 }))
    expect(await prepare("fw_live")).toMatchObject({ status: 502 })
  })
})

describe("Fireworks Nexus quota windows", () => {
  test("maps the rolling window and monthly limit to used shares with resets", () => {
    const windows = fireworksNexusQuotaWindows({
      rollingWindow: {
        usedPercent: 40,
        startTime: "2026-12-24T00:00:00Z",
        endTime: "2026-12-24T05:00:00Z",
      },
      monthly: {
        usedPercent: 95.5,
        startTime: "2026-12-01T00:00:00Z",
        endTime: "2027-01-01T00:00:00Z",
      },
    })
    expect(windows).toEqual([
      {
        id: "5h",
        used: 0.4,
        unit: "percent",
        spanMs: 18_000_000,
        resetsAtMs: Date.parse("2026-12-24T05:00:00Z"),
      },
      {
        id: "monthly",
        used: 0.955,
        unit: "percent",
        spanMs:
          Date.parse("2027-01-01T00:00:00Z")
          - Date.parse("2026-12-01T00:00:00Z"),
        resetsAtMs: Date.parse("2027-01-01T00:00:00Z"),
      },
    ])
  })

  test("clamps percentages above 100 and ignores missing windows", () => {
    expect(
      fireworksNexusQuotaWindows({ rollingWindow: { usedPercent: 120 } }),
    ).toEqual([{ id: "5h", used: 1, unit: "percent", spanMs: 18_000_000 }])
    expect(
      fireworksNexusQuotaWindows({ overageStatus: "OVERAGE_STATUS_ACTIVE" }),
    ).toEqual([])
  })
})

describe("Fireworks Nexus quota fetch", () => {
  test("uses the stored user resource and sends the key as Bearer", async () => {
    const calls: Array<Call> = []
    mockFetch((call) => {
      calls.push(call)
      return json({
        rollingWindow: { usedPercent: 25 },
        monthly: { usedPercent: 50 },
      })
    })
    const snapshot = await fetchFireworksNexusQuota(connection())
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(
      "https://api.fireworks.ai/v1/accounts/acct-1/users/user-1/nexusPlanUsage",
    )
    expect(calls[0].headers.get("authorization")).toBe("Bearer fw_test_key")
    expect(snapshot.allowance).toEqual({
      state: "known",
      windows: [
        { id: "5h", used: 0.25, unit: "percent", spanMs: 18_000_000 },
        { id: "monthly", used: 0.5, unit: "percent", spanMs: 2_592_000_000 },
      ],
    })
    expect(snapshot.provider).toBe("fireworks-nexus")
  })

  test("resolves the user from the key when no user resource is stored", async () => {
    const calls: Array<Call> = []
    mockFetch((call) => {
      calls.push(call)
      if (call.url.endsWith("/verifyApiKey")) {
        return new Response(null, {
          status: 200,
          headers: {
            "x-fireworks-account-id": "acct-1",
            "x-fireworks-developer-email": "user@example.invalid",
          },
        })
      }
      if (call.url.includes("/users?")) {
        return json({ users: [{ name: "accounts/acct-1/users/user-1" }] })
      }
      return json({ monthly: { usedPercent: 10 } })
    })
    const snapshot = await fetchFireworksNexusQuota(
      connection({}, { apiKey: "fw_test_key" }),
    )
    expect(calls.map((call) => call.url.split("?")[0])).toEqual([
      "https://api.fireworks.ai/verifyApiKey",
      "https://api.fireworks.ai/v1/accounts/acct-1/users",
      "https://api.fireworks.ai/v1/accounts/acct-1/users/user-1/nexusPlanUsage",
    ])
    expect(snapshot.allowance?.state).toBe("known")
    expect(snapshot.allowance?.windows).toHaveLength(1)
  })

  test("a key with no resolvable user reports unknown allowance", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/verifyApiKey")) {
        return new Response(null, { status: 200 })
      }
      return json({})
    })
    const snapshot = await fetchFireworksNexusQuota(
      connection({}, { apiKey: "fw_service_key" }),
    )
    expect(snapshot.allowance).toEqual({ state: "unknown", windows: [] })
  })
})

describe("fireworks-nexus-native adapter", () => {
  test.each([
    ["chat", "createChatCompletions", "/chat/completions"],
    ["responses", "createResponses", "/responses"],
    ["messages", "createMessages", "/messages"],
  ] as const)(
    "%s goes to the Fireworks inference base with Bearer auth",
    async (_wire, method, suffix) => {
      let seen = ""
      let headers: Headers | undefined
      mockFetch((call) => {
        seen = call.url
        headers = call.headers
        return (
          method === "createMessages" ? json({ id: "m", content: [] })
          : method === "createResponses" ? json({ id: "r", output: [] })
          : json({ id: "c", object: "chat.completion", choices: [] })
        )
      })
      const conn = connection()
      const params = {
        target: { upstreamModelId: "auto" } as never,
        connection: conn,
        credential: conn.credentials[0]!,
        payload: {
          model: "auto",
          messages: [],
          input: [],
          stream: false,
        } as never,
      }
      await (
        fireworksNexusNativeAdapter[method] as (
          p: typeof params,
        ) => Promise<unknown>
      )(params)
      expect(seen).toBe(`https://api.fireworks.ai/inference/v1${suffix}`)
      expect(headers?.get("authorization")).toBe("Bearer fw_test_key")
    },
  )

  test("discovers /models and drops models the key cannot call", async () => {
    const calls: Array<Call> = []
    const probed: Array<string> = []
    mockFetch((call) => {
      calls.push(call)
      if (call.url.endsWith("/models")) {
        return json({
          data: [
            {
              id: "auto",
              kind: "ROUTER",
              supports_chat: true,
              supports_image_input: true,
            },
            {
              id: "accounts/fireworks/models/kimi-k3",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
              supports_image_input: true,
              context_length: 1_048_576,
            },
            {
              id: "accounts/fireworks/routers/glm-5p3-fast",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
              supports_image_input: false,
              context_length: 1_048_576,
            },
            {
              id: "accounts/fireworks/routers/glm-5p3-spot",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
              supports_image_input: false,
            },
            {
              id: "accounts/fireworks/models/gpt-oss-120b",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
              supports_image_input: false,
            },
            {
              id: "accounts/fireworks/models/qwen3-embedding-8b",
              kind: "EMBEDDING_MODEL",
              supports_chat: true,
              supports_image_input: false,
            },
          ],
        })
      }
      if (call.url.endsWith("/chat/completions")) {
        const model = (JSON.parse(call.body ?? "{}") as { model?: string })
          .model
        if (model) probed.push(model)
        if (model === "accounts/fireworks/routers/glm-5p3-spot") {
          return json(
            {
              error: {
                type: "permission_error",
                code: "permission_denied",
                message: "You do not have permission to make this request.",
              },
            },
            403,
          )
        }
        if (model === "accounts/fireworks/models/gpt-oss-120b") {
          return json(
            {
              error: {
                type: "error",
                code: "NOT_FOUND",
                message: "Model not found, inaccessible, and/or not deployed",
              },
            },
            404,
          )
        }
        return json({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [],
        })
      }
      return json({}, 500)
    })
    const conn = connection({
      proxyUrl: "http://proxy.test:8080",
    })
    const models = await fireworksNexusNativeAdapter.discoverModels!({
      connection: conn,
      credential: conn.credentials[0]!,
    })
    expect(models.map((m) => [m.publicId, m.upstreamId])).toEqual([
      ["auto", "auto"],
      ["kimi-k3", "accounts/fireworks/models/kimi-k3"],
      ["glm-5p3-fast", "accounts/fireworks/routers/glm-5p3-fast"],
    ])
    expect(models.map((m) => m.endpoints)).toEqual([
      ["chat", "responses", "messages"],
      ["chat", "responses", "messages"],
      ["chat", "responses", "messages"],
    ])
    expect(models[1]?.metadata).toEqual({
      contextWindow: 1_048_576,
      inputModalities: ["text", "image"],
      supportsVision: true,
    })
    expect(models[2]?.metadata).toEqual({
      contextWindow: 1_048_576,
      inputModalities: ["text"],
      supportsVision: false,
    })
    expect(probed).not.toContain("accounts/fireworks/models/qwen3-embedding-8b")
    expect(calls).toHaveLength(1 + 5)
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe("Bearer fw_test_key")
      expect(call.proxy).toBe("http://proxy.test:8080")
    }
  })

  test("module discovery delegates with the connection credential", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/models")) {
        return json({
          data: [
            {
              id: "accounts/fireworks/models/kimi-k3",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
            },
          ],
        })
      }
      return json({ id: "c", object: "chat.completion", choices: [] })
    })
    const models = await getFireworksNexusModule().discoverModels!(connection())
    expect(models.map((m) => m.publicId)).toEqual(["kimi-k3"])
  })
})
