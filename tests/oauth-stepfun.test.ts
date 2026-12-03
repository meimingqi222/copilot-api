import { afterEach, describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"
import { HTTPError } from "~/lib/error"
import { createOAuthConnection } from "~/services/oauth/strategy-types"
import {
  isOAuthProviderId,
  PROVIDER_PROTOCOL_MAP,
  getOAuthProviderDescriptor,
} from "~/lib/provider-config"
import { buildRouteTargets } from "~/lib/route-target/build"
import { getOAuthStrategy } from "~/services/oauth/provider-strategies"
import {
  applyStepfunOAuthBundle,
  normalizeStepfunRegion,
  pollStepfunLogin,
  readStepfunSession,
  refreshStepfunSession,
  resolveStepfunRegion,
  startStepfunLogin,
  stepfunApiBaseUrl,
  type StepfunLoginSession,
} from "~/services/oauth/stepfun"
import {
  discoverStepfunModels,
  stepfunNativeAdapter,
} from "~/services/protocols/stepfun-native"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function createConnection(): ProviderConnection {
  const now = Date.now()
  return {
    id: "stepfun-oauth-test",
    name: "StepCode",
    protocol: "stepfun-native",
    baseUrl: stepfunApiBaseUrl("cn"),
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [
      {
        id: "cred-stepfun",
        authMode: "bearer",
        value: "sk-plan",
        enabled: true,
        status: "ready",
        context: {
          region: "cn",
          accessToken: "sk-plan",
          sessionAccessToken: "session-access",
          refreshToken: "session-refresh",
          deviceId: "device-1",
          appId: "10300",
          sessionExpiresAt: now + 30 * 60 * 1000,
        },
        createdAt: now,
        updatedAt: now,
      },
    ],
    models: [],
    metadata: { provider: "stepfun" },
    createdAt: now,
    updatedAt: now,
  }
}

describe("StepCode provider registration", () => {
  test("is an OAuth provider with its own protocol and region selector", () => {
    expect(isOAuthProviderId("stepfun")).toBe(true)
    expect(PROVIDER_PROTOCOL_MAP.stepfun).toBe("stepfun-native")
    expect(getOAuthStrategy("stepfun")?.flowType).toBe("device")
    const descriptor = getOAuthProviderDescriptor("stepfun")
    expect(descriptor.authMode).toBe("oauth")
    expect(descriptor.features).toContain("device_flow")
    const region = descriptor.accountFields.find((f) => f.key === "region")
    expect(region?.type).toBe("select")
    expect(region?.options?.map((o) => o.value)).toEqual(["cn", "global"])
  })

  test("region aliases normalise and the host resolves the region", () => {
    expect(normalizeStepfunRegion("ai")).toBe("global")
    expect(normalizeStepfunRegion("OVERSEAS")).toBe("global")
    expect(normalizeStepfunRegion("mainland")).toBe("cn")
    expect(normalizeStepfunRegion(undefined)).toBe("cn")
    const base = createConnection()
    expect(
      resolveStepfunRegion({
        ...base,
        baseUrl: "https://api.stepfun.ai/step_plan/v1",
        credentials: [
          {
            ...base.credentials.at(0)!,
            context: {},
          },
        ],
      }),
    ).toBe("global")
  })
})

describe("Step Plan model discovery", () => {
  test.each(["cn", "global"] as const)(
    "routes the official Step 5 model when %s discovery is unavailable",
    async (region) => {
      const connection = createOAuthConnection("stepfun", "StepCode")
      applyStepfunOAuthBundle(connection, { region, apiKey: "sk-plan" })
      const credential = connection.credentials[0]!
      const requests: Array<{
        url: string
        body: unknown
        headers: Record<string, string>
      }> = []
      globalThis.fetch = ((input, init) => {
        const url = String(input)
        if (url.endsWith("/models"))
          return Promise.resolve(jsonResponse({}, 503))
        const headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value
        })
        const raw = init?.body
        const text =
          typeof raw === "string" ? raw
          : raw instanceof Uint8Array ? new TextDecoder().decode(raw)
          : ""
        requests.push({
          url,
          body: JSON.parse(text),
          headers,
        })
        return Promise.resolve(
          jsonResponse({
            id: "step-response",
            model: "step-5",
            choices: [{ message: { role: "assistant", content: "OK" } }],
          }),
        )
      }) as typeof fetch

      connection.models = await discoverStepfunModels(connection)
      expect(connection.models.map((entry) => entry.publicId)).toContain(
        "step-5-preview",
      )
      const [target] = buildRouteTargets({
        connections: [connection],
        publicModelId: "step-5",
        endpoint: "chat",
      })
      expect(target).toMatchObject({
        upstreamModelId: "step-5",
        endpoint: "chat",
      })
      const messages = [{ role: "user" as const, content: "Reply OK" }]
      const result = await stepfunNativeAdapter.createChatCompletions!({
        target,
        connection,
        credential,
        payload: { model: "step-5", messages },
      })
      expect(result.response).toMatchObject({ model: "step-5" })
      expect(requests).toHaveLength(1)
      const [request] = requests
      expect(request?.url).toBe(`${stepfunApiBaseUrl(region)}/chat/completions`)
      expect(request?.body).toEqual({ model: "step-5", messages })
      // StepCode 桌面端身份头 + 队列 id：活动赠额只认桌面端计费域。
      expect(request?.headers.authorization).toBe("Bearer sk-plan")
      expect(request?.headers["x-step-client"]).toBe("stepcode-desktop")
      expect(request?.headers["x-step-client-version"]).toBe("1.0.2")
      expect(request?.headers["x-session-id"]).toMatch(/^[0-9a-f-]{36}$/u)
      expect(request?.headers["x-stepcode-queue-id"]).toMatch(
        /^[0-9a-f-]{36}$/u,
      )
    },
  )

  test.each(["cn", "global"] as const)(
    "waits out the /stepcode/v1/queue admission before resending (%s)",
    async (region) => {
      const connection = createOAuthConnection("stepfun", "StepCode")
      applyStepfunOAuthBundle(connection, { region, apiKey: "sk-plan" })
      const credential = connection.credentials[0]!
      const calls: Array<{ url: string; method?: string }> = []
      let chats = 0
      globalThis.fetch = ((input, init) => {
        const url = String(input)
        calls.push({ url, method: init?.method ?? "GET" })
        if (url.endsWith("/chat/completions")) {
          chats += 1
          if (chats === 1) {
            return Promise.resolve(
              new Response("{}", {
                status: 429,
                headers: {
                  "x-stepcode-queue-state": "waiting",
                  "retry-after-ms": "1",
                },
              }),
            )
          }
          return Promise.resolve(
            jsonResponse({
              id: "step-response",
              model: "step-5",
              choices: [{ message: { role: "assistant", content: "OK" } }],
            }),
          )
        }
        return Promise.resolve(jsonResponse({ state: "ready" }))
      }) as typeof fetch

      connection.models = [
        {
          publicId: "step-5",
          upstreamId: "step-5",
          name: "step-5",
          vendor: "stepfun",
          endpoints: ["chat"],
          enabled: true,
          pickerEnabled: true,
        },
      ]
      const [target] = buildRouteTargets({
        connections: [connection],
        publicModelId: "step-5",
        endpoint: "chat",
      })
      const result = await stepfunNativeAdapter.createChatCompletions!({
        target,
        connection,
        credential,
        payload: {
          model: "step-5",
          messages: [{ role: "user", content: "hi" }],
        },
      })

      expect(result.response).toMatchObject({ model: "step-5" })
      const origin = new URL(stepfunApiBaseUrl(region)).origin
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        `POST ${origin}/step_plan/v1/chat/completions`,
        `GET ${origin}/stepcode/v1/queue`,
        `POST ${origin}/step_plan/v1/chat/completions`,
      ])
    },
  )

  test("a closed queue surfaces as an upstream failure", async () => {
    const connection = createOAuthConnection("stepfun", "StepCode")
    applyStepfunOAuthBundle(connection, { region: "cn", apiKey: "sk-plan" })
    const credential = connection.credentials[0]!
    globalThis.fetch = ((input) => {
      const url = String(input)
      if (url.endsWith("/chat/completions")) {
        return Promise.resolve(
          new Response("{}", {
            status: 429,
            headers: {
              "x-stepcode-queue-state": "closed",
              "x-stepcode-queue-reason": "queue_full",
            },
          }),
        )
      }
      return Promise.resolve(jsonResponse({}))
    }) as typeof fetch

    connection.models = [
      {
        publicId: "step-5",
        upstreamId: "step-5",
        name: "step-5",
        vendor: "stepfun",
        endpoints: ["chat"],
        enabled: true,
        pickerEnabled: true,
      },
    ]
    const [target] = buildRouteTargets({
      connections: [connection],
      publicModelId: "step-5",
      endpoint: "chat",
    })
    const failure = await stepfunNativeAdapter.createChatCompletions!({
      target,
      connection,
      credential,
      payload: {
        model: "step-5",
        messages: [{ role: "user", content: "hi" }],
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(HTTPError)
    expect((failure as HTTPError).response.status).toBe(410)
    expect((failure as HTTPError).responseBody).toContain("queue_full")
  })
})

describe("StepCode browser login", () => {
  test("start posts the profile and opens the region's authorize page", async () => {
    const calls: Array<{
      url: string
      headers: Record<string, string>
      body: unknown
    }> = []
    globalThis.fetch = ((
      input: string | URL | Request,
      init?: { headers?: Record<string, string>; body?: string },
    ) => {
      calls.push({
        url: String(input),
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : undefined,
      })
      return Promise.resolve(
        jsonResponse({
          flow_id: "flow-1",
          poll_interval_sec: 2,
          expires_at: Math.floor(Date.now() / 1000) + 600,
        }),
      )
    }) as unknown as typeof fetch

    const init = await startStepfunLogin("global")

    expect(calls[0]?.url).toBe(
      "https://platform.stepfun.ai/api/stdhttp/v1/cli-login/init",
    )
    expect(calls[0]?.headers.authorization).toMatch(/^Bearer [0-9a-f]{64}$/)
    expect(calls[0]?.body).toMatchObject({
      profile: "step_plan_oversea",
      origin: "https://platform.stepfun.ai",
      client: { name: "stepcode" },
    })
    expect(init.authorizeUrl).toBe(
      "https://platform.stepfun.ai/cli-login-remote?flow_id=flow-1",
    )
  })

  test("poll returns the API key and the dashboard session", async () => {
    const calls: string[] = []
    globalThis.fetch = ((input: string | URL | Request) => {
      calls.push(String(input))
      return Promise.resolve(
        jsonResponse({
          state: "ready",
          uid: "412826122852032512",
          credential: {
            api_key: "sk-plan",
            login: {
              access_token: "session-access",
              refresh_token: "session-refresh",
              device_id: "device-1",
              app_id: "10300",
              expires_in: 1800,
            },
          },
        }),
      )
    }) as unknown as typeof fetch

    const result = await pollStepfunLogin({
      region: "cn",
      flowId: "flow-1",
      pollToken: "poll-token",
    })

    expect(calls[0]).toBe(
      "https://platform.stepfun.com/api/stdhttp/v1/cli-login/poll/flow-1",
    )
    expect(result.state).toBe("ready")
    if (result.state !== "ready") throw new Error("expected ready")
    expect(result.bundle.apiKey).toBe("sk-plan")
    expect(result.bundle.uid).toBe("412826122852032512")
    expect(result.bundle.session).toMatchObject({
      accessToken: "session-access",
      refreshToken: "session-refresh",
      deviceId: "device-1",
      appId: "10300",
    })
  })

  test("applying the bundle keeps the API key and the web session apart", () => {
    const connection = createOAuthConnection("stepfun", "StepCode")
    applyStepfunOAuthBundle(connection, {
      region: "global",
      apiKey: "sk-plan",
      uid: "42",
      session: {
        accessToken: "session-access",
        refreshToken: "session-refresh",
        deviceId: "device-1",
        appId: "10300",
        sessionExpiresAt: Date.now() + 1800_000,
      },
    })

    const credential = connection.credentials[0]
    expect(credential?.value).toBe("sk-plan")
    expect(credential.authMode).toBe("bearer")
    expect(credential.context?.apiKey).toBe("sk-plan")
    expect(credential.context?.accessToken).toBe("sk-plan")
    expect(credential.context?.sessionAccessToken).toBe("session-access")
    expect(credential.context?.refreshToken).toBe("session-refresh")
    expect(credential.context?.region).toBe("global")
    expect(connection.baseUrl).toBe(stepfunApiBaseUrl("global"))
    expect(readStepfunSession(connection)?.appId).toBe("10300")
  })
})

describe("StepCode account session refresh", () => {
  test("refreshes the web session with the composite Oasis cookie", async () => {
    const connection = createConnection()
    const session: StepfunLoginSession = {
      accessToken: "session-access",
      refreshToken: "session-refresh",
      deviceId: "device-1",
      appId: "10300",
      sessionExpiresAt: Date.now() + 60_000,
    }
    let seenHeaders: Record<string, string> = {}
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: { headers?: Record<string, string> },
    ) => {
      seenHeaders = init?.headers ?? {}
      return Promise.resolve(
        jsonResponse({
          accessToken: { raw: "session-access-2", mode: 2, duration: 1800 },
          refreshToken: { raw: "session-refresh-2" },
        }),
      )
    }) as unknown as typeof fetch

    const next = await refreshStepfunSession(connection, session)

    expect(seenHeaders.cookie).toBe(
      "Oasis-Token=session-access...session-refresh",
    )
    expect(seenHeaders["Oasis-appID"]).toBe("10300")
    expect(seenHeaders["Oasis-Webid"]).toBe("device-1")
    expect(next.accessToken).toBe("session-access-2")
    expect(next.refreshToken).toBe("session-refresh-2")
    expect(readStepfunSession(connection)?.accessToken).toBe("session-access-2")
    expect(connection.credentials.at(0)?.context?.accessToken).toBe("sk-plan")
  })
})
