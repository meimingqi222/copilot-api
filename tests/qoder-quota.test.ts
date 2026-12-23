/**
 * Qoder 配额拉取测试。
 *
 * 端点 `GET https://openapi.qoder.sh/sash/api/v2/me/usage`，用**设备 token**
 * 直接 Bearer（不是 chat 的 job token）。401/403 时惰性轮换设备 token 重试一次；
 * 设备 token 只服务账号页，轮换失败绝不能把连接标成 auth_error。
 */
import { afterEach, describe, expect, mock, test } from "bun:test"

import {
  __resetProviderConnectionsForTest,
  createConnection,
  getConnectionQuotaState,
} from "~/lib/provider-connections"
import type { ProviderConnection } from "~/lib/provider-connections/types"
import { applyOAuthQuotaSnapshot } from "~/lib/quota"
import { parseQoderQuota } from "~/lib/quota/fetchers/qoder"
import { fetchQoderQuota } from "~/lib/quota/fetchers/qoder"
import { cancelAllOAuthRefreshTimers } from "~/services/oauth/refresh-scheduler"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  cancelAllOAuthRefreshTimers()
  __resetProviderConnectionsForTest()
})

function makeConnection(): ProviderConnection {
  const now = Date.now()
  return {
    id: "qoder-quota",
    name: "Qoder",
    protocol: "qoder-native",
    baseUrl: "https://api3.qoder.sh",
    enabled: true,
    priority: 0,
    credentials: [
      {
        id: "cred",
        authMode: "bearer",
        value: "jt-1",
        enabled: true,
        status: "ready",
        context: {
          deviceToken: "dt-1",
          deviceRefreshToken: "drt-1",
          uid: "uid-1",
          machineId: "machine-1",
        },
        createdAt: now,
      },
    ],
    models: [],
    createdAt: now,
  } as ProviderConnection
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

const USAGE = {
  displayMode: "qoder",
  qoderUsage: {
    userType: "Pro",
    userQuota: { total: 2000, used: 500, name: "Credits", unit: "credits" },
    addOnQuota: { cap: 100, remaining: 100, name: "Top-up" },
    dedicatedResourcePackages: [
      { total: 50, used: 60, name: "Team pack", unit: "credits" },
    ],
  },
}

describe("parseQoderQuota", () => {
  test("merges spend-in-turn pools, sets aside individual and dedicated pools, and uses Qoder's used/total display", () => {
    const parsed = parseQoderQuota(USAGE)
    expect(parsed?.displayMode).toBe("qoder")
    expect(parsed?.plan).toBe("Pro")
    const windows = parsed!.windows
    expect(windows.map((w) => w.name)).toEqual([
      "Total credits",
      "Credits",
      "Top-up",
      "Team pack",
    ])
    // userQuota + addOnQuota 合计 500 / 2100；专属包不计入 Total credits。
    expect(windows[0]).toMatchObject({
      id: "total",
      used: 500,
      total: 2100,
      remaining: 1600,
      unit: "credits",
      display: "500 / 2100 credits",
    })
    expect(windows[0]?.aside).toBeUndefined()
    expect(windows[0]?.usedPercent).toBeCloseTo((500 / 2100) * 100, 6)
    expect(windows[1]).toMatchObject({
      id: "credits",
      used: 500,
      total: 2000,
      unit: "credits",
      display: "500 / 2000 credits",
      aside: true,
    })
    // cap + remaining 形态：used = cap - remaining = 0；有余额时标记为免费积分。
    expect(windows[2]).toMatchObject({
      id: "addon",
      used: 0,
      total: 100,
      unit: "credits",
      free: true,
      aside: true,
    })
    // 已用超过总量时夹到 100，不产生负剩余。
    expect(windows[3]).toMatchObject({
      id: "dedicated-0",
      usedPercent: 100,
      aside: true,
    })
  })

  test("dedicated packages take Qoder's title and expiry, with duplicate titles numbered", () => {
    const parsed = parseQoderQuota({
      displayMode: "qoder",
      qoderUsage: {
        userType: "personal_ultra",
        expiresAt: 1795276800000,
        userQuota: { total: 2000, used: 1817, remaining: 183, unit: "credits" },
        dedicatedResourcePackages: [
          {
            name: "act-20261203-307",
            total: 10000,
            used: 0,
            displayLabels: [
              {
                dimension: "title",
                valueI18n: {
                  "zh-CN": "SOTA 专属积分",
                  "en-US": "SOTA Exclusive Credits",
                },
              },
            ],
            expiresAt: 1796659139000,
          },
          {
            name: "act-20261201-170",
            total: 1000,
            used: 10,
            displayLabels: [
              {
                dimension: "title",
                valueI18n: { en_US: "SOTA Exclusive Credits" },
              },
            ],
          },
        ],
      },
    })
    const windows = parsed!.windows
    expect(parsed?.expiresAtMs).toBe(1795276800000)
    // 单个依次扣减池时只保留自身窗口，但套餐到期时间挂在 Credits 上。
    expect(windows[0]).toMatchObject({
      id: "credits",
      name: "Credits",
      resetsAtMs: 1795276800000,
    })
    expect(windows[1]).toMatchObject({
      id: "dedicated-0",
      name: "SOTA Exclusive Credits",
      display: "0 / 10000 credits",
      expiresAtMs: 1796659139000,
      aside: true,
    })
    expect(windows[2]).toMatchObject({
      id: "dedicated-1",
      name: "SOTA Exclusive Credits 2",
      display: "10 / 1000 credits",
      aside: true,
    })
  })

  test("a free account with only 0/0 pools reads as spent", () => {
    const parsed = parseQoderQuota({
      displayMode: "qoder",
      qoderUsage: {
        userType: "personal_standard",
        userQuota: { total: 0, used: 0, remaining: 0 },
        addOnQuota: { total: 0, used: 0, remaining: 0 },
      },
    })
    expect(parsed?.plan).toBe("Free")
    expect(parsed?.windows).toEqual([
      {
        id: "credits",
        name: "Credits",
        used: 0,
        total: 0,
        remaining: 0,
        unit: "credits",
        usedPercent: 100,
        display: "0 credits left",
      },
    ])
  })

  test("enterprise reads shared credits from the quota endpoint and keeps plan-only when absent", () => {
    const planOnly = parseQoderQuota({ displayMode: "enterprise" })
    expect(planOnly).toEqual({
      displayMode: "enterprise",
      plan: "Enterprise",
      windows: [],
    })

    const parsed = parseQoderQuota(
      { displayMode: "enterprise" },
      {
        userId: "uid-1",
        userType: "teams",
        expiresAt: 1790812800,
        userQuota: { total: 0, used: 0, remaining: 0, unit: "credits" },
        orgResourcePackage: {
          cap: 1000,
          used: 45,
          remaining: 955,
          unit: "credits",
        },
      },
    )
    expect(parsed?.plan).toBe("Enterprise")
    expect(parsed?.expiresAtMs).toBe(1790812800000)
    expect(parsed?.windows).toHaveLength(1)
    expect(parsed?.windows[0]).toMatchObject({
      id: "shared",
      used: 45,
      total: 1000,
      display: "45 / 1000 credits",
    })

    const exceeded = parseQoderQuota(
      { displayMode: "enterprise" },
      {
        userQuota: { total: 0, used: 0, remaining: 0 },
        orgResourcePackage: { cap: 1000, used: 1000, remaining: 0 },
        isQuotaExceeded: true,
      },
    )
    expect(exceeded?.windows.map((w) => w.name)).toEqual(["Shared credits"])
    const limitOnly = parseQoderQuota(
      { displayMode: "enterprise" },
      { isQuotaExceeded: true },
    )
    expect(limitOnly?.windows).toEqual([
      {
        id: "usage-limit",
        name: "Usage limit",
        used: 1,
        total: 1,
        remaining: 0,
        unit: "credits",
        usedPercent: 100,
        display: "Quota exceeded",
      },
    ])
  })

  test("drops windows without a usable total", () => {
    const parsed = parseQoderQuota({
      displayMode: "qoder",
      qoderUsage: {
        userQuota: { total: 0, used: 0 },
        addOnQuota: { total: 100 },
        orgResourcePackage: { total: 10, used: 2 },
      },
    })
    expect(parsed?.windows.map((w) => w.name)).toEqual(["Shared credits"])
  })

  test("accepts the snake_case spelling and keeps the Enterprise plan without pools", () => {
    const parsed = parseQoderQuota({
      displayMode: "qoder",
      qoderUsage: { user_quota: { total: 10, used: 10 } },
    })
    expect(parsed?.windows).toHaveLength(1)
    expect(parsed?.windows[0]?.usedPercent).toBe(100)

    expect(parseQoderQuota({ displayMode: "enterprise" })).toEqual({
      displayMode: "enterprise",
      plan: "Enterprise",
      windows: [],
    })
    expect(parseQoderQuota({ displayMode: "unknown" })).toBeUndefined()
    expect(parseQoderQuota(null)).toBeUndefined()
    expect(() => parseQoderQuota({ displayMode: "qoder" })).toThrow(
      /missing quota data/,
    )
  })
})

describe("fetchQoderQuota", () => {
  test("PAT-only usage uses the job token and recovers a refused sign-in once", async () => {
    const connection = makeConnection()
    connection.credentials[0].context = {
      pat: "saved-pat",
      refreshToken: "old-refresh",
    }
    const auth: Array<string | null> = []
    let refreshes = 0
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/refresh")) {
        refreshes++
        return Promise.resolve(
          jsonResponse({ token: "jt-new", refresh_token: "rotated" }),
        )
      }
      const token = new Headers(init?.headers).get("Authorization")
      auth.push(token)
      return Promise.resolve(
        token === "Bearer jt-new" ? jsonResponse(USAGE) : jsonResponse({}, 401),
      )
    }) as typeof fetch
    const snapshot = await fetchQoderQuota(connection)
    expect(auth).toEqual(["Bearer jt-1", "Bearer jt-new"])
    expect(refreshes).toBe(1)
    expect(snapshot.chatTotal).toBe(2100)
  })

  test("PAT usage does not loop when the replacement token is refused too", async () => {
    const connection = makeConnection()
    connection.credentials[0].context = {
      pat: "saved-pat",
      refreshToken: "old-refresh",
    }
    let calls = 0
    globalThis.fetch = ((input: unknown) => {
      calls++
      return Promise.resolve(
        String(input).endsWith("/refresh") ?
          jsonResponse({ token: "jt-new", refresh_token: "rotated" })
        : jsonResponse({}, 403),
      )
    }) as typeof fetch
    await expect(fetchQoderQuota(connection)).rejects.toThrow(/403/)
    expect(calls).toBe(3)
    await expect(fetchQoderQuota(connection)).rejects.toThrow(/403/)
    expect(calls).toBe(4)
  })

  test("canonical credits combine complementary pools without rounding and preserve CN identity", async () => {
    const connection = makeConnection()
    connection.metadata = { provider: "qoder-cn" }
    connection.baseUrl = "https://gateway.qoder.com.cn"
    globalThis.fetch = mock(() =>
      Promise.resolve(
        jsonResponse({
          displayMode: "qoder",
          qoderUsage: {
            userQuota: { total: 100, used: 100 },
            addOnQuota: { total: 1, remaining: 0.01 },
          },
        }),
      ),
    ) as unknown as typeof fetch
    const snapshot = await fetchQoderQuota(connection)
    expect(snapshot.provider).toBe("qoder-cn")
    expect(snapshot.allowance?.state).toBe("known")
    const windows = snapshot.allowance?.windows ?? []
    expect(windows.map((w) => w.id)).toEqual(["total", "credits", "addon"])
    const total = windows.find((w) => w.id === "total")
    expect(total?.aside).toBeUndefined()
    expect(total?.remaining).toBeCloseTo(0.01, 10)
    expect(total?.used).toBeLessThan(1)
    expect(total?.total).toBe(101)
    // 各池保留为 aside，不参与整体耗尽判定。
    expect(windows.find((w) => w.id === "credits")?.aside).toBe(true)
    expect(windows.find((w) => w.id === "addon")?.aside).toBe(true)
  })

  test("asks the usage endpoint with the device token and builds a snapshot", async () => {
    const seen: Array<{ url: string; auth: string }> = []
    globalThis.fetch = mock(
      (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, auth: init.headers.Authorization ?? "" })
        return Promise.resolve(jsonResponse(USAGE))
      },
    ) as unknown as typeof fetch

    const snapshot = await fetchQoderQuota(makeConnection())

    expect(seen[0]?.url).toBe("https://openapi.qoder.sh/sash/api/v2/me/usage")
    // 账号页用设备 token，而不是 chat 的 job token。
    expect(seen[0]?.auth).toBe("Bearer dt-1")
    expect(snapshot.provider).toBe("qoder")
    expect(snapshot.unlimited).toBe(false)
    // 耗尽看依次扣减的 credits 池：userQuota 1500 + Top-up 100 = 1600 / 2100；
    // Team pack 是专属包（aside），不计入总量。
    expect(snapshot.premiumInteractionsRemaining).toBe(76)
    expect(snapshot.premiumInteractionsTotal).toBe(100)
    expect(snapshot.chatRemaining).toBe(1600)
    expect(snapshot.chatTotal).toBe(2100)
    const details = snapshot.details?.qoder as
      | {
          displayMode?: string
          plan?: string
          windows?: Array<{ name?: string; display?: string; aside?: boolean }>
        }
      | undefined
    expect(details?.displayMode).toBe("qoder")
    expect(details?.plan).toBe("Pro")
    expect(details?.windows?.[0]).toMatchObject({
      name: "Total credits",
      display: "500 / 2100 credits",
    })
    expect(details?.windows?.find((w) => w.name === "Team pack")?.aside).toBe(
      true,
    )
  })

  test("refreshes the device token once on 401 and writes it back", async () => {
    const connection = makeConnection()
    const urls: Array<string> = []
    let usageCalls = 0
    globalThis.fetch = mock((url: string) => {
      urls.push(String(url))
      if (String(url).includes("/api/v1/deviceToken/refresh")) {
        return Promise.resolve(
          jsonResponse({ token: "dt-2", refresh_token: "drt-2" }),
        )
      }
      usageCalls += 1
      if (usageCalls === 1) {
        return Promise.resolve(jsonResponse({ message: "expired" }, 401))
      }
      return Promise.resolve(jsonResponse(USAGE))
    }) as unknown as typeof fetch

    const snapshot = await fetchQoderQuota(connection)

    expect(urls[1]).toBe("https://openapi.qoder.sh/api/v1/deviceToken/refresh")
    expect(connection.credentials[0]?.context?.deviceToken).toBe("dt-2")
    expect(connection.credentials[0]?.context?.deviceRefreshToken).toBe("drt-2")
    expect(snapshot.premiumInteractionsRemaining).toBe(76)
  })

  test("keeps the account available when one pack is empty but add-on credits remain", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        jsonResponse({
          displayMode: "qoder",
          qoderUsage: {
            addOnQuota: {
              total: 2600,
              used: 507,
              name: "Add-on credits",
              unit: "credits",
            },
            dedicatedResourcePackages: [
              {
                total: 2000,
                used: 2000,
                name: "act-20261014-129",
                unit: "credits",
              },
            ],
          },
        }),
      ),
    ) as unknown as typeof fetch

    const snapshot = await fetchQoderQuota(makeConnection())
    expect(snapshot.chatRemaining).toBe(2093)
    expect(snapshot.chatTotal).toBe(2600)
    expect(snapshot.premiumInteractionsRemaining).toBe(81)

    __resetProviderConnectionsForTest()
    const connection = await createConnection({
      id: "qoder-addon",
      name: "Qoder",
      protocol: "qoder-native",
      baseUrl: "https://api3.qoder.sh",
      credentials: [{ id: "cred", value: "jt-1", authMode: "bearer" }],
    })
    applyOAuthQuotaSnapshot(connection, snapshot)
    expect(getConnectionQuotaState(connection)).toBe("available")
  })

  test("enterprise reads shared credits from the quota endpoint on the same token", async () => {
    const connection = makeConnection()
    const seen: Array<{ url: string; auth: string }> = []
    globalThis.fetch = mock(
      (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url: String(url), auth: init.headers.Authorization ?? "" })
        if (String(url).endsWith("/sash/api/v2/me/usage")) {
          return Promise.resolve(
            jsonResponse({
              displayMode: "enterprise",
              enterpriseUsage: { detailUrl: "https://example.org/billing" },
            }),
          )
        }
        if (String(url).endsWith("/api/v2/quota/usage")) {
          return Promise.resolve(
            jsonResponse({
              userId: "uid-1",
              userType: "teams",
              expiresAt: 1790812800000,
              userQuota: { total: 0, used: 0, remaining: 0 },
              orgResourcePackage: {
                cap: 1000,
                used: 45,
                remaining: 955,
                unit: "credits",
              },
            }),
          )
        }
        return Promise.resolve(jsonResponse({}, 404))
      },
    ) as unknown as typeof fetch

    const snapshot = await fetchQoderQuota(connection)
    expect(seen.map((s) => s.url)).toEqual([
      "https://openapi.qoder.sh/sash/api/v2/me/usage",
      "https://openapi.qoder.sh/api/v2/quota/usage",
    ])
    expect(seen.every((s) => s.auth === "Bearer dt-1")).toBe(true)
    expect(snapshot.allowance?.state).toBe("known")
    expect(snapshot.allowance?.windows).toEqual([
      expect.objectContaining({ id: "shared", total: 1000, remaining: 955 }),
    ])
    expect(snapshot.chatRemaining).toBe(955)
    expect(snapshot.details?.qoder).toMatchObject({
      displayMode: "enterprise",
      plan: "Enterprise",
      expiresAtMs: 1790812800000,
    })
  })

  test("enterprise ignores another account's quota, keeps the plan, and treats 0/0 as spent", async () => {
    const connection = makeConnection()
    let mode: "foreign" | "failed" = "foreign"
    globalThis.fetch = mock((url: string) => {
      if (String(url).endsWith("/sash/api/v2/me/usage")) {
        return Promise.resolve(jsonResponse({ displayMode: "enterprise" }))
      }
      if (String(url).endsWith("/api/v2/quota/usage")) {
        return Promise.resolve(
          mode === "foreign" ?
            jsonResponse({
              userId: "someone-else",
              orgResourcePackage: { cap: 1000, used: 0 },
            })
          : jsonResponse({ message: "nope" }, 500),
        )
      }
      return Promise.resolve(jsonResponse({}, 404))
    }) as unknown as typeof fetch

    const foreign = await fetchQoderQuota(connection)
    expect(foreign.allowance).toEqual({ state: "unknown", windows: [] })
    expect(foreign.details?.qoder).toMatchObject({ plan: "Enterprise" })

    mode = "failed"
    const failed = await fetchQoderQuota(connection)
    expect(failed.allowance).toEqual({ state: "unknown", windows: [] })
    expect(failed.details?.qoder).toMatchObject({ plan: "Enterprise" })
  })

  test("a free account with 0/0 pools is exhausted instead of an empty card", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        jsonResponse({
          displayMode: "qoder",
          qoderUsage: {
            userType: "personal_standard",
            userQuota: { total: 0, used: 0, remaining: 0 },
            addOnQuota: { total: 0, used: 0, remaining: 0 },
          },
        }),
      ),
    ) as unknown as typeof fetch

    const snapshot = await fetchQoderQuota(makeConnection())
    expect(snapshot.allowance?.state).toBe("known")
    expect(snapshot.allowance?.windows).toEqual([
      expect.objectContaining({ id: "credits", used: 1, remaining: 0 }),
    ])
    expect(snapshot.premiumInteractionsRemaining).toBe(0)
    const details = snapshot.details?.qoder as
      | {
          plan?: string
          windows?: Array<{ display?: string; usedPercent?: number }>
        }
      | undefined
    expect(details?.plan).toBe("Free")
    expect(details?.windows?.[0]).toMatchObject({
      display: "0 credits left",
      usedPercent: 100,
    })
  })

  test("reports an unavailable usage page without touching the chat credential", async () => {
    const connection = makeConnection()
    globalThis.fetch = mock((url: string) => {
      if (String(url).includes("/deviceToken/refresh")) {
        return Promise.resolve(jsonResponse({ message: "refused" }, 401))
      }
      return Promise.resolve(jsonResponse({ message: "expired" }, 401))
    }) as unknown as typeof fetch

    await expect(fetchQoderQuota(connection)).rejects.toThrow(
      /chat still works/,
    )
    // 设备页失败不能把 chat 的凭证标成错误。
    expect(connection.credentials[0]?.status).toBe("ready")
    expect(connection.credentials[0]?.value).toBe("jt-1")
  })

  test("explains when the saved sign-in has no device token", async () => {
    const connection = makeConnection()
    connection.credentials[0]!.context = {}
    await expect(fetchQoderQuota(connection)).rejects.toThrow(/device token/)
  })

  test("surfaces an unknown display mode instead of faking quota", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(jsonResponse({ displayMode: "something-else" })),
    ) as unknown as typeof fetch

    await expect(fetchQoderQuota(makeConnection())).rejects.toThrow(
      /unknown display mode/,
    )
  })
})
