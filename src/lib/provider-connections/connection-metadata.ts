/**
 * ConnectionMetadata 类型化读取器。
 *
 * provider-specific 字段（provider、quotaState、settings、credentialExtras 等）
 * 承载于 `ProviderConnection.metadata` 内的 `ConnectionMetadata` 子结构。
 * 本模块提供类型安全的字段读取器，替代散装 `metadata.xxx as string` 强转。
 */
import { isProviderId, type ProviderId } from "~/lib/provider-config"
import { PROVIDER_METADATA } from "~/lib/provider-metadata"
import { getSystemSettings } from "~/lib/system-config"
import { qoderSiteForConnection } from "~/services/qoder/endpoints"
import { traeSiteForConnection } from "~/services/trae-cn/sites"

import { PROTOCOL_PROVIDER_MAP as PROTOCOL_TO_PROVIDER } from "~/lib/provider-definitions"

import type { BalanceResult } from "~/lib/balance/types"
import type { QuotaSnapshot } from "~/lib/quota/types"

import { DEFAULTS } from "./types"
import type { ProviderConnection } from "./types"

/** 配额状态(credential.status 的粗粒度投影)。 */
type ConnectionQuotaState = "unknown" | "available" | "exhausted"

/**
 * 会话粘性模式（与 state.routing.affinity 同一套取值）。
 * 连接可用它单独覆盖全局亲和模式，例如让共享账号不粘会话。
 */
export type ConnectionAffinity = "session" | "turn" | "auto" | "off"

const CONNECTION_AFFINITY_MODES: ReadonlySet<string> = new Set([
  "session",
  "turn",
  "auto",
  "off",
])

/**
 * A balance as last read from the vendor, plus the instant it was read.
 *
 * This is the money side of a connection (what is left on a prepaid key or an
 * account wallet), not a quota percentage. A vendor with no readable balance
 * simply leaves the field absent.
 */
export interface ConnectionBalance {
  amount: number
  currency: string
  /** Preformatted for display, e.g. "¥12.34" / "$3.00". */
  display: string
  /** When the balance was read (ms since epoch). */
  at: number
}

/**
 * provider-connections.json 中 connection.metadata 的形状。
 *
 * ProviderConnection 标准字段之外的 provider-specific 数据:
 * quota 状态、settings、credentialExtras、OAuth routing 字段等。
 */
interface ConnectionMetadata {
  provider: ProviderId
  quotaState: ConnectionQuotaState
  quotaInfo?: QuotaSnapshot | null
  /** Last balance read from the vendor (money, not a quota share). */
  balance?: ConnectionBalance
  quotaExhaustedAt?: number
  exhaustedAt?: number
  cooldownUntil?: number
  lastRateLimitAt?: number
  lastRateLimitReason?: string
  isExhausted?: boolean
  // OAuth-specific
  cpaMetadata?: Record<string, unknown>
  subtitle?: string
  // provider-specific settings（原 account.settings）
  settings?: Record<string, unknown>
  /** Claude 账号选定的生成请求传输方式。 */
  claudeTransport?: "cli" | "http"
  claudeCliMode?: "print" | "interactive"
  /** Antigravity 账号选定的生成请求传输方式。 */
  antigravityTransport?: "acp" | "http"
  /** Codex 账号的传输方式：`aeon` 走 Codex Cloud 线程，缺省走 `/responses`。 */
  codexTransport?: "aeon" | "responses"
  // provider-specific credentials extras（非 token 字段）
  // 如 mimo 的 xiaomichatbotPh / mimoWsToken
  // OAuth 的 email / accountId / projectId / deviceId / apiKey / idToken / refreshToken
  credentialExtras?: Record<string, unknown>
  // admin-only 视图字段
  authStatus?: string
  authError?: string | null
  // OAuth routing 字段（从 settings 提取到 metadata 顶层供 routing 读取）
  proxyUrl?: string
  modelPrefix?: string
  tokenEndpoint?: string
  redirectUri?: string
  // mimo routing 字段
  proxy?: string
  userId?: string
  // routing 覆盖字段：单连接可覆盖全局选路策略 / 会话亲和
  routingStrategy?: string
  affinity?: ConnectionAffinity
}

/**
 * 从 connection.metadata 读取 ConnectionMetadata。
 * 若 metadata 不存在或不包含 provider 字段，返回 undefined。
 */
export function readConnectionMetadata(
  connection: ProviderConnection,
): ConnectionMetadata | undefined {
  const meta = connection.metadata
  if (!meta || typeof meta !== "object") return undefined
  if (!("provider" in meta)) return undefined
  return meta as unknown as ConnectionMetadata
}

// ── 类型安全的字段读取器 ──────────────────────────────────────────

export function getConnectionProvider(
  conn: ProviderConnection,
): ProviderId | undefined {
  // Qoder's persisted host also determines inference, refresh and quota.
  if (conn.protocol === "qoder-native") return qoderSiteForConnection(conn).id
  if (conn.protocol === "trae-cn-native") return traeSiteForConnection(conn).id
  // codebuddy / codebuddy-cn 共用 codebuddy-native 协议，仅靠 protocol
  // 无法区分（PROTOCOL_TO_PROVIDER 后写覆盖）。account-managed 连接
  // 必须优先读 metadata.provider，只有无 metadata 时才回退到 protocol。
  return (
    readConnectionMetadata(conn)?.provider
    ?? (PROTOCOL_TO_PROVIDER[conn.protocol] as ProviderId | undefined)
  )
}

export function getConnectionQuotaState(
  conn: ProviderConnection,
): ConnectionQuotaState {
  // T5.2.5:从 credential.status 派生,不再读 metadata.quotaState
  const cred = conn.credentials?.[0]
  if (!cred) return "unknown"
  if (cred.status === "quota_exhausted") return "exhausted"
  if (cred.quota === undefined) return "unknown"
  return "available"
}

export function getConnectionQuotaInfo(
  conn: ProviderConnection,
): QuotaSnapshot | undefined {
  // T5.2.5:优先读 credential.quota(类型化字段),回退到 metadata.quotaInfo
  const cred = conn.credentials?.[0]
  if (cred?.quota) return cred.quota
  const meta = readConnectionMetadata(conn)
  if (!meta) return undefined
  const info = meta.quotaInfo
  return info ?? undefined
}

/** 设置配额快照。T5.2.5:仅写入 credential.quota(类型化字段),不再双写 metadata。 */
export function setConnectionQuotaInfo(
  conn: ProviderConnection,
  snapshot: QuotaSnapshot,
): void {
  const cred = conn.credentials?.[0]
  if (cred) {
    cred.quota = snapshot
  }
}

/**
 * Read the last balance stored on the connection, or undefined when no
 * balance was ever read from this vendor.
 */
export function getConnectionBalance(
  conn: ProviderConnection,
): ConnectionBalance | undefined {
  const balance = readConnectionMetadata(conn)?.balance
  if (!balance || typeof balance.amount !== "number") return undefined
  return balance
}

/**
 * Store a freshly fetched balance. The vendor's raw body is intentionally
 * dropped: only the normalized amount/currency/display are persisted.
 * Caller is responsible for a following persistProviderConnections().
 */
export function setConnectionBalance(
  conn: ProviderConnection,
  result: BalanceResult,
  at: number = Date.now(),
): void {
  const meta = ensureConnectionMetadata(conn)
  meta.balance = {
    amount: result.amount,
    currency: result.currency,
    display: result.display,
    at,
  }
}

export function getConnectionQuotaExhaustedAt(
  conn: ProviderConnection,
): number | undefined {
  // T5.2.5:优先读 credential.exhaustedAt,回退到 metadata
  const cred = conn.credentials?.[0]
  if (cred?.exhaustedAt !== undefined) return cred.exhaustedAt
  return readConnectionMetadata(conn)?.quotaExhaustedAt
}

export function getConnectionExhaustedAt(
  conn: ProviderConnection,
): number | undefined {
  // T5.2.5:优先读 credential.exhaustedAt,回退到 metadata
  const cred = conn.credentials?.[0]
  if (cred?.exhaustedAt !== undefined) return cred.exhaustedAt
  return readConnectionMetadata(conn)?.exhaustedAt
}

export function getConnectionCooldownUntil(
  conn: ProviderConnection,
): number | undefined {
  // cooldownUntil 同时存在于 credential.cooldownUntil 和 metadata.cooldownUntil
  // 优先读 credential（运行时状态），回退到 metadata（持久化值）。
  // 无 credential 的 connection 合法存在（先建连接后加凭据），不得抛错。
  const cred = conn.credentials?.[0]
  return cred?.cooldownUntil ?? readConnectionMetadata(conn)?.cooldownUntil
}

export function getConnectionLastRateLimitReason(
  conn: ProviderConnection,
): string | undefined {
  // T5.2.5:优先读 credential.lastRateLimitReason,回退到 metadata
  const cred = conn.credentials?.[0]
  if (cred?.lastRateLimitReason) return cred.lastRateLimitReason
  return readConnectionMetadata(conn)?.lastRateLimitReason
}

export function getConnectionIsExhausted(
  conn: ProviderConnection,
): boolean | undefined {
  return readConnectionMetadata(conn)?.isExhausted
}

export function getConnectionCpaMetadata(
  conn: ProviderConnection,
): Record<string, unknown> | undefined {
  return readConnectionMetadata(conn)?.cpaMetadata
}

export function getConnectionSettings(
  conn: ProviderConnection,
): Record<string, unknown> | undefined {
  return readConnectionMetadata(conn)?.settings
}

export function getConnectionCredentialExtras(
  conn: ProviderConnection,
): Record<string, unknown> | undefined {
  return readConnectionMetadata(conn)?.credentialExtras
}

export function getConnectionAuthStatus(conn: ProviderConnection): string {
  // credential.status is the live truth: markCredentialAuthError writes it and
  // the router already refuses auth_error credentials. metadata.authStatus is
  // the OAuth-flow mirror, so read it only when the credential says nothing.
  const cred = conn.credentials[0]
  if (cred?.status === "auth_error") return "error"
  return readConnectionMetadata(conn)?.authStatus ?? "ready"
}

export function getConnectionAuthError(
  conn: ProviderConnection,
): string | null {
  const cred = conn.credentials[0]
  if (cred?.status === "auth_error" && cred.lastError) return cred.lastError
  return readConnectionMetadata(conn)?.authError ?? null
}

export function getConnectionProxyUrl(
  conn: ProviderConnection,
): string | undefined {
  // T5.2.5:优先读 connection.proxyUrl(类型化字段),回退到 metadata。
  //
  // metadata 这里读**原始对象**:`readConnectionMetadata` 以
  // `metadata.provider` 存在为前提,而代理是传输层字段 —— 不该因为 provider
  // 缺失(anthropic-compatible 这类账号连接的 metadata 只有 proxyUrl/settings)
  // 就整条失效。
  const meta = conn.metadata as
    | { proxyUrl?: unknown; settings?: Record<string, unknown> }
    | undefined
  const fromMetadata =
    typeof meta?.proxyUrl === "string" && meta.proxyUrl !== "" ? meta.proxyUrl
    : typeof meta?.settings?.["proxyUrl"] === "string" ?
      meta.settings["proxyUrl"]
    : undefined
  const own = conn.proxyUrl ?? fromMetadata
  if (own) return own
  // 连接自身没配时回退到系统设置里的"默认代理 URL"(空串视为未配置),
  // 这样新接入的账号不必逐条填写代理。
  return getSystemSettings().defaultProxyUrl?.trim() || undefined
}

export function getConnectionRedirectUri(
  conn: ProviderConnection,
): string | undefined {
  return readConnectionMetadata(conn)?.redirectUri
}

export function getConnectionProxy(
  conn: ProviderConnection,
): string | undefined {
  return readConnectionMetadata(conn)?.proxy
}

export function getConnectionUserId(
  conn: ProviderConnection,
): string | undefined {
  return readConnectionMetadata(conn)?.userId
}

/**
 * 该连接声明的选路策略覆盖（原始字符串，规范化由 routing 层负责）。
 * 未声明时返回 undefined，调用方回退到全局 `state.routing.strategy`。
 */
export function getConnectionRoutingStrategy(
  conn: ProviderConnection,
): string | undefined {
  const value = readConnectionMetadata(conn)?.routingStrategy
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/**
 * 该连接声明的会话亲和覆盖。
 * 未声明或取值非法（磁盘 JSON 不受类型约束）时返回 undefined，
 * 调用方回退到全局 `state.routing.affinity`。
 */
export function getConnectionAffinity(
  conn: ProviderConnection,
): ConnectionAffinity | undefined {
  const value = readConnectionMetadata(conn)?.affinity
  return typeof value === "string" && CONNECTION_AFFINITY_MODES.has(value) ?
      (value as ConnectionAffinity)
    : undefined
}

/**
 * 从 credentialExtras 读取特定字段（类型安全）。
 */
export function getCredentialExtraString(
  conn: ProviderConnection,
  key: string,
): string | undefined {
  const extras = getConnectionCredentialExtras(conn)
  if (!extras) return undefined
  const value = extras[key]
  return typeof value === "string" ? value : undefined
}

/**
 * 从 credential.context 读取字段（刷新源材料）。
 */
export function getCredentialContextString(
  conn: ProviderConnection,
  key: string,
): string | undefined {
  const cred = conn.credentials[0]
  if (!cred?.context) return undefined
  const value = cred.context[key]
  return typeof value === "string" ? value : undefined
}

export function getCredentialContextNumber(
  conn: ProviderConnection,
  key: string,
): number | undefined {
  const cred = conn.credentials[0]
  if (!cred?.context) return undefined
  const value = cred.context[key]
  return typeof value === "number" ? value : undefined
}

/**
 * 返回 provider 对应的 primary token 字段名（credential.value 的来源）。
 * 该字段不放入 credentialExtras（它在 credential.value 或 context 中）。
 */
export function getPrimaryTokenKey(provider: string): string | undefined {
  return isProviderId(provider) ?
      PROVIDER_METADATA[provider].credentials?.primaryKey
    : undefined
}

// ── Connection 级别写入器 ─────────────────────────────────────────
// 这些函数直接修改 ProviderConnection 的 metadata / credential 字段。
// 调用方负责后续 persistProviderConnections() 持久化。

/**
 * 确保 connection.metadata 存在且包含 ConnectionMetadata 基础字段。
 * 若 metadata 不存在，创建空壳。
 */
export function ensureConnectionMetadata(
  conn: ProviderConnection,
): ConnectionMetadata {
  if (
    !conn.metadata
    || typeof conn.metadata !== "object"
    || !("provider" in conn.metadata)
  ) {
    // 从 protocol 推导默认 provider,而非硬编码 "copilot"
    const defaultProvider = PROTOCOL_TO_PROVIDER[conn.protocol] ?? "copilot"
    conn.metadata = {
      provider: defaultProvider,
      quotaState: "unknown",
      ...conn.metadata,
    }
  }
  return conn.metadata as unknown as ConnectionMetadata
}

/**
 * 设置 credential.cooldownUntil（冷却只落类型化字段,不再写 metadata 镜像）。
 * 同时镜像 syncMapQuotaStateToCredentialStatus:冷却生效时把
 * credential.status 置为 "cooldown"（auth_error 优先级更高，不覆盖）。
 */
export function setConnectionCooldownUntil(
  conn: ProviderConnection,
  value: number | undefined,
): void {
  const cred = conn.credentials[0]
  // 退役过渡:冷却只落 credential,删除遗留 metadata 镜像(A3 会连删除一起移除)。
  if (conn.metadata) {
    delete (conn.metadata as Record<string, unknown>).cooldownUntil
  }
  if (!cred) return
  cred.cooldownUntil = value
  if (
    value
    && value > Date.now()
    && cred.status !== "auth_error"
    && cred.status !== "quota_exhausted"
  ) {
    cred.status = "cooldown"
  }
}

/**
 * 设置 metadata.quotaState + quotaExhaustedAt。
 * 配额耗尽时把 credential.status 置为 "quota_exhausted"
 * （auth_error 优先级更高，不覆盖）。
 * 配额恢复（available/unknown）时把之前因配额耗尽锁定的 credential
 * 恢复为 ready，并清理配额耗尽时写入的 cooldown（credential + metadata），
 * 否则一次耗尽会永久锁死调度——即使后续刷新显示配额已恢复到 100%。
 */
export function setConnectionQuotaState(
  conn: ProviderConnection,
  quotaState: ConnectionQuotaState,
): void {
  const meta = ensureConnectionMetadata(conn)
  // Polling the same exhausted balance must not restart its recovery window.
  const previousExhaustedAt =
    meta.quotaState === "exhausted" ?
      getConnectionQuotaExhaustedAt(conn)
    : undefined
  const exhaustedAt =
    quotaState === "exhausted" ? (previousExhaustedAt ?? Date.now()) : undefined
  meta.quotaState = quotaState
  // 耗尽时刻只落 credential.exhaustedAt(类型化字段),删除遗留 metadata 镜像。
  const cred = conn.credentials[0]
  if (cred) {
    cred.exhaustedAt = exhaustedAt
  }
  delete meta.quotaExhaustedAt
  if (quotaState === "exhausted") {
    if (cred && cred.status !== "auth_error") {
      cred.status = "quota_exhausted"
      // 耗尽标记必须同时带 cooldown：refreshCredentialAvailability 会把
      // 「没有 cooldownUntil 的 quota_exhausted」当历史遗留直接恢复成
      // ready，而 persistProviderConnections() 末尾的
      // emitStateChange("models-stale") → cacheModels →
      // listExposedPublicModels 走的正是这条路——快照刚落库的耗尽判定
      // 立刻被擦掉，0 配额账号照旧留在调度里。与
      // markCredentialQuotaExhausted 同一语义：冷却到自动恢复窗口结束，
      // 期间刷新报告配额已恢复时由下面的恢复分支清掉。
      //
      // 但已经存在的冷却更可信：它来自 429 的 rest(vendor 写明的窗口重置，
      // 比如 Codex 的 5 小时窗口)。配额刷新不能把那一刻顶回 24 小时的猜测，
      // 否则路由和客户端都要多等一整天。
      const now = Date.now()
      const guessedEnd =
        (exhaustedAt ?? now) + DEFAULTS.QUOTA_EXHAUSTED_AUTO_RECOVERY_MS
      const existingEnd = getConnectionCooldownUntil(conn)
      setConnectionCooldownUntil(
        conn,
        existingEnd !== undefined && existingEnd > now ?
          Math.min(existingEnd, guessedEnd)
        : guessedEnd,
      )
    }
    return
  }
  // 配额恢复:耗尽标记无条件清掉。
  //
  // 这些镜像字段（metadata.isExhausted / metadata.exhaustedAt /
  // credential.exhaustedAt）是"曾经耗尽"的证据，恢复后留着只会让 UI 永远显示
  // "配额已耗尽"：实测 windsurf 账号的 credential 先被时间窗口恢复成 ready，
  // 之后 setConnectionQuotaState("available") 因为下面那个 if 不成立而漏清了
  // 镜像字段，结果挂着一个 2.8 天前的 exhaustedAt，日/周额度其实都还有。
  meta.isExhausted = false
  meta.exhaustedAt = undefined
  if (cred) {
    cred.exhaustedAt = undefined
  }
  // 只处理确实被配额锁定的 credential，不碰普通 cooldown
  //（普通限流冷却由 refreshCredentialAvailability 按到期时间自行恢复）。
  if (cred && cred.status === "quota_exhausted") {
    cred.status = cred.enabled ? "ready" : "disabled"
    cred.cooldownUntil = undefined
    meta.cooldownUntil = undefined
  }
}

/** 设置 metadata.isExhausted + credential.exhaustedAt(耗尽时刻只落类型化字段)。 */
export function setConnectionExhausted(
  conn: ProviderConnection,
  isExhausted: boolean,
  exhaustedAt?: number,
): void {
  const meta = ensureConnectionMetadata(conn)
  meta.isExhausted = isExhausted
  const cred = conn.credentials[0]
  const at = !isExhausted ? undefined : (exhaustedAt ?? cred?.exhaustedAt)
  if (cred) {
    cred.exhaustedAt = at
  }
  // 退役过渡:耗尽时刻只落 credential,删除遗留 metadata 镜像。
  delete meta.exhaustedAt
}

/** 设置 credential.lastRateLimitAt + lastRateLimitReason(只落类型化字段)。 */
export function setConnectionRateLimitInfo(
  conn: ProviderConnection,
  at: number | undefined,
  reason: string | undefined,
): void {
  const cred = conn.credentials[0]
  if (cred) {
    cred.lastRateLimitAt = at
    cred.lastRateLimitReason = reason
  }
  // 退役过渡:限流信息只落 credential,删除遗留 metadata 镜像。
  if (conn.metadata) {
    const meta = conn.metadata as Record<string, unknown>
    delete meta.lastRateLimitAt
    delete meta.lastRateLimitReason
  }
}

/** 设置 metadata.authStatus + authError。 */
export function setConnectionAuthStatus(
  conn: ProviderConnection,
  status: string | undefined,
  error?: string | null,
): void {
  const meta = ensureConnectionMetadata(conn)
  meta.authStatus = status ?? "ready"
  meta.authError = error ?? null
  const cred = conn.credentials[0]
  if (!cred) return
  if (status === "error") {
    cred.status = "auth_error"
    cred.lastError = error ?? undefined
  } else if (cred.status === "auth_error") {
    cred.status = cred.enabled ? "ready" : "disabled"
    cred.lastError = undefined
  }
}

/** 设置 credential.value（运行时 token，如 copilotToken / accessToken）。 */
export function setCredentialValue(
  conn: ProviderConnection,
  value: string | undefined,
): void {
  const cred = conn.credentials[0]
  if (!cred) return
  cred.value = value ?? ""
}

/** 设置 credential.context 中的字段。 */
export function setCredentialContextField(
  conn: ProviderConnection,
  key: string,
  value: string | number | boolean | ReadonlyArray<string> | undefined,
): void {
  const cred = conn.credentials[0]
  if (!cred) return
  if (!cred.context) cred.context = {}
  if (value === undefined) {
    cred.context = removeFromRecord(cred.context, key)
  } else {
    cred.context[key] = value
  }
}

/** 设置 metadata.settings 中的字段。 */
export function setConnectionSetting(
  conn: ProviderConnection,
  key: string,
  value: string | undefined,
): void {
  const meta = ensureConnectionMetadata(conn)
  if (!meta.settings) meta.settings = {}
  if (value === undefined) {
    meta.settings = removeFromRecord(meta.settings, key)
  } else {
    meta.settings[key] = value
  }
}

/** 设置 metadata.credentialExtras 中的字段。 */
export function setConnectionCredentialExtra(
  conn: ProviderConnection,
  key: string,
  value: string | number | undefined,
): void {
  const meta = ensureConnectionMetadata(conn)
  if (!meta.credentialExtras) meta.credentialExtras = {}
  if (value === undefined) {
    meta.credentialExtras = removeFromRecord(meta.credentialExtras, key)
  } else {
    meta.credentialExtras[key] = value
  }
}

/** 从 record 中移除指定 key（避免 dynamic delete lint）。 */
function removeFromRecord<T extends Record<string, unknown>>(
  record: T,
  key: string,
): T {
  const { [key]: _, ...rest } = record
  return rest as T
}
