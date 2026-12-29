import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"

import { listTestAccounts as listAccounts } from "./helpers/set-accounts"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { server } from "~/server"

import {
  adminRequest,
  clearAdminAuth,
  clearAdminPasswordConfig,
  setupAdminAuth,
} from "./admin-test-utils"
import { setTestAccounts } from "./helpers/set-accounts"

type UsageMetrics = {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  inputTokens: number
  cacheHitRate: number | null
}

type UsageSummaryResponse = {
  totals: UsageMetrics
  byModel: Record<string, UsageMetrics>
  byAccount: Record<
    string,
    UsageMetrics & {
      label: string
      models: Record<string, UsageMetrics>
    }
  >
  timeSeries: Array<
    UsageMetrics & {
      date: string
      models: Record<string, UsageMetrics>
    }
  >
}

const originalAccounts = listAccounts()
const originalApiKey = state.legacyApiKey
const originalAdminPassword = state.adminPassword
const originalUsers = state.users
beforeEach(() => {
  statsStore.clearUsageStatsForTest()
  setTestAccounts([
    {
      id: "account-1",
      label: "default",
      provider: "copilot",
      credentials: { githubToken: "gh-test-token-1" },
      runtimeState: { copilotToken: "copilot-token-1" },
      enabled: true,
      priority: 0,
      isExhausted: false,
      createdAt: Date.now(),
    },
    {
      id: "account-2",
      label: "edu",
      provider: "copilot",
      credentials: { githubToken: "gh-test-token-2" },
      runtimeState: { copilotToken: "copilot-token-2" },
      enabled: true,
      priority: 1,
      isExhausted: false,
      createdAt: Date.now(),
    },
  ])
  state.legacyApiKey = undefined
  state.adminPassword = undefined
  state.users = []
  clearAdminPasswordConfig()
  setupAdminAuth()
})

afterEach(() => {
  statsStore.clearUsageStatsForTest()
  setTestAccounts(originalAccounts)
  state.legacyApiKey = originalApiKey
  state.adminPassword = originalAdminPassword
  state.users = originalUsers
  clearAdminAuth()
  clearAdminPasswordConfig()
})

test("GET /admin/api/usage/summary returns per-model request counts and time series token breakdown", async () => {
  const dayOne = new Date("2026-03-10T08:00:00.000Z").getTime()
  const dayTwo = new Date("2026-03-11T08:00:00.000Z").getTime()

  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-1",
    model: "claude-sonnet-4.6",
    promptTokens: 1000,
    completionTokens: 400,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    totalTokens: 1600,
    cost: 1.2,
    timestamp: dayOne,
  })
  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-2",
    model: "gpt-5.4",
    promptTokens: 500,
    completionTokens: 300,
    cacheReadTokens: 0,
    cacheWriteTokens: 100,
    totalTokens: 900,
    cost: 0.8,
    timestamp: dayOne + 1,
  })
  statsStore.recordUsage({
    date: "2026-03-11",
    accountId: "account-1",
    model: "claude-sonnet-4.6",
    promptTokens: 800,
    completionTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1000,
    cost: 0.6,
    timestamp: dayTwo,
  })
  statsStore.recordUsage({
    date: "2026-03-11",
    accountId: "account-2",
    model: "claude-sonnet-4.6",
    promptTokens: 200,
    completionTokens: 100,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    totalTokens: 350,
    cost: 0.3,
    timestamp: dayTwo + 1,
  })

  const response = await server.fetch(
    adminRequest(
      "http://localhost/admin/api/usage/summary?startDate=2026-03-10&endDate=2026-03-11",
    ),
  )

  expect(response.status).toBe(200)
  const body = (await response.json()) as UsageSummaryResponse

  expect(body.totals).toMatchObject({
    requests: 4,
    promptTokens: 2500,
    completionTokens: 1000,
    cacheReadTokens: 250,
    cacheWriteTokens: 100,
    totalTokens: 3850,
    cost: 2.9,
    inputTokens: 2750,
    cacheHitRate: 250 / 2750,
  })

  expect(body.byModel["claude-sonnet-4.6"]).toMatchObject({
    requests: 3,
    promptTokens: 2000,
    completionTokens: 700,
    cacheReadTokens: 250,
    totalTokens: 2950,
    inputTokens: 2250,
    cacheHitRate: 250 / 2250,
  })
  expect(body.byModel["claude-sonnet-4.6"].cost).toBeCloseTo(2.1, 10)
  expect(body.byModel["gpt-5.4"]).toMatchObject({
    requests: 1,
    promptTokens: 500,
    completionTokens: 300,
    cacheWriteTokens: 100,
    totalTokens: 900,
    cost: 0.8,
  })

  expect(body.byAccount["account-1"]).toMatchObject({
    label: "default",
    requests: 2,
    totalTokens: 2600,
  })
  expect(body.byAccount["account-1"].models["claude-sonnet-4.6"]).toMatchObject(
    {
      requests: 2,
      totalTokens: 2600,
      inputTokens: 2000,
      cacheHitRate: 0.1,
    },
  )
  expect(body.byAccount["account-2"].models["gpt-5.4"]).toMatchObject({
    requests: 1,
    totalTokens: 900,
  })

  expect(body.timeSeries).toHaveLength(2)
  expect(body.timeSeries[0]).toMatchObject({
    date: "2026-03-11",
    requests: 2,
    totalTokens: 1350,
  })
  expect(body.timeSeries[0].models["claude-sonnet-4.6"]).toMatchObject({
    requests: 2,
    totalTokens: 1350,
  })
  expect(body.timeSeries[1]).toMatchObject({
    date: "2026-03-10",
    requests: 2,
    totalTokens: 2500,
  })
  expect(body.timeSeries[1].models["gpt-5.4"]).toMatchObject({
    requests: 1,
    totalTokens: 900,
    inputTokens: 500,
    cacheHitRate: 0,
  })
})

test("uncounted cache stays in the token totals but out of the hit rate", async () => {
  const timestamp = new Date("2026-03-10T08:00:00.000Z").getTime()
  // Counted: 1000 prompt + 500 cache read = 1500 input, one third hit.
  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-1",
    model: "glm-5.2",
    promptTokens: 1000,
    completionTokens: 100,
    cacheReadTokens: 500,
    cacheWriteTokens: 0,
    totalTokens: 1600,
    cost: 0,
    timestamp,
  })
  // Trae said nothing about its cache: its 3000 prompt tokens are not a miss.
  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-1",
    model: "glm-5.2",
    promptTokens: 3000,
    completionTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheUnknown: true,
    totalTokens: 3100,
    cost: 0,
    timestamp: timestamp + 1,
  })

  const response = await server.fetch(
    adminRequest(
      "http://localhost/admin/api/usage/summary?startDate=2026-03-10&endDate=2026-03-10",
    ),
  )
  expect(response.status).toBe(200)
  const body = (await response.json()) as UsageSummaryResponse

  expect(body.totals).toMatchObject({
    promptTokens: 4000,
    cacheReadTokens: 500,
    cacheUnknownPromptTokens: 3000,
    inputTokens: 4500,
    cacheHitRate: 500 / 1500,
  })
  expect(body.byModel["glm-5.2"].cacheHitRate).toBe(500 / 1500)
})

test("GET /admin/api/usage/summary returns null cacheHitRate when no input tokens", async () => {
  const timestamp = new Date("2026-03-10T08:00:00.000Z").getTime()

  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-1",
    model: "gpt-5.4",
    promptTokens: 0,
    completionTokens: 120,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 120,
    cost: 0.1,
    timestamp,
  })

  const response = await server.fetch(
    adminRequest(
      "http://localhost/admin/api/usage/summary?startDate=2026-03-10&endDate=2026-03-10",
    ),
  )

  expect(response.status).toBe(200)
  const body = (await response.json()) as UsageSummaryResponse

  expect(body.totals.cacheHitRate).toBeNull()
  expect(body.totals.inputTokens).toBe(0)
  expect(body.byModel["gpt-5.4"].cacheHitRate).toBeNull()
})

test("GET /admin/api/usage/summary keeps swe-1-6 and swe-1-6-fast separate", async () => {
  const timestamp = new Date("2026-06-27T08:00:00.000Z").getTime()

  statsStore.recordUsage({
    date: "2026-06-27",
    accountId: "account-1",
    model: "swe-1-6",
    promptTokens: 5000,
    completionTokens: 200,
    totalTokens: 5200,
    cost: 0.5,
    timestamp,
  })
  statsStore.recordUsage({
    date: "2026-06-27",
    accountId: "account-1",
    model: "swe-1-6-fast",
    promptTokens: 100,
    completionTokens: 10,
    totalTokens: 110,
    cost: 0.01,
    timestamp: timestamp + 1,
  })

  const response = await server.fetch(
    adminRequest(
      "http://localhost/admin/api/usage/summary?startDate=2026-06-27&endDate=2026-06-27",
    ),
  )

  expect(response.status).toBe(200)
  const body = (await response.json()) as UsageSummaryResponse

  expect(body.byModel["swe-1-6"]).toMatchObject({
    requests: 1,
    promptTokens: 5000,
    completionTokens: 200,
    totalTokens: 5200,
  })
  expect(body.byModel["swe-1-6-fast"]).toMatchObject({
    requests: 1,
    promptTokens: 100,
    completionTokens: 10,
    totalTokens: 110,
  })
})

test("GET /admin/api/usage/summary rejects invalid month and dates with 400", async () => {
  for (const query of [
    "month=2026-13",
    "month=2026-00",
    "startDate=2026-13-01&endDate=2026-13-02",
    "startDate=2026-02-30&endDate=2026-03-01",
    "startDate=not-a-date&endDate=2026-03-01",
  ]) {
    const response = await server.fetch(
      adminRequest(`http://localhost/admin/api/usage/summary?${query}`),
    )
    expect(response.status).toBe(400)
  }
})

test("GET /admin/api/usage/performance rejects invalid month with 400", async () => {
  const response = await server.fetch(
    adminRequest("http://localhost/admin/api/usage/performance?month=2026-13"),
  )
  expect(response.status).toBe(400)
})

test("GET /admin/api/usage/summary uses one lightweight row scan, caches hits, and invalidates on write", async () => {
  const timestamp = new Date("2026-03-10T08:00:00.000Z").getTime()
  statsStore.recordUsage({
    date: "2026-03-10",
    accountId: "account-1",
    model: "gpt-5.4",
    promptTokens: 200,
    completionTokens: 100,
    totalTokens: 300,
    cost: 0.2,
    timestamp,
  })

  const rawSpy = spyOn(statsStore, "getUsageRawRowsInRange")
  try {
    const url =
      "http://localhost/admin/api/usage/summary?startDate=2026-03-10&endDate=2026-03-10"
    const first = await server.fetch(adminRequest(url))
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as UsageSummaryResponse
    expect(firstBody.totals.requests).toBe(1)
    expect(firstBody.byAccount["account-1"]?.requests).toBe(1)
    expect(firstBody.byAccount["account-2"]?.requests).toBe(0)
    // Single scan (not N+1 per account/user/provider/interval), skipping performance_json.
    expect(rawSpy).toHaveBeenCalledTimes(1)
    expect(rawSpy.mock.calls[0]?.[0]?.includePerformance).toBe(false)

    // Repeat call within TTL reuses cached summary without hitting SQLite.
    const cached = await server.fetch(adminRequest(url))
    expect(cached.status).toBe(200)
    expect(rawSpy).toHaveBeenCalledTimes(1)

    // New usage write bumps usageRevision and invalidates immediately.
    statsStore.recordUsage({
      date: "2026-03-10",
      accountId: "account-2",
      model: "gpt-5.4",
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      cost: 0.1,
      timestamp: timestamp + 1000,
    })
    const refreshed = await server.fetch(adminRequest(url))
    expect(refreshed.status).toBe(200)
    const refreshedBody = (await refreshed.json()) as UsageSummaryResponse
    expect(refreshedBody.totals.requests).toBe(2)
    expect(refreshedBody.byAccount["account-2"]?.requests).toBe(1)
    expect(rawSpy).toHaveBeenCalledTimes(2)
  } finally {
    rawSpy.mockRestore()
  }
})

test("GET /admin/api/usage/pricing deduplicates bare models and invalidates after manual updates", async () => {
  const originalModels = state.models
  try {
    state.models = {
      object: "list",
      data: [
        {
          id: "claude-opus-4",
          object: "model",
          name: "claude-opus-4",
          preview: false,
          vendor: "anthropic",
          version: "1",
          model_picker_enabled: true,
          supported_endpoints: ["/v1/messages"],
          capabilities: {
            family: "claude",
            object: "capabilities",
            supports: { streaming: true },
            tokenizer: "unknown",
            type: "chat",
          },
        },
        {
          id: "claude/claude-opus-4",
          object: "model",
          name: "claude-opus-4",
          preview: false,
          vendor: "anthropic",
          version: "1",
          model_picker_enabled: true,
          supported_endpoints: ["/v1/messages"],
          capabilities: {
            family: "claude",
            object: "capabilities",
            supports: { streaming: true },
            tokenizer: "unknown",
            type: "chat",
          },
        },
      ],
    }

    const initial = await server.fetch(
      adminRequest("http://localhost/admin/api/usage/pricing"),
    )
    expect(initial.status).toBe(200)
    const initialBody = (await initial.json()) as {
      pricing: Record<string, { promptPricePer1k: number }>
    }
    expect(initialBody.pricing["claude/claude-opus-4"]).toBeDefined()
    expect(initialBody.pricing["claude-opus-4"]).toBeUndefined()

    const put = await server.fetch(
      adminRequest("http://localhost/admin/api/usage/pricing/claude-opus-4", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ promptPricePer1k: 0.123 }),
      }),
    )
    expect(put.status).toBe(200)

    // Manual bare price immediately invalidates pricing cache and stays visible.
    const afterPut = await server.fetch(
      adminRequest("http://localhost/admin/api/usage/pricing"),
    )
    const afterPutBody = (await afterPut.json()) as {
      pricing: Record<string, { promptPricePer1k: number }>
      sources: Record<string, string>
    }
    expect(afterPutBody.pricing["claude-opus-4"]?.promptPricePer1k).toBe(0.123)
    expect(afterPutBody.sources["claude-opus-4"]).toBe("manual")

    const del = await server.fetch(
      adminRequest("http://localhost/admin/api/usage/pricing/claude-opus-4", {
        method: "DELETE",
      }),
    )
    expect(del.status).toBe(200)
    const afterDel = await server.fetch(
      adminRequest("http://localhost/admin/api/usage/pricing"),
    )
    const afterDelBody = (await afterDel.json()) as {
      pricing: Record<string, { promptPricePer1k: number }>
    }
    expect(afterDelBody.pricing["claude-opus-4"]).toBeUndefined()
  } finally {
    state.models = originalModels
  }
})
