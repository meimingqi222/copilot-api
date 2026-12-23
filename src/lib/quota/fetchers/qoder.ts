/**
 * Qoder 订阅配额拉取。
 *
 * 端点：`GET https://openapi.qoder.sh/sash/api/v2/me/usage`，用 **设备 token**
 * 直接 Bearer（不是 chat 用的 job token）：
 *
 *   { displayMode: "qoder" | "enterprise", qoderUsage: { ... } }
 *
 * `qoderUsage` 里的窗口：`userQuota` / `addOnQuota` / `orgResourcePackage`
 * 以及 `dedicatedResourcePackages[]`，每个是
 * `{ total|cap, used|remaining, name, unit(默认 credits) }`。
 * 解析与展示对齐 Magpie 的 Qoder 插件：依次扣减的池合并成 `Total credits`
 * 主窗口，各池与专属资源包（aside，不参与整体耗尽）单独展示，文案用
 * Qoder 面板的「已用 / 总量」口径；Enterprise 额外读 `/api/v2/quota/usage`。
 * 这里不编造 reset 窗口。
 *
 * 设备 token 过期只影响账号页（用量），不影响 chat：401 时惰性续期一次，
 * 续期失败如实报错，**不**把连接标成 auth_error。
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"

import {
  getConnectionProvider,
  getConnectionProxyUrl,
  getCredentialContextString,
} from "~/lib/provider-connections"
import { fetchWithConnectionProxy } from "~/lib/quota/upstream-proxy"
import { asNumber, asRecord } from "~/lib/json-shape"
import {
  applyQoderDeviceTokenRefresh,
  recoverQoderAuthentication,
  refreshQoderDeviceToken,
} from "~/services/oauth/qoder"
import {
  QODER_ACCOUNT_USAGE_PATH,
  QODER_ENTERPRISE_QUOTA_PATH,
  qoderSiteForConnection,
  QODER_USER_AGENT,
  type QoderSite,
} from "~/services/qoder/endpoints"

interface QoderQuotaWindow {
  id: string
  name: string
  used: number
  total: number
  remaining: number
  unit: string
  /** 已用百分比，0..100（与 UI 进度条口径一致）。 */
  usedPercent: number
  /** Qoder 面板口径：`已用 / 总量 单位`。 */
  display: string
  /** 独立池/次级池：不参与账号整体耗尽判定，只做展示。 */
  aside?: boolean
  /** 日签到的免费积分（Add-on credits 有余额时）。 */
  free?: boolean
  resetsAtMs?: number
  expiresAtMs?: number
}

interface ParsedQoderQuota {
  displayMode: string
  plan?: string
  expiresAtMs?: number
  windows: Array<QoderQuotaWindow>
}
/** 双拼写字段查找（`userQuota` / `user_quota`）。 */
function field(
  usage: Record<string, unknown>,
  camel: string,
  snake: string,
): unknown {
  const value = usage[camel]
  return value === undefined || value === null ? usage[snake] : value
}

/** Go `%g` 风格的紧凑数字，与 Magpie 的 display 文案一致。 */
function gfmt(value: number): string {
  const [mantissa, exponent] = value.toExponential().split("e")
  const x = Number(exponent)
  if (x < -4 || x >= 6) {
    return `${mantissa}e${x < 0 ? "-" : "+"}${String(Math.abs(x)).padStart(2, "0")}`
  }
  return String(value)
}

const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i

/** Qoder 时间字段：RFC3339 字符串或秒/毫秒纪元 → 毫秒。 */
function readTimeMs(value: unknown): number | undefined {
  if (typeof value === "string" && RFC3339.test(value.trim())) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const numeric =
    typeof value === "number" ? value
    : typeof value === "string" && value.trim() !== "" ? Number(value.trim())
    : Number.NaN
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined
  return Math.trunc(numeric < 1e12 ? numeric * 1000 : numeric)
}

/** 依次扣减的积分池：套餐 Credits、账号 Add-on、团队 Shared。 */
const SPENT_IN_TURN = new Set(["credits", "addon", "shared"])

interface QoderPool {
  window: QoderQuotaWindow
  /** 聚合时夹到总量内的已用值。 */
  closedUsed: number
  total: number
  unit: string
}

function readPool(
  raw: unknown,
  id: string,
  fallbackName: string,
): QoderPool | undefined {
  const block = asRecord(raw)
  if (!block) return undefined
  const total = asNumber(block.total) ?? asNumber(block.cap)
  if (total === undefined || total <= 0) return undefined
  const usedRaw = asNumber(block.used)
  const remainingRaw = asNumber(block.remaining)
  if (usedRaw === undefined && remainingRaw === undefined) return undefined
  const used = usedRaw ?? total - (remainingRaw ?? 0)
  if (used < 0) return undefined
  const remaining =
    usedRaw !== undefined ?
      Math.max(0, total - used)
    : Math.max(0, remainingRaw ?? total - used)
  const unit =
    typeof block.unit === "string" && block.unit ? block.unit : "credits"
  const name =
    typeof block.name === "string" && block.name ? block.name : fallbackName
  return {
    window: {
      id,
      name,
      used,
      total,
      remaining,
      unit,
      usedPercent: Math.min(100, (100 * used) / total),
      display: `${gfmt(used)} / ${gfmt(total)} ${unit}`,
    },
    closedUsed: Math.min(used, total),
    total,
    unit,
  }
}

/** 专属资源包的展示标题：优先 displayLabels 的 title（英文优先）。 */
function packageTitle(block: Record<string, unknown>): string {
  const labels = block.displayLabels ?? block.display_labels
  if (!Array.isArray(labels)) return ""
  let title: Record<string, unknown> | undefined
  for (const candidate of labels) {
    const label = asRecord(candidate)
    if (!label || typeof label.dimension !== "string") continue
    if (label.dimension.trim().toLowerCase() === "title") {
      title = label
      break
    }
  }
  const i18n = asRecord(title?.valueI18n ?? title?.value_i18n)
  if (!i18n) return ""
  const names: Array<[string, string]> = []
  for (const [key, value] of Object.entries(i18n)) {
    if (typeof value !== "string" || !value.trim()) continue
    names.push([key.trim().replaceAll("_", "-").toLowerCase(), value.trim()])
  }
  const pick = (match: (key: string) => boolean) =>
    names.find(([key]) => match(key))?.[1]
  return (
    pick((key) => key === "en-us")
    || pick((key) => key === "en" || key.startsWith("en-"))
    || names[0]?.[1]
    || ""
  )
}

function hasZeroTotalPool(usage: Record<string, unknown>): boolean {
  for (const [camel, snake] of [
    ["userQuota", "user_quota"],
    ["addOnQuota", "add_on_quota"],
    ["orgResourcePackage", "org_resource_package"],
  ] as const) {
    const block = asRecord(field(usage, camel, snake))
    if (!block) continue
    const total = asNumber(block.total) ?? asNumber(block.cap)
    if (total === 0) return true
  }
  return false
}

/**
 * 解析 usage 文档（与 Magpie 的 parseUsage 对齐）：
 * - 依次扣减的池（Credits / Add-on / Shared）多于一个时合成
 *   `Total credits` 主窗口，其余池标 aside；
 * - dedicatedResourcePackages 单独列出并标 aside（只在指定模型/Agent 上优先扣）；
 * - 免费账号 0 额度也给出 `0 credits left` 的已耗尽窗口；
 * - Enterprise 用 `/api/v2/quota/usage` 的结果传入 enterpriseQuota。
 */
export function parseQoderQuota(
  raw: unknown,
  enterpriseQuota?: unknown,
): ParsedQoderQuota | undefined {
  const envelope = asRecord(raw)
  if (!envelope) return undefined
  const displayMode =
    typeof envelope.displayMode === "string" ? envelope.displayMode : ""
  if (displayMode !== "qoder" && displayMode !== "enterprise") return undefined
  const enterprise = displayMode === "enterprise"
  const usage =
    enterprise ? asRecord(enterpriseQuota) : asRecord(envelope.qoderUsage)
  const out: ParsedQoderQuota = {
    displayMode,
    windows: [],
  }
  if (enterprise) out.plan = "Enterprise"
  if (!usage) {
    if (enterprise) return out
    throw new Error("Qoder usage response is missing quota data")
  }

  if (!enterprise) {
    const plan = field(usage, "userType", "user_type")
    if (typeof plan === "string" && plan) {
      out.plan = plan === "personal_standard" ? "Free" : plan
    }
  }
  const expiresAtMs = readTimeMs(field(usage, "expiresAt", "expires_at"))
  if (expiresAtMs !== undefined) out.expiresAtMs = expiresAtMs

  const turn: Array<QoderPool> = []
  const add = (rawBlock: unknown, id: string, fallbackName: string) => {
    const pool = readPool(rawBlock, id, fallbackName)
    if (!pool) return
    if (id === "credits" && expiresAtMs !== undefined) {
      pool.window.resetsAtMs = expiresAtMs
    }
    if (id === "addon" && pool.window.used < pool.total) {
      pool.window.free = true
    }
    out.windows.push(pool.window)
    if (SPENT_IN_TURN.has(id)) turn.push(pool)
  }
  add(field(usage, "userQuota", "user_quota"), "credits", "Credits")
  add(field(usage, "addOnQuota", "add_on_quota"), "addon", "Add-on credits")
  add(
    field(usage, "orgResourcePackage", "org_resource_package"),
    "shared",
    "Shared credits",
  )

  // 多个依次扣减的池同单位时，合成一个主窗口；各池保留并标 aside。
  if (turn.length > 1 && turn.every((pool) => pool.unit === turn[0].unit)) {
    const used = turn.reduce((sum, pool) => sum + pool.closedUsed, 0)
    const total = turn.reduce((sum, pool) => sum + pool.total, 0)
    for (const pool of turn) pool.window.aside = true
    const primary: QoderQuotaWindow = {
      id: "total",
      name: "Total credits",
      used,
      total,
      remaining: Math.max(0, total - used),
      unit: turn[0].unit,
      usedPercent: Math.min(100, (100 * used) / total),
      display: `${gfmt(used)} / ${gfmt(total)} ${turn[0].unit}`,
    }
    if (
      expiresAtMs !== undefined
      && turn.some((pool) => pool.window.resetsAtMs !== undefined)
    ) {
      primary.resetsAtMs = expiresAtMs
    }
    out.windows.unshift(primary)
  }

  const dedicated = field(
    usage,
    "dedicatedResourcePackages",
    "dedicated_resource_packages",
  )
  if (Array.isArray(dedicated)) {
    for (const [index, rawPackage] of dedicated.entries()) {
      const before = out.windows.length
      add(rawPackage, `dedicated-${index}`, "Dedicated credits")
      const added = out.windows[before]
      if (!added) continue
      const block = asRecord(rawPackage)
      const title = block ? packageTitle(block) : ""
      const baseName = title || added.name
      let suffix = 1
      let name = baseName
      while (
        out.windows.some((other, i) => i !== before && other.name === name)
      ) {
        suffix += 1
        name = `${baseName} ${suffix}`
      }
      added.name = name
      added.aside = true
      const expiresAt = readTimeMs(
        field(block ?? {}, "expiresAt", "expires_at"),
      )
      if (expiresAt !== undefined) added.expiresAtMs = expiresAt
    }
  }

  // 免费账号（personal_standard）只有 0/0 的池：Qoder 客户端视作积分耗尽。
  if (!enterprise && out.windows.length === 0 && hasZeroTotalPool(usage)) {
    out.windows.push({
      id: "credits",
      name: "Credits",
      used: 0,
      total: 0,
      remaining: 0,
      unit: "credits",
      usedPercent: 100,
      display: "0 credits left",
    })
  }

  // Enterprise 席位 userQuota 可能是 0 占位；只有真实池或明确超限才算耗尽。
  if (
    enterprise
    && field(usage, "isQuotaExceeded", "is_quota_exceeded") === true
    && !out.windows.some((window) => !window.aside && window.usedPercent >= 100)
  ) {
    out.windows.push({
      id: "usage-limit",
      name: "Usage limit",
      used: 1,
      total: 1,
      remaining: 0,
      unit: "credits",
      usedPercent: 100,
      display: "Quota exceeded",
    })
  }

  return out
}

function buildSnapshot(
  parsed: ParsedQoderQuota,
  host: string,
  provider: string,
): ProviderQuotaSnapshot {
  const base: ProviderQuotaSnapshot = {
    fetchedAt: Date.now(),
    provider,
    unlimited: false,
    allowance: { state: "unknown", windows: [] },
    details: {
      qoder: {
        displayMode: parsed.displayMode,
        plan: parsed.plan,
        expiresAtMs: parsed.expiresAtMs,
        host,
        windows: parsed.windows,
      },
    },
  }
  if (parsed.windows.length === 0) return base

  const allowanceWindows: Array<QuotaWindow> = parsed.windows.map((window) => {
    const shared = {
      id: window.id,
      unit: "credits" as const,
      ...(window.aside === true && { aside: true }),
      ...(window.resetsAtMs !== undefined && { resetsAtMs: window.resetsAtMs }),
      ...(window.expiresAtMs !== undefined && {
        expiresAtMs: window.expiresAtMs,
      }),
    }
    if (window.total > 0) {
      return {
        ...shared,
        used: Math.max(0, Math.min(1, window.used / window.total)),
        remaining: window.remaining,
        total: window.total,
      }
    }
    // 0 总量窗口（免费账号 0/0、用量上限）：明确标为已耗尽。
    return {
      ...shared,
      used:
        window.usedPercent >= 100 ?
          1
        : Math.max(0, Math.min(1, window.usedPercent / 100)),
      remaining: 0,
    }
  })

  // Qoder 的几个依次扣减池可以互用；专属包不参与整体耗尽判定（aside）。
  const primaryWindows = parsed.windows.filter((window) => !window.aside)
  const remaining = primaryWindows.reduce(
    (sum, window) => sum + Math.max(0, window.remaining),
    0,
  )
  const total = primaryWindows.reduce((sum, window) => sum + window.total, 0)
  const remainingPercent =
    total > 0 ? (100 * remaining) / total
    : remaining > 0 ? 100
    : 0
  return {
    ...base,
    allowance: {
      state: "known",
      windows: allowanceWindows,
    },
    premiumInteractionsRemaining: Math.round(Math.max(0, remainingPercent)),
    premiumInteractionsTotal: 100,
    chatRemaining: Math.max(0, Math.round(remaining)),
    chatTotal: Math.round(total),
  }
}

function usageHeaders(deviceToken: string): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${deviceToken}`,
    "Cosy-ClientType": "10",
    "User-Agent": QODER_USER_AGENT,
  }
}

async function requestUsage(
  connection: ProviderConnection,
  site: QoderSite,
  deviceToken: string,
  signal?: AbortSignal,
): Promise<Response> {
  return fetchWithConnectionProxy(
    connection,
    `${site.openapiHost}${QODER_ACCOUNT_USAGE_PATH}`,
    {
      method: "GET",
      headers: usageHeaders(deviceToken),
      signal,
    },
  )
}

/**
 * Enterprise 的 usage 只返回一个链接；真正的共享额度在 `/api/v2/quota/usage`。
 * 读不到或不属于当前账号时静默返回 undefined，保留 Enterprise 套餐。
 */
async function requestEnterpriseQuota(
  connection: ProviderConnection,
  site: QoderSite,
  deviceToken: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5_000)
  const abort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener("abort", abort, { once: true })
  try {
    const response = await fetchWithConnectionProxy(
      connection,
      `${site.openapiHost}${QODER_ENTERPRISE_QUOTA_PATH}`,
      {
        method: "GET",
        headers: usageHeaders(deviceToken),
        signal: controller.signal,
      },
    )
    if (response.status !== 200) {
      await response.text().catch(() => {})
      return undefined
    }
    const parsed: unknown = JSON.parse(await response.text())
    const record = asRecord(parsed)
    if (!record) return undefined
    const uid = getCredentialContextString(connection, "uid")
    const userId = record.userId ?? record.user_id
    if (
      uid
      && userId !== undefined
      && userId !== null
      && String(userId) !== uid
    ) {
      return undefined
    }
    return parsed
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener("abort", abort)
  }
}

export async function fetchQoderQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const provider = getConnectionProvider(connection)
  if (provider !== "qoder" && provider !== "qoder-cn") {
    throw new Error("fetchQoderQuota requires a Qoder connection")
  }
  // 站点优先按 connection.baseUrl 判：qoder / qoder-cn 共用 qoder-native
  // 协议，裸 connection 的 protocol → provider 反查会推错站。
  const site = qoderSiteForConnection(connection)
  const savedDeviceToken = getCredentialContextString(connection, "deviceToken")
  const pat = getCredentialContextString(connection, "pat")
  const deviceToken =
    savedDeviceToken || (pat ? connection.credentials[0]?.value : undefined)
  if (!deviceToken) {
    throw new Error(
      "Qoder usage is unavailable: the saved sign-in carries no device token — sign in again to see usage",
    )
  }

  let response = await requestUsage(connection, site, deviceToken, signal)
  let activeToken = deviceToken
  if (response.status === 401 || response.status === 403) {
    const deviceRefresh = getCredentialContextString(
      connection,
      "deviceRefreshToken",
    )
    if (
      !savedDeviceToken
      && pat
      && (await recoverQoderAuthentication(connection, deviceToken))
    ) {
      await response.text()
      activeToken = connection.credentials[0]?.value ?? activeToken
      response = await requestUsage(
        connection,
        site,
        connection.credentials[0].value,
        signal,
      )
    } else if (deviceRefresh) {
      await response.text()
      try {
        const refreshed = await refreshQoderDeviceToken(
          deviceRefresh,
          {
            proxyUrl: getConnectionProxyUrl(connection),
            signal,
          },
          site,
        )
        applyQoderDeviceTokenRefresh(connection, refreshed)
        activeToken = refreshed.token
        response = await requestUsage(connection, site, refreshed.token, signal)
      } catch (error: unknown) {
        throw new Error(
          "Qoder usage is unavailable: Qoder refused the account-page sign-in "
            + "(chat still works) — sign in again to see usage "
            + `(${error instanceof Error ? error.message : String(error)})`,
        )
      }
    }
  }

  const body = await response.text()
  if (response.status !== 200) {
    throw new Error(`Qoder usage request failed (HTTP ${response.status})`)
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(body)
  } catch {
    throw new Error("Qoder usage response is not JSON")
  }
  const envelope = asRecord(parsedJson)
  const enterpriseQuota =
    envelope?.displayMode === "enterprise" ?
      await requestEnterpriseQuota(connection, site, activeToken, signal)
    : undefined
  const parsed = parseQoderQuota(parsedJson, enterpriseQuota)
  if (!parsed) {
    throw new Error("Qoder usage response carried an unknown display mode")
  }
  return buildSnapshot(parsed, site.openapiHost, site.id)
}
