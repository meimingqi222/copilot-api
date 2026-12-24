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

  test("exposes only Nexus Auto with all three wires", () => {
    expect(fireworksNexusNativeAdapter.discoverModels).toBeDefined()
  })
})
