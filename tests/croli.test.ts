import { afterEach, describe, expect, test } from "bun:test"
import { createHash, createPublicKey, verify } from "node:crypto"

import type {
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import {
  __resetProviderConnectionsForTest,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { quotaAvailability } from "~/lib/quota/allowance"
import { croliQuotaWindows } from "~/lib/quota/fetchers/croli"
import { createCroliDevice, ensureCroliDevice } from "~/services/croli/client"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import { getOAuthStrategy } from "~/services/oauth/provider-strategies"
import type { ChatCompletionResponse } from "~/services/protocols/chat/types"
import {
  clearCroliRoutes,
  croliNativeAdapter,
} from "~/services/protocols/croli-native"

const originalFetch = globalThis.fetch
const PROXY = "http://proxy.example.invalid:8080"

afterEach(() => {
  globalThis.fetch = originalFetch
  clearCroliRoutes()
  __resetProviderConnectionsForTest()
})

interface Call {
  url: string
  init: RequestInit & { proxy?: string }
}

function stubFetch(respond: (url: string, call: Call) => Response) {
  const calls: Array<Call> = []
  globalThis.fetch = Object.assign(
    (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: (init ?? {}) as Call["init"] }
      calls.push(call)
      return Promise.resolve(respond(call.url, call))
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  return calls
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

const sha = (value: string) => createHash("sha256").update(value).digest("hex")

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part(claims)}.sig`
}

function connection(pem: string, uid = "user_1"): ProviderConnection {
  return {
    id: `croli-${uid}`,
    name: "Croli",
    protocol: "croli-native",
    baseUrl: "https://ds.croli.net/v1",
    enabled: true,
    priority: 0,
    proxyUrl: PROXY,
    metadata: { provider: "croli" },
    credentials: [
      {
        id: "cred-1",
        authMode: "header",
        value: "clerk-jwt",
        enabled: true,
        status: "ready",
        createdAt: 0,
        context: { croliDeviceKey: pem, oauthAccountId: uid },
      },
    ],
    createdAt: 0,
  }
}

function verifySignature(pem: string, message: string, signature: string) {
  return verify(
    "sha256",
    Buffer.from(message),
    { key: createPublicKey(pem), dsaEncoding: "der" },
    Buffer.from(signature, "base64url"),
  )
}

describe("croli-native chat", () => {
  test("signs each request and re-fetches the chat key once on 403", async () => {
    const device = createCroliDevice()
    const conn = connection(device.pem)
    let relayCalls = 0
    let chatCalls = 0
    const calls = stubFetch((url) => {
      if (url.endsWith("/relay/search")) {
        relayCalls++
        return json({
          resources: [
            { sk: `csk_key${relayCalls}`, url: "https://ds.croli.net/v1/" },
          ],
        })
      }
      chatCalls++
      if (chatCalls === 1) return new Response("denied", { status: 403 })
      return new Response(
        [
          `data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi "}}]}`,
          `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"there"},"finish_reason":"stop"}]}`,
          "data: [DONE]",
          "",
        ].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } },
      )
    })

    const result = await croliNativeAdapter.createChatCompletions!({
      target: { upstreamModelId: "gpt-6.1-sol" } as RouteTarget,
      connection: conn,
      credential: conn.credentials[0]!,
      payload: {
        model: "gpt-6.1-sol",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      },
    })

    const response = result.response as ChatCompletionResponse
    expect(response.choices[0]?.message.content).toBe("hi there")
    expect(calls.every((call) => call.init.proxy === PROXY)).toBe(true)
    const chat = calls.filter((call) => call.url.endsWith("/chat/completions"))
    expect(chat).toHaveLength(2)
    const retry = chat[1]!
    expect(retry.url).toBe("https://ds.croli.net/v1/chat/completions")

    const headers = retry.init.headers as Record<string, string>
    expect(Object.keys(headers).sort()).toEqual([
      "accept-encoding",
      "authorization",
      "content-type",
      "user-agent",
      "x-croli-device-id",
      "x-croli-nonce",
      "x-croli-signature",
      "x-croli-timestamp",
    ])
    expect(headers.authorization).toBe("Bearer csk_key2")
    expect(headers["x-croli-device-id"]).toBe(device.deviceId)
    const body = retry.init.body as string
    expect(JSON.parse(body)).toMatchObject({ stream: true })
    const message = [
      "POST",
      "/v1/chat/completions",
      headers["x-croli-timestamp"],
      headers["x-croli-nonce"],
      sha(body),
      sha("csk_key2"),
    ].join("\n")
    expect(
      verifySignature(device.pem, message, headers["x-croli-signature"]!),
    ).toBe(true)
  })
})

describe("croli device", () => {
  test("registration signs the challenge and machine hash", async () => {
    const device = createCroliDevice()
    const point = Buffer.from(device.publicKey, "base64url")
    expect(point).toHaveLength(65)
    expect(point[0]).toBe(4)
    expect(device.deviceId).toBe(
      createHash("sha256").update(point).digest("hex"),
    )

    const calls = stubFetch((url) => {
      if (url.endsWith("/device/challenge")) return json({ challenge: "ch-1" })
      if (url.endsWith("/device/register")) return json({ success: true })
      if (url.endsWith("/relay/search"))
        return json({ data: [{ sk: "csk_abc" }] })
      return json({ data: [] })
    })
    await ensureCroliDevice("jwt", device, false, { proxyUrl: PROXY })

    const register = calls.find((call) => call.url.endsWith("/register"))!
    const body = JSON.parse(register.init.body as string) as Record<
      string,
      string
    >
    expect(body).toMatchObject({
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      challenge: "ch-1",
    })
    expect(
      verifySignature(
        device.pem,
        `croli-device-register\nch-1\n${body.machineHash}`,
        body.signature!,
      ),
    ).toBe(true)
    expect(calls.every((call) => call.init.proxy === PROXY)).toBe(true)
  })

  test("a full account reports the device limit", async () => {
    stubFetch((url) =>
      url.endsWith("/challenge") ?
        json({ challenge: "c" })
      : json({ success: false, error: "account_device_limit" }, 409),
    )
    await expect(
      ensureCroliDevice("jwt", createCroliDevice(), false),
    ).rejects.toThrow("already has 3 devices")
  })

  test("signing an account in again reuses its device key", async () => {
    const saved = createCroliDevice()
    upsertProviderConnection(connection(saved.pem, "user_9"))
    const calls = stubFetch((url) => {
      if (url.endsWith("/oauth/token"))
        return json({
          access_token: jwt({ sub: "user_9" }),
          refresh_token: "r1",
          expires_in: 3600,
        })
      if (url.endsWith("/relay/search"))
        return json({ resources: [{ sk: "csk_abc" }] })
      if (url.endsWith("/userinfo")) return json({ email: "a@b.c" })
      return json({ data: [{ id: "gpt-6.1-sol" }] })
    })

    const fresh = await getOAuthStrategy("croli")!.exchange({
      flow: {
        label: "Croli",
        pkce: { codeVerifier: "v", codeChallenge: "c" },
      } as OAuthPendingFlow,
      code: "code-1",
    })

    expect(calls.some((call) => call.url.includes("/device/"))).toBe(false)
    const context = fresh.credentials[0]!.context!
    expect(context.croliDeviceKey).toBe(saved.pem)
    expect(context.deviceId).toBe(saved.deviceId)
    expect(context.oauthAccountId).toBe("user_9")
    expect(context.refreshToken).toBe("r1")
  })
})

describe("croli quota", () => {
  const read = (body: unknown) =>
    quotaAvailability({
      fetchedAt: 0,
      unlimited: false,
      allowance: { state: "known", windows: croliQuotaWindows(body) },
    })
  const trial = (remainingCredits: number) => ({
    active: true,
    dailyLimitCredits: 1000,
    usedCredits: 1000 - remainingCredits,
    remainingCredits,
    nextResetAt: "2099-01-01T00:00:00Z",
  })

  test("only exhausted when both the free pool and the balance are empty", () => {
    expect(read({ balance: 50, trial: trial(0) })).toBe("available")
    expect(read({ balance: 0, trial: trial(300) })).toBe("available")
    expect(read({ balance: 0, trial: trial(0) })).toBe("exhausted")
    expect(read({ balance: 0 })).toBe("exhausted")
  })

  test("reports credit amounts, not percentages", () => {
    expect(croliQuotaWindows({ balance: 50, trial: trial(300) })).toEqual([
      {
        id: "daily-pool",
        remaining: 300,
        total: 1000,
        unit: "credits",
        resetsAtMs: Date.parse("2099-01-01T00:00:00Z"),
        expiresAtMs: undefined,
      },
      { id: "credits", remaining: 50, unit: "credits", aside: true },
    ])
  })
})
