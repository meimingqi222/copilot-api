/**
 * Tests for provider-connection runtime: state CRUD, availability state machine,
 * route-target build + selection, model reference parsing.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"

import {
  __resetProviderConnectionsForTest,
  addModel,
  classifyUpstreamError,
  createConnection,
  DEFAULTS,
  defaultEndpointsForProtocol,
  getConnectionExhaustedAt,
  getConnectionRoutability,
  getCredentialContextNumber,
  getCredentialContextString,
  getProviderConnection,
  isCodexUsageLimitError,
  isCredentialAvailable,
  isProviderProtocol,
  listProviderConnections,
  markCredentialAuthError,
  markCredentialCooldown,
  markCredentialQuotaExhausted,
  parseCodexUsageLimitRetryAfter,
  refreshConnectionAvailability,
  refreshCredentialAvailability,
  resetCredentialStatus,
  setConnectionAuthStatus,
  setConnectionCooldownUntil,
  setConnectionQuotaState,
  setCredentialContextField,
  setCredentialEnabled,
  setCredentialValue,
  type ApiCredential,
  type ProviderConnection,
  updateConnection,
} from "~/lib/provider-connections"
import { applyOAuthQuotaSnapshot } from "~/lib/quota"
import { logger } from "~/lib/logger"
import { clearAccountRateLimitState } from "~/lib/rate-limit"
import { toModelMappings } from "~/services/providers/model-catalogs/mapping"
import {
  __resetLegacyProviderPrefixWarningsForTest,
  __resetRouteTargetRoundRobin,
  buildRouteTargets,
  listExposedPublicModels,
  parseModelRef,
  resolveModelRouting,
  selectRouteTarget,
  targetKey,
} from "~/lib/route-target"
import { openAICompatibleAdapter } from "~/services/protocols/openai-compatible"
import { openAIResponsesCompatibleAdapter } from "~/services/protocols/openai-responses"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

const pad2 = (n: number): string => String(n).padStart(2, "0")

/** Format a future Date (in UTC+offsetHours wall-clock) as "YYYY-MM-DD HH:MM:SS". */
function formatOffsetWallClock(future: Date, offsetHours: number): string {
  const offsetMs = offsetHours * 3600 * 1000
  const local = new Date(future.getTime() + offsetMs)
  return `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(
    local.getUTCDate(),
  )} ${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}:${pad2(
    local.getUTCSeconds(),
  )}`
}

async function setupSimpleConnection(opts?: {
  id?: string
  priority?: number
  weight?: number
}) {
  return createConnection({
    id: opts?.id ?? "deepseek",
    name: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    priority: opts?.priority,
    weight: opts?.weight,
    credentials: [{ id: "cred-a", value: "sk-aaaa", authMode: "bearer" }],
    models: [
      {
        publicId: "deepseek-chat",
        upstreamId: "deepseek-chat",
        endpoints: ["chat"],
        enabled: true,
        aliases: ["deepseek-v3"],
      },
    ],
  })
}

describe("provider-connections state", () => {
  beforeEach(() => {
    __resetProviderConnectionsForTest()
    __resetRouteTargetRoundRobin()
  })

  test("createConnection persists and lists", async () => {
    await setupSimpleConnection()
    expect(listProviderConnections()).toHaveLength(1)
    const conn = getProviderConnection("deepseek")
    expect(conn?.protocol).toBe("openai-compatible")
    expect(conn?.credentials[0].status).toBe("ready")
  })

  test("a queued mutation that fails keeps an earlier successful write", async () => {
    await setupSimpleConnection()
    const duplicate: Parameters<typeof addModel>[1] = {
      publicId: "deepseek-chat",
      upstreamId: "deepseek-chat",
      endpoints: ["chat"],
      enabled: true,
    }
    // Enqueue both before either runs: the failing one must roll back only its
    // own operation, not the snapshot taken before the successful one.
    const first = addModel("deepseek", {
      publicId: "deepseek-reasoner",
      upstreamId: "deepseek-reasoner",
      endpoints: ["chat"],
      enabled: true,
    })
    const second = addModel("deepseek", duplicate)
    await first
    await expect(second).rejects.toThrow(/already exists/)
    expect(
      getProviderConnection("deepseek")?.models?.map((m) => m.publicId),
    ).toEqual(["deepseek-chat", "deepseek-reasoner"])
  })

  test("switching to anthropic-compatible migrates existing chat models to messages", async () => {
    await setupSimpleConnection()

    await updateConnection("deepseek", {
      protocol: "anthropic-compatible",
    })

    const conn = getProviderConnection("deepseek")
    expect(conn?.protocol).toBe("anthropic-compatible")
    expect(conn?.models?.[0].endpoints).toEqual(["messages"])
    expect(
      buildRouteTargets({
        publicModelId: "deepseek-chat",
        endpoint: "messages",
      }),
    ).toHaveLength(1)
  })

  test("switching to openai-compatible migrates existing message models to chat", async () => {
    await createConnection({
      id: "anthropic",
      name: "Anthropic",
      protocol: "anthropic-compatible",
      baseUrl: "https://api.anthropic.com/v1",
      credentials: [{ id: "cred-a", value: "sk-ant", authMode: "header" }],
      models: [
        {
          publicId: "claude-sonnet",
          upstreamId: "claude-sonnet",
          endpoints: ["messages"],
          enabled: true,
        },
      ],
    })

    await updateConnection("anthropic", {
      protocol: "openai-compatible",
    })

    const conn = getProviderConnection("anthropic")
    expect(conn?.protocol).toBe("openai-compatible")
    expect(conn?.models?.[0].endpoints).toEqual(["chat"])
  })
})

describe("availability state machine", () => {
  beforeEach(() => __resetProviderConnectionsForTest())

  test("markCredentialCooldown moves to cooldown and expires", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "ready" as const,
      createdAt: Date.now(),
    }
    markCredentialCooldown(cred, { retryAfterMs: 50, reason: "test" })
    expect(cred.status).toBe("cooldown")
    expect(isCredentialAvailable(cred)).toBe(false)
    // wait past cooldown
    cred.cooldownUntil = Date.now() - 1
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("ready")
  })

  test("markCredentialAuthError requires manual reset", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "ready" as const,
      createdAt: Date.now(),
    }
    markCredentialAuthError(cred, "401 unauthorized")
    expect(cred.status).toBe("auth_error")
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("auth_error")
    resetCredentialStatus(cred)
    expect(cred.status).toBe("ready")
  })

  test("markCredentialQuotaExhausted auto-recovers after window", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "ready" as const,
      createdAt: Date.now(),
    }
    markCredentialQuotaExhausted(cred, "billing")
    expect(cred.status).toBe("quota_exhausted")
    cred.cooldownUntil = Date.now() - 1
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("ready")
  })

  // 回归测试:cooldownUntil === undefined 但 status 仍为 quota_exhausted 时,
  // refreshCredentialAvailability 必须恢复为 ready。
  // 这覆盖了 normalizeConnectionRuntimeFields 清除 cooldownUntil 但不重置
  // status 的历史 bug,以及从磁盘加载时 cooldownUntil 丢失的边缘情况。
  test("quota_exhausted with undefined cooldownUntil auto-recovers", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "quota_exhausted" as const,
      cooldownUntil: undefined,
      createdAt: Date.now(),
    }
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("ready")
    expect(cred.cooldownUntil).toBeUndefined()
  })

  test("expired quota wait also clears the connection's exhaustion mirrors", async () => {
    await setupSimpleConnection({ id: "quota-expired-mirror" })
    const conn = getProviderConnection("quota-expired-mirror")
    if (!conn) throw new Error("connection not found")
    setConnectionQuotaState(conn, "exhausted")
    const expired = Date.now() - 1
    conn.credentials[0].cooldownUntil = expired
    conn.metadata!.cooldownUntil = expired

    refreshConnectionAvailability(conn)

    expect(conn.credentials[0].status).toBe("ready")
    expect(conn.credentials[0].cooldownUntil).toBeUndefined()
    expect(conn.credentials[0].exhaustedAt).toBeUndefined()
    expect(conn.metadata?.quotaState).toBe("available")
    expect(conn.metadata?.quotaExhaustedAt).toBeUndefined()
    expect(conn.metadata?.cooldownUntil).toBeUndefined()
    expect(getConnectionExhaustedAt(conn)).toBeUndefined()
  })

  test("cooldown with undefined cooldownUntil auto-recovers", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "cooldown" as const,
      cooldownUntil: undefined,
      createdAt: Date.now(),
    }
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("ready")
    expect(cred.cooldownUntil).toBeUndefined()
  })

  // 回归测试:cooldownUntil 未过期时不应恢复
  test("quota_exhausted with future cooldownUntil does not recover", () => {
    const future = Date.now() + 60_000
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "quota_exhausted" as const,
      cooldownUntil: future,
      createdAt: Date.now(),
    }
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("quota_exhausted")
    expect(cred.cooldownUntil).toBe(future)
  })

  // 回归测试:disabled credential 不被 refresh 恢复
  test("disabled credential is not affected by refresh", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: false,
      status: "disabled" as const,
      createdAt: Date.now(),
    }
    refreshCredentialAvailability(cred)
    expect(cred.status).toBe("disabled")
  })

  // 回归测试:配额刷新显示有配额时必须解除 quota_exhausted 锁定。
  // 复现场景:上游返回配额耗尽 → failover 标记 exhausted + 长冷却 →
  // 后续刷新显示 100% 但账号仍显示"配额耗尽"且不参与调度。
  test("setConnectionQuotaState available recovers quota_exhausted credential", async () => {
    await setupSimpleConnection({ id: "quota-recover" })
    const conn = getProviderConnection("quota-recover")
    if (!conn) throw new Error("connection not found")
    // 模拟 failover 标记:exhausted + 24h 冷却(metadata + credential 双写)
    setConnectionQuotaState(conn, "exhausted")
    setConnectionCooldownUntil(
      conn,
      Date.now() + DEFAULTS.QUOTA_EXHAUSTED_AUTO_RECOVERY_MS,
    )
    expect(conn.credentials[0].status).toBe("quota_exhausted")
    expect(getConnectionRoutability(conn).routable).toBe(false)

    // 配额刷新显示已恢复(如 Codex 手动重置后 100%) + 调用方清理内存限流器
    setConnectionQuotaState(conn, "available")
    clearAccountRateLimitState(conn.id)
    expect(conn.credentials[0].status).toBe("ready")
    expect(conn.credentials[0].cooldownUntil).toBeUndefined()
    expect(conn.credentials[0].exhaustedAt).toBeUndefined()
    expect(getConnectionRoutability(conn)).toEqual({
      routable: true,
      reason: "available",
      retryAfterSeconds: 0,
    })
  })

  // 配额恢复不应干扰普通的限流冷却(普通冷却按到期时间自行恢复)。
  test("setConnectionQuotaState available does not clear generic cooldown", async () => {
    await setupSimpleConnection({ id: "quota-no-touch-cooldown" })
    const conn = getProviderConnection("quota-no-touch-cooldown")
    if (!conn) throw new Error("connection not found")
    markCredentialCooldown(conn.credentials[0], {
      retryAfterMs: 60_000,
      reason: "upstream 429",
    })
    expect(conn.credentials[0].status).toBe("cooldown")

    // 期望值必须取自实现自己写下的到期时间。以前这里用 `Date.now() + 60_000`
    // 预猜，而 markCredentialCooldown 是在调用时才取 Date.now()：两次取时钟
    // 一旦跨过毫秒边界就差 1ms，全量并行时偶发红(与任何代码改动无关)。
    const cooldownUntil = conn.credentials[0].cooldownUntil
    expect(typeof cooldownUntil).toBe("number")
    // 保持断言的强度：顺带确认冷却确实按 retryAfterMs 算了 ~60s。
    expect((cooldownUntil as number) - Date.now()).toBeGreaterThan(55_000)

    setConnectionQuotaState(conn, "available")
    expect(conn.credentials[0].status).toBe("cooldown")
    expect(conn.credentials[0].cooldownUntil).toBe(cooldownUntil)
  })

  // applyOAuthQuotaSnapshot 是 OAuth 配额刷新的收口:快照显示有配额时
  // 必须把耗尽的 credential 恢复为 ready 并清理内存限流器残留。
  test("applyOAuthQuotaSnapshot recovery re-activates exhausted credential", async () => {
    await setupSimpleConnection({ id: "oauth-recover" })
    const conn = getProviderConnection("oauth-recover")
    if (!conn) throw new Error("connection not found")
    markCredentialQuotaExhausted(conn.credentials[0], "plan depleted")
    expect(conn.credentials[0].status).toBe("quota_exhausted")

    applyOAuthQuotaSnapshot(conn, {
      fetchedAt: Date.now(),
      provider: "codex",
      unlimited: false,
      premiumInteractionsRemaining: 100,
      details: {},
    })
    expect(conn.credentials[0].status).toBe("ready")
    expect(conn.credentials[0].cooldownUntil).toBeUndefined()
    expect(getConnectionRoutability(conn).routable).toBe(true)
  })

  test("setCredentialEnabled toggles disabled status", () => {
    const cred: ApiCredential = {
      id: "x",
      authMode: "bearer" as const,
      value: "v",
      enabled: true,
      status: "ready" as const,
      createdAt: Date.now(),
    }
    setCredentialEnabled(cred, false)
    expect(cred.status).toBe("disabled")
    expect(cred.enabled).toBe(false)
    setCredentialEnabled(cred, true)
    expect(cred.status).toBe("ready")
  })
})

describe("classifyUpstreamError", () => {
  test("classifies 429 with retry-after", () => {
    const r = classifyUpstreamError({
      status: 429,
      retryAfterHeader: "5",
      body: "",
    })
    expect(r.kind).toBe("rate_limited")
    expect(r.retryAfterMs).toBe(5000)
  })

  test("classifies 401 as auth_error", () => {
    expect(
      classifyUpstreamError({ status: 401, retryAfterHeader: null, body: "" })
        .kind,
    ).toBe("auth_error")
  })

  test("classifies 402 as quota_exhausted", () => {
    expect(
      classifyUpstreamError({ status: 402, retryAfterHeader: null, body: "" })
        .kind,
    ).toBe("quota_exhausted")
  })

  test("classifies 503 as server_error", () => {
    expect(
      classifyUpstreamError({ status: 503, retryAfterHeader: null, body: "" })
        .kind,
    ).toBe("server_error")
  })

  test("parses CodeBuddy 6004 Chinese reset time (UTC+8)", () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const dateStr = formatOffsetWallClock(future, 8)
    const body = JSON.stringify({
      code: 6004,
      msg: `您的使用量已超出频率限制，将在 ${dateStr} UTC+8 重置，您也可以切换其他模型继续使用。`,
    })
    const r = classifyUpstreamError({
      status: 429,
      retryAfterHeader: null,
      body,
    })
    expect(r.kind).toBe("rate_limited")
    expect(r.retryAfterMs).toBeDefined()
    expect(r.retryAfterMs ?? 0).toBeGreaterThan(7_100_000)
    expect(r.retryAfterMs ?? 0).toBeLessThanOrEqual(7_200_000)
  })

  test("parses Chinese reset time with +0800 / +08:00 offsets", () => {
    for (const offset of ["+0800", "+08:00"]) {
      const future = new Date(Date.now() + 3600 * 1000)
      const dateStr = formatOffsetWallClock(future, 8)
      const body = JSON.stringify({
        code: 6004,
        msg: `将在 ${dateStr} ${offset} 重置`,
      })
      const r = classifyUpstreamError({
        status: 429,
        retryAfterHeader: null,
        body,
      })
      expect(r.kind).toBe("rate_limited")
      expect(r.retryAfterMs).toBeDefined()
      expect(r.retryAfterMs ?? 0).toBeGreaterThan(3_500_000)
      expect(r.retryAfterMs ?? 0).toBeLessThanOrEqual(3_600_000)
    }
  })

  test("ignores past Chinese reset time", () => {
    const body = JSON.stringify({
      code: 6004,
      msg: "您的使用量已超出频率限制，将在 2020-01-01 00:00:00 UTC+8 重置。",
    })
    const r = classifyUpstreamError({
      status: 429,
      retryAfterHeader: null,
      body,
    })
    expect(r.kind).toBe("rate_limited")
    expect(r.retryAfterMs).toBeUndefined()
  })

  test("codebuddy 403 content block is client_error, not auth_error", () => {
    const body = JSON.stringify({
      code: 11128,
      msg: "Illegal API invocation from an unapproved channel.",
    })
    expect(
      classifyUpstreamError({ status: 403, retryAfterHeader: null, body }).kind,
    ).toBe("client_error")
  })

  test("codebuddy 403 request illegal stays auth_error", () => {
    const body = JSON.stringify({ code: 11140, msg: "request illegal" })
    expect(
      classifyUpstreamError({ status: 403, retryAfterHeader: null, body }).kind,
    ).toBe("auth_error")
  })

  test("plain 403 without envelope stays auth_error", () => {
    expect(
      classifyUpstreamError({ status: 403, retryAfterHeader: null, body: "" })
        .kind,
    ).toBe("auth_error")
  })
})

describe("isCodexUsageLimitError", () => {
  test("matches error.type === usage_limit_reached", () => {
    const body = JSON.stringify({
      error: { type: "usage_limit_reached", message: "limit reached" },
    })
    expect(isCodexUsageLimitError(body)).toBe(true)
  })

  test("matches error.code === AccountQuotaExceeded", () => {
    const body = JSON.stringify({
      error: { code: "AccountQuotaExceeded", message: "quota exceeded" },
    })
    expect(isCodexUsageLimitError(body)).toBe(true)
  })

  test("matches top-level type === usage_limit_reached", () => {
    const body = JSON.stringify({ type: "usage_limit_reached" })
    expect(isCodexUsageLimitError(body)).toBe(true)
  })

  test("returns false for unrelated errors", () => {
    const body = JSON.stringify({
      error: { type: "rate_limit_exceeded", message: "slow down" },
    })
    expect(isCodexUsageLimitError(body)).toBe(false)
  })

  test("returns false for empty body", () => {
    expect(isCodexUsageLimitError("")).toBe(false)
  })
})

describe("parseCodexUsageLimitRetryAfter", () => {
  test("parses resets_at unix timestamp", () => {
    const futureSeconds = Math.floor(Date.now() / 1000) + 3600
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        resets_at: futureSeconds,
      },
    })
    const result = parseCodexUsageLimitRetryAfter(body)
    expect(result).toBeDefined()
    expect(result ?? 0).toBeGreaterThan(3_500_000)
    expect(result ?? 0).toBeLessThanOrEqual(3_600_000)
  })

  test("parses a millisecond resets_at without treating it as seconds", () => {
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        resets_at: Date.now() + 3_600_000,
      },
    })
    const result = parseCodexUsageLimitRetryAfter(body)
    expect(result).toBeDefined()
    expect(result ?? 0).toBeGreaterThan(3_500_000)
    expect(result ?? 0).toBeLessThanOrEqual(3_600_000)
  })

  test("parses resets_in_seconds", () => {
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        resets_in_seconds: 1800,
      },
    })
    expect(parseCodexUsageLimitRetryAfter(body)).toBe(1_800_000)
  })

  test("parses error.code === AccountQuotaExceeded with resets_in_seconds", () => {
    const body = JSON.stringify({
      error: {
        code: "AccountQuotaExceeded",
        resets_in_seconds: 600,
      },
    })
    expect(parseCodexUsageLimitRetryAfter(body)).toBe(600_000)
  })

  test("parses 'reset at' timestamp with +0800 offset", () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const dateStr = formatOffsetWallClock(future, 8)
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: `You have reached your usage limit. It will reset at ${dateStr} +0800 CST.`,
      },
    })
    const result = parseCodexUsageLimitRetryAfter(body)
    expect(result).toBeDefined()
    // Should be ~2h (with a small tolerance for test execution time)
    expect(result ?? 0).toBeGreaterThan(7_100_000)
    expect(result ?? 0).toBeLessThanOrEqual(7_200_000)
  })

  test("parses 'reset at' timestamp with colon offset (+08:00)", () => {
    const future = new Date(Date.now() + 3600 * 1000)
    const dateStr = formatOffsetWallClock(future, 8)
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: `reset at ${dateStr} +08:00`,
      },
    })
    const result = parseCodexUsageLimitRetryAfter(body)
    expect(result).toBeDefined()
    expect(result ?? 0).toBeGreaterThan(3_500_000)
    expect(result ?? 0).toBeLessThanOrEqual(3_600_000)
  })

  test("returns default when no reset timing is available", () => {
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: "limit reached, no timing info",
      },
    })
    expect(parseCodexUsageLimitRetryAfter(body)).toBe(
      DEFAULTS.QUOTA_EXHAUSTED_AUTO_RECOVERY_MS,
    )
  })

  test("returns undefined for non-usage-limit body", () => {
    const body = JSON.stringify({
      error: { type: "rate_limit_exceeded" },
    })
    expect(parseCodexUsageLimitRetryAfter(body)).toBeUndefined()
  })

  test("returns undefined for missing error object", () => {
    expect(parseCodexUsageLimitRetryAfter(JSON.stringify({}))).toBeUndefined()
  })
})

describe("route-target build + select", () => {
  beforeEach(async () => {
    __resetProviderConnectionsForTest()
    __resetRouteTargetRoundRobin()
    await setupSimpleConnection()
  })

  test("buildRouteTargets returns chat target for public model", () => {
    const targets = buildRouteTargets({
      publicModelId: "deepseek-chat",
      endpoint: "chat",
    })
    expect(targets).toHaveLength(1)
    expect(targets[0].connectionId).toBe("deepseek")
    expect(targets[0].upstreamModelId).toBe("deepseek-chat")
  })

  test("buildRouteTargets matches alias", () => {
    const targets = buildRouteTargets({
      publicModelId: "deepseek-v3",
      endpoint: "chat",
    })
    expect(targets).toHaveLength(1)
  })

  test("buildRouteTargets matches per-model aliases on account-managed connections", () => {
    const now = Date.now()
    const connection = {
      id: "copilot-acc",
      name: "copilot-acc",
      protocol: "copilot-native",
      baseUrl: "",
      enabled: true,
      priority: 1,
      credentials: [
        {
          id: "copilot-acc-cred",
          authMode: "bearer",
          value: "",
          enabled: true,
          status: "ready",
          createdAt: now,
          context: { githubToken: "token-copilot-acc" },
        },
      ],
      models: [
        {
          publicId: "gpt-4o",
          upstreamId: "gpt-4o",
          endpoints: ["chat"],
          enabled: true,
          aliases: ["my-gpt"],
        },
      ],
      metadata: {},
      createdAt: now,
    } as unknown as ProviderConnection
    const targets = buildRouteTargets({
      publicModelId: "my-gpt",
      endpoint: "chat",
      connections: [connection],
    })
    expect(targets).toHaveLength(1)
    expect(targets[0].connectionId).toBe("copilot-acc")
    expect(targets[0].upstreamModelId).toBe("gpt-4o")
  })

  test("selectRouteTarget excludes already tried", () => {
    const targets = buildRouteTargets({ endpoint: "chat" })
    const first = selectRouteTarget(targets)
    expect(first).not.toBeNull()
    const second = selectRouteTarget(targets, {
      exclude: new Set([targetKey(first as NonNullable<typeof first>)]),
    })
    expect(second).toBeNull()
  })

  test("listExposedPublicModels includes aliases", () => {
    const ids = listExposedPublicModels().map((m) => m.publicId)
    expect(ids).toContain("deepseek-chat")
    expect(ids).toContain("deepseek-v3")
  })

  test("listExposedPublicModels hides hidden mappings but still routes them", () => {
    const connection = {
      id: "ws-hidden",
      name: "Windsurf Hidden",
      protocol: "windsurf-native",
      baseUrl: "https://api.windsurf.com",
      enabled: true,
      priority: 10,
      models: [
        {
          publicId: "glm-5-2",
          upstreamId: "glm-5-2",
          name: "GLM-5.2",
          vendor: "Zai",
          endpoints: ["chat", "messages"],
          enabled: true,
          pickerEnabled: true,
        },
        {
          publicId: "glm-5-2-max",
          upstreamId: "glm-5-2-max",
          name: "GLM-5.2 Max",
          vendor: "Zai",
          endpoints: ["chat", "messages"],
          enabled: true,
          pickerEnabled: false,
          hidden: true,
        },
      ],
      credentials: [
        {
          id: "ws-cred",
          authMode: "bearer",
          value: "token",
          enabled: true,
          status: "ready",
          createdAt: Date.now(),
        },
      ],
      createdAt: Date.now(),
    } as unknown as ProviderConnection

    const exposed = listExposedPublicModels([connection]).map((m) => m.publicId)
    expect(exposed).toContain("glm-5-2")
    expect(exposed).not.toContain("glm-5-2-max")

    const targets = buildRouteTargets({
      publicModelId: "glm-5-2-max",
      endpoint: "chat",
      connections: [connection],
    })
    expect(targets.map((target) => target.endpoint)).toEqual([
      "chat",
      "messages",
    ])
    expect(targets[0]?.publicModelId).toBe("glm-5-2-max")
    // Pin keeps its own upstream — dispatch overwrites payload.model with this.
    expect(targets[0]?.upstreamModelId).toBe("glm-5-2-max")
  })

  test("buildRouteTargets safely ignores connections with missing credentials", () => {
    const connection = {
      id: "broken",
      name: "Broken",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      enabled: true,
      priority: 10,
      models: [
        {
          publicId: "broken-chat",
          upstreamId: "broken-chat",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
      createdAt: Date.now(),
    } as unknown as ProviderConnection

    expect(() =>
      buildRouteTargets({
        publicModelId: "broken-chat",
        endpoint: "chat",
        connections: [connection],
      }),
    ).not.toThrow()
    expect(
      buildRouteTargets({
        publicModelId: "broken-chat",
        endpoint: "chat",
        connections: [connection],
      }),
    ).toEqual([])
  })
})

describe("OpenAI-compatible model discovery", () => {
  test("classifies embedding model ids as embeddings only and chat ids as chat only", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o-mini", owned_by: "openai" },
              { id: "text-embedding-3-small", owned_by: "openai" },
              { id: "bge-m3-embed", owned_by: "baai" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const models = await openAICompatibleAdapter.discoverModels?.({
      connection: {
        id: "openai",
        name: "OpenAI",
        protocol: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        priority: 10,
        credentials: [],
        createdAt: Date.now(),
      },
      credential: {
        id: "cred-a",
        authMode: "bearer",
        value: "sk-test",
        enabled: true,
        status: "ready",
        createdAt: Date.now(),
      },
    })

    expect(models).toEqual([
      expect.objectContaining({ publicId: "gpt-4o-mini", endpoints: ["chat"] }),
      expect.objectContaining({
        publicId: "text-embedding-3-small",
        endpoints: ["embeddings"],
      }),
      expect.objectContaining({
        publicId: "bge-m3-embed",
        endpoints: ["embeddings"],
      }),
    ])
  })
})

describe("model catalog mapping", () => {
  test("keeps a gemini endpoint instead of falling back to chat", () => {
    const [mapped] = toModelMappings([
      {
        id: "gemini-catalog",
        name: "Gemini Catalog",
        vendor: "google",
        supportedEndpoints: ["gemini"],
      },
    ])
    expect(mapped.endpoints).toEqual(["gemini"])
  })
})

describe("OpenAI Responses-compatible protocol", () => {
  beforeEach(() => {
    __resetProviderConnectionsForTest()
    __resetRouteTargetRoundRobin()
  })

  test("isProviderProtocol recognizes openai-responses-compatible", () => {
    expect(isProviderProtocol("openai-responses-compatible")).toBe(true)
  })

  test("adapter is registered under correct protocol id", () => {
    expect(openAIResponsesCompatibleAdapter.protocol).toBe(
      "openai-responses-compatible",
    )
  })

  test("switching to openai-responses-compatible migrates messages endpoints to chat", async () => {
    await createConnection({
      id: "openai-rs",
      name: "OpenAI Responses",
      protocol: "anthropic-compatible",
      baseUrl: "https://api.openai.com/v1",
      credentials: [{ id: "cred-a", value: "sk-test", authMode: "bearer" }],
      models: [
        {
          publicId: "gpt-4o",
          upstreamId: "gpt-4o",
          endpoints: ["messages"],
          enabled: true,
        },
      ],
    })

    await updateConnection("openai-rs", {
      protocol: "openai-responses-compatible",
    })

    const conn = getProviderConnection("openai-rs")
    expect(conn?.protocol).toBe("openai-responses-compatible")
    expect(conn?.models?.[0].endpoints).toEqual(["chat"])
  })

  test("discoverModels classifies chat models with both chat and responses endpoints", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o", owned_by: "openai" },
              { id: "text-embedding-3-small", owned_by: "openai" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const models = await openAIResponsesCompatibleAdapter.discoverModels?.({
      connection: {
        id: "openai",
        name: "OpenAI",
        protocol: "openai-responses-compatible",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        priority: 10,
        credentials: [],
        createdAt: Date.now(),
      },
      credential: {
        id: "cred-a",
        authMode: "bearer",
        value: "sk-test",
        enabled: true,
        status: "ready",
        createdAt: Date.now(),
      },
    })

    expect(models).toEqual([
      expect.objectContaining({
        publicId: "gpt-4o",
        endpoints: ["chat", "responses"],
      }),
      expect.objectContaining({
        publicId: "text-embedding-3-small",
        endpoints: ["embeddings"],
      }),
    ])
  })

  test("createResponses posts to /responses endpoint with upstream model id", async () => {
    let capturedUrl = ""
    let capturedBody: unknown = null
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ id: "resp_1", model: "gpt-4o" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: {
        connectionId: "openai",
        connectionName: "OpenAI",
        protocol: "openai-responses-compatible",
        credentialId: "cred-a",
        publicModelId: "gpt-4o",
        upstreamModelId: "gpt-4o-2024-08-06",
        endpoint: "responses",
        connectionPriority: 10,
        connectionWeight: 1,
        credentialPriority: 0,
        credentialWeight: 1,
      },
      connection: {
        id: "openai",
        name: "OpenAI",
        protocol: "openai-responses-compatible",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        priority: 10,
        credentials: [],
        createdAt: Date.now(),
      },
      credential: {
        id: "cred-a",
        authMode: "bearer",
        value: "sk-test",
        enabled: true,
        status: "ready",
        createdAt: Date.now(),
      },
      payload: {
        model: "gpt-4o",
        input: "hello",
        stream: false,
      },
    })

    const calls = fetchMock.mock.calls as unknown as Array<
      [string, RequestInit]
    >
    for (const [req, init] of calls) {
      if (req.endsWith("/responses")) {
        capturedUrl = req
        capturedBody = JSON.parse(init.body as string)
        break
      }
    }
    expect(capturedUrl).toBe("https://api.openai.com/v1/responses")
    expect(capturedBody).toEqual(
      expect.objectContaining({
        model: "gpt-4o-2024-08-06",
        input: "hello",
      }),
    )
  })

  test("createEmbeddings serves discovered embedding models on the OpenAI wire", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            object: "list",
            data: [{ object: "embedding", embedding: [0.1], index: 0 }],
            model: "text-embedding-3-small",
            usage: { prompt_tokens: 1, total_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const result = await openAIResponsesCompatibleAdapter.createEmbeddings?.({
      target: {
        connectionId: "openai",
        connectionName: "OpenAI",
        protocol: "openai-responses-compatible",
        credentialId: "cred-a",
        publicModelId: "text-embedding-3-small",
        upstreamModelId: "text-embedding-3-small-upstream",
        endpoint: "embeddings",
        connectionPriority: 10,
        connectionWeight: 1,
        credentialPriority: 0,
        credentialWeight: 1,
      },
      connection: {
        id: "openai",
        name: "OpenAI",
        protocol: "openai-responses-compatible",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        priority: 10,
        credentials: [],
        createdAt: Date.now(),
      },
      credential: {
        id: "cred-a",
        authMode: "bearer",
        value: "sk-test",
        enabled: true,
        status: "ready",
        createdAt: Date.now(),
      },
      payload: { model: "text-embedding-3-small", input: "hello" },
    })
    expect(result?.response.data).toEqual([
      { object: "embedding", embedding: [0.1], index: 0 },
    ])
    const [[url, init]] = fetchMock.mock.calls as unknown as Array<
      [string, RequestInit]
    >
    expect(url).toBe("https://api.openai.com/v1/embeddings")
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: "text-embedding-3-small-upstream",
      input: "hello",
    })
  })
})

describe("defaultEndpointsForProtocol", () => {
  test("matches protocol-native wire defaults", () => {
    expect(defaultEndpointsForProtocol("gemini-native")).toEqual(["gemini"])
    expect(defaultEndpointsForProtocol("minimax-native")).toEqual(["messages"])
    expect(defaultEndpointsForProtocol("zcode-native")).toEqual(["messages"])
    expect(defaultEndpointsForProtocol("zed-native")).toEqual(["messages"])
  })
})

describe("parseModelRef", () => {
  beforeEach(async () => {
    __resetProviderConnectionsForTest()
    await setupSimpleConnection({ id: "deepseek" })
  })

  test("bare model name", () => {
    const r = parseModelRef("gpt-4o-mini")
    expect(r.connectionId).toBeUndefined()
    expect(r.legacyProvider).toBeUndefined()
    expect(r.modelId).toBe("gpt-4o-mini")
  })

  test("connection prefix matches registered connection", () => {
    const r = parseModelRef("deepseek/deepseek-chat")
    expect(r.connectionId).toBe("deepseek")
    expect(r.modelId).toBe("deepseek-chat")
  })

  test("legacy provider prefix routes to legacy", () => {
    const r = parseModelRef("copilot/gpt-4o")
    expect(r.legacyProvider).toBe("copilot")
    expect(r.modelId).toBe("gpt-4o")
  })

  test("unknown prefix stays as full id", () => {
    const r = parseModelRef("anthropic/claude-3-sonnet")
    expect(r.connectionId).toBeUndefined()
    expect(r.legacyProvider).toBeUndefined()
    expect(r.modelId).toBe("anthropic/claude-3-sonnet")
  })
})

describe("legacy provider prefix deprecation", () => {
  beforeEach(async () => {
    __resetProviderConnectionsForTest()
    __resetLegacyProviderPrefixWarningsForTest()
    await setupSimpleConnection({ id: "deepseek" })
  })

  test("warns once per provider when routing via a legacy prefix", () => {
    const warn = spyOn(logger, "warn").mockImplementation(
      Object.assign(() => {}, { raw: () => {} }),
    )
    try {
      const routing = resolveModelRouting("copilot/gpt-4o")
      expect(routing.legacyProvider).toBe("copilot")
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain("copilot/")
      // 同一 provider 再次命中不再刷屏
      resolveModelRouting("copilot/gpt-4o-mini")
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  test("does not warn for connection-id prefix or bare model", () => {
    const warn = spyOn(logger, "warn").mockImplementation(
      Object.assign(() => {}, { raw: () => {} }),
    )
    try {
      resolveModelRouting("deepseek/deepseek-chat")
      resolveModelRouting("gpt-4o-mini")
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe("connection-metadata credential-less guards", () => {
  test("does not throw when reading or writing credential fields on a credential-less connection", () => {
    const emptyConn: ProviderConnection = {
      id: "no-creds",
      name: "No Credentials",
      protocol: "openai-compatible",
      baseUrl: "https://example.test",
      enabled: true,
      priority: 100,
      weight: 1,
      credentials: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    expect(
      getCredentialContextString(emptyConn, "refreshToken"),
    ).toBeUndefined()
    expect(getCredentialContextNumber(emptyConn, "expiresAt")).toBeUndefined()
    expect(() =>
      setConnectionCooldownUntil(emptyConn, Date.now() + 1000),
    ).not.toThrow()
    expect(() =>
      setConnectionAuthStatus(emptyConn, "error", "boom"),
    ).not.toThrow()
    expect(() => setCredentialValue(emptyConn, "tok")).not.toThrow()
    expect(() => setCredentialContextField(emptyConn, "k", "v")).not.toThrow()
  })
})
