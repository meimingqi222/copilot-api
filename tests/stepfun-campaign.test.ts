import { afterEach, describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"
import { quotaAvailability } from "~/lib/quota/allowance"
import { fetchStepfunQuota } from "~/lib/quota/fetchers/stepfun"
import {
  claimStepfunCampaign,
  readStepfunCampaignState,
  StepfunCampaignError,
  previewStepfunCampaign,
} from "~/services/stepfun/campaign"
import { stepfunApiBaseUrl } from "~/services/oauth/stepfun"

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
    id: "stepfun-campaign-test",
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

interface SeenCall {
  method: string
  headers: Record<string, string>
}

function mockDashboard(responses: Record<string, unknown>): {
  calls: Array<SeenCall>
} {
  const calls: Array<SeenCall> = []
  globalThis.fetch = ((
    input: string | URL | Request,
    init?: { headers?: Record<string, string> },
  ) => {
    const url = String(input)
    const method = url.split("/").pop() ?? ""
    calls.push({ method, headers: init?.headers ?? {} })
    const body = responses[method]
    if (body === undefined) {
      return Promise.resolve(
        jsonResponse({ status: 2, desc: "unexpected" }, 404),
      )
    }
    return Promise.resolve(jsonResponse(body))
  }) as unknown as typeof fetch
  return { calls }
}

describe("StepCode activity campaign", () => {
  test("preview reads campaigns and grants with the composite session token", async () => {
    const connection = createConnection()
    const { calls } = mockDashboard({
      GetCreditCampaigns: {
        status: 1,
        desc: "ok",
        has_available_activity: true,
        activities: [
          {
            series_code: "2026-1206",
            activity_type: 1,
            state: 1,
            wait_reason: 0,
            verify_url: "",
            ineligible_reason: 0,
            page_templates: [{ page_type: 1, page_template_id: "cpt_abc" }],
          },
        ],
      },
      ListMyCreditGrants: {
        status: 1,
        desc: "ok",
        server_time: "1796306632",
        total: {
          credit_total: "200000000",
          credit_used: "106483628",
          credit_residual: "93516372",
        },
        grants: [
          {
            series_code: "2026-1206",
            name: "第二波奖励",
            status: 2,
            credit_total: "200000000",
            credit_used: "106483628",
            credit_residual: "93516372",
            expire_at: "1796313599",
            usable_now: true,
            next_usable_at: "0",
            usage_rule_desc: "工作日 00:00-23:59、周末 00:00-23:59 可用",
          },
        ],
      },
    })

    const state = await previewStepfunCampaign(connection)

    expect(state.hasAvailableActivity).toBe(true)
    expect(state.activities?.[0]?.seriesCode).toBe("2026-1206")
    expect(state.grants?.[0]?.name).toBe("第二波奖励")
    expect(readStepfunCampaignState(connection).total?.creditResidual).toBe(
      93516372,
    )
    const campaignCall = calls.find(
      (call) => call.method === "GetCreditCampaigns",
    )
    expect(campaignCall?.headers["Oasis-Token"]).toBe(
      "session-access...session-refresh",
    )
    expect(campaignCall?.headers.cookie).toBe(
      "Oasis-Token=session-access...session-refresh",
    )
    expect(campaignCall?.headers["Oasis-appID"]).toBe("10300")
    expect(campaignCall?.headers["Oasis-Webid"]).toBe("device-1")
  })

  test("claim records the grant and schedules the next check", async () => {
    const connection = createConnection()
    const before = Date.now()
    mockDashboard({
      GetCreditCampaigns: {
        status: 1,
        has_available_activity: true,
        activities: [{ series_code: "2026-1206", state: 1 }],
      },
      ListMyCreditGrants: {
        status: 1,
        total: {
          credit_total: "200",
          credit_used: "0",
          credit_residual: "200",
        },
        grants: [
          {
            series_code: "2026-1206",
            name: "第二波奖励",
            credit_total: "200",
            credit_used: "0",
            credit_residual: "200",
            expire_at: "1796400000",
            usable_now: true,
          },
        ],
      },
      ClaimCreditCampaign: {
        status: 1,
        activity: { series_code: "2026-1206", state: 2 },
        grant: {
          series_code: "2026-1206",
          name: "每日奖励",
          credit_total: "100",
          credit_used: "0",
          credit_residual: "100",
          expire_at: "1796400000",
          usable_now: true,
        },
        retry_after: "3600",
      },
    })

    const result = await claimStepfunCampaign(connection)

    expect(result.claim?.claimed).toBe(true)
    expect(result.claim?.grant?.name).toBe("每日奖励")
    expect(result.state.hasAvailableActivity).toBe(false)
    expect(result.state.lastClaim?.name).toBe("每日奖励")
    expect(result.state.nextAttemptAt).toBeGreaterThanOrEqual(before + 3600_000)
  })

  test("an upstream rejection keeps the error and retry time on the connection", async () => {
    const connection = createConnection()
    mockDashboard({
      GetCreditCampaigns: {
        status: 1,
        has_available_activity: true,
        activities: [{ series_code: "2026-1206", state: 1 }],
      },
      ListMyCreditGrants: {
        status: 1,
        grants: [],
      },
      ClaimCreditCampaign: {
        status: 2,
        desc: "activity already claimed",
      },
    })

    await expect(claimStepfunCampaign(connection)).rejects.toBeInstanceOf(
      StepfunCampaignError,
    )
    const state = readStepfunCampaignState(connection)
    expect(state.lastError).toContain("activity already claimed")
    expect(state.nextAttemptAt).toBeGreaterThan(Date.now())
  })
})

describe("StepCode quota snapshot", () => {
  test("maps activity and subscription credits as separate windows", async () => {
    const connection = createConnection()
    const activityExpiry = Math.floor(Date.now() / 1000) + 86_400
    mockDashboard({
      GetStepPlanStatus: {
        status: 1,
        subscription: {
          name: "Plus",
          expired_at: "1796358768",
          auto_renew: false,
        },
        plan_definition: {
          support_models: ["step-3.7-flash", "step-3.5-flash"],
        },
      },
      QueryStepPlanRateLimit: {
        status: 1,
        five_hour_usage_left_rate: 0.75,
        five_hour_usage_reset_time: "1796300000",
        weekly_usage_left_rate: 0.5,
        weekly_usage_reset_time: "1796400000",
        plan_credit_rate_limit: {
          credit_buckets: [
            {
              type: 1,
              credit_total: "1000",
              credit_residual: "0",
              expire_at: "1796450000",
              next_reset_at: "0",
            },
          ],
        },
      },
      ListMyCreditGrants: {
        status: 1,
        total: {
          credit_total: "200",
          credit_used: "50",
          credit_residual: "150",
        },
        grants: [
          {
            name: "活动奖励",
            credit_total: "200",
            credit_used: "50",
            credit_residual: "150",
            expire_at: String(activityExpiry),
            usable_now: true,
          },
        ],
      },
      QueryAccountBalance: {
        balance: "-24",
        cost_month: "0",
        cost_yesterday: "0",
      },
    })

    const snapshot = await fetchStepfunQuota(connection)
    const windows = Object.fromEntries(
      (snapshot.allowance?.windows ?? []).map((window) => [window.id, window]),
    )

    expect(snapshot.allowance?.state).toBe("known")
    expect(windows["five-hour"]?.used).toBeCloseTo(0.25)
    expect(windows["weekly"]?.used).toBeCloseTo(0.5)
    // 官方 UI 分开显示：活动额度标「优先」，订阅额度单独一行。桌面端
    // 通道下可用赠额就是优先计费池，订阅额度旁列。
    expect(windows["stepfun-activity"]).toMatchObject({
      remaining: 150,
      total: 200,
      unit: "credits",
      priority: true,
    })
    expect(windows["stepfun-activity"]?.aside).toBeFalsy()
    expect(windows["stepfun-activity"]?.used).toBeCloseTo(0.25)
    expect(windows["stepfun-activity"]?.expiresAtMs).toBe(activityExpiry * 1000)
    expect(windows["stepfun-subscription"]).toMatchObject({
      remaining: 0,
      total: 1000,
      unit: "credits",
      aside: true,
    })
    expect(windows["stepfun-subscription"]?.used).toBe(1)
    expect(windows["stepfun-subscription"]?.priority).toBeUndefined()
    expect(windows["stepfun-topup"]).toBeUndefined()
    // 可用赠额是优先计费池：订阅桶耗尽也不挡路由。
    expect(quotaAvailability(snapshot, "step-3.5-flash")).toBe("available")
    expect(
      (snapshot.details?.stepfun as Record<string, unknown>)?.planName,
    ).toBe("Plus")
    expect(
      (snapshot.details?.stepfun as Record<string, unknown>)?.balanceCents,
    ).toBe(-24)
  })

  test("usable campaign credits take precedence over a usable subscription", async () => {
    const connection = createConnection()
    const expiry = Math.floor(Date.now() / 1000) + 86_400
    mockDashboard({
      GetStepPlanStatus: { status: 1, subscription: { name: "Plus" } },
      QueryStepPlanRateLimit: {
        status: 1,
        plan_credit_rate_limit: {
          credit_buckets: [
            {
              type: 1,
              credit_total: "1000",
              credit_residual: "750",
              expire_at: String(expiry),
            },
          ],
        },
      },
      ListMyCreditGrants: {
        status: 1,
        grants: [
          {
            name: "活动展示",
            credit_total: "200",
            credit_residual: "150",
            expire_at: String(expiry),
            usable_now: true,
          },
        ],
      },
    })

    const snapshot = await fetchStepfunQuota(connection)
    const windows = Object.fromEntries(
      (snapshot.allowance?.windows ?? []).map((window) => [window.id, window]),
    )

    // 活动赠额标「优先」：可用赠额在时是约束池，订阅额度旁列。
    expect(windows["stepfun-activity"]).toMatchObject({
      remaining: 150,
      priority: true,
    })
    expect(windows["stepfun-activity"]?.aside).toBeFalsy()
    expect(windows["stepfun-subscription"]).toMatchObject({
      remaining: 750,
      aside: true,
    })
    expect(quotaAvailability(snapshot, "step-3.5-flash")).toBe("available")
  })

  test("usable campaign credits alone make Step Plan available", async () => {
    const connection = createConnection()
    const expiry = Math.floor(Date.now() / 1000) + 86_400
    mockDashboard({
      GetStepPlanStatus: { status: 1 },
      QueryStepPlanRateLimit: { status: 1 },
      ListMyCreditGrants: {
        status: 1,
        grants: [
          {
            name: "活动奖励",
            credit_total: "200",
            credit_residual: "150",
            expire_at: String(expiry),
            usable_now: true,
          },
        ],
      },
    })

    const snapshot = await fetchStepfunQuota(connection)
    const windows = Object.fromEntries(
      (snapshot.allowance?.windows ?? []).map((window) => [window.id, window]),
    )

    expect(snapshot.allowance?.state).toBe("known")
    expect(windows["stepfun-activity"]).toMatchObject({
      remaining: 150,
      total: 200,
      priority: true,
    })
    expect(windows["stepfun-activity"]?.aside).toBeFalsy()
    expect(quotaAvailability(snapshot, "step-3.5-flash")).toBe("available")
  })

  test("not-yet-usable campaign credits stay aside with their start time", async () => {
    const connection = createConnection()
    const expiry = Math.floor(Date.now() / 1000) + 86_400
    const nextUsableAt = Math.floor(Date.now() / 1000) + 3_600
    mockDashboard({
      GetStepPlanStatus: { status: 1 },
      QueryStepPlanRateLimit: { status: 1 },
      ListMyCreditGrants: {
        status: 1,
        grants: [
          {
            name: "活动奖励",
            credit_total: "200",
            credit_residual: "150",
            expire_at: String(expiry),
            usable_now: false,
            next_usable_at: String(nextUsableAt),
          },
        ],
      },
    })

    const snapshot = await fetchStepfunQuota(connection)
    const windows = Object.fromEntries(
      (snapshot.allowance?.windows ?? []).map((window) => [window.id, window]),
    )

    expect(snapshot.allowance?.state).toBe("not-included")
    expect(windows["stepfun-activity"]).toMatchObject({
      remaining: 150,
      total: 200,
      aside: true,
      resetsAtMs: nextUsableAt * 1000,
    })
    expect(quotaAvailability(snapshot, "step-3.5-flash")).toBe("exhausted")
  })
})
