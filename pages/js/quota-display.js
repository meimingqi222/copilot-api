// Provider-aware quota display helpers for the admin dashboard.
const QuotaDisplay = {
  OAUTH_PROVIDERS: new Set([
    "codex",
    "claude",
    "antigravity",
    "kimi",
    "xai",
    "minimax",
    "qoder",
    "qoder-cn",
    "lobsterai",
  ]),
  CYCLE_USAGE_PROVIDERS: new Set(["codex", "claude", "antigravity", "kimi"]),
  /** Providers with their own case in `buildRows`. */
  BESPOKE_ROW_PROVIDERS: new Set([
    "claude",
    "codex",
    "antigravity",
    "kimi",
    "minimax",
    "qoder",
    "qoder-cn",
    "codebuddy",
    "codebuddy-cn",
    "xai",
    "windsurf",
    "lobsterai",
    "trae-cn",
    "trae-global",
    "commandcode-plan",
    "factory",
    "zcode",
    "dimagent",
    "zed",
    "gemini",
  ]),
  /** Copilot's card keeps its premium-interaction counters. */
  LEGACY_COUNTER_PROVIDERS: new Set(["copilot"]),
  /** Qoder 默认窗口 id → i18n label（专属资源包用服务端标题）。 */
  QODER_WINDOW_LABEL_KEYS: {
    total: "quota.oauth.qoder.totalCredits",
    credits: "quota.oauth.qoder.credits",
    addon: "quota.oauth.qoder.addOn",
    shared: "quota.oauth.qoder.shared",
    "usage-limit": "quota.oauth.qoder.usageLimit",
  },

  displayPercent(remaining, mode = "remaining") {
    if (typeof remaining !== "number" || !Number.isFinite(remaining))
      return undefined
    const percent = Math.max(0, Math.min(100, remaining))
    return mode === "used" ? 100 - percent : percent
  },

  /**
   * Text percentage can exceed 100 (MiniMax's weekly window is boosted past its
   * base allowance); only the bar is clamped. Rewriting that honest number to
   * "100% remaining" hid the real headroom.
   */
  displayTextPercent(remaining, mode = "remaining") {
    if (typeof remaining !== "number" || !Number.isFinite(remaining))
      return undefined
    return mode === "used" ? Math.max(0, 100 - remaining) : remaining
  },

  applyDisplayMode(rows, mode, t) {
    const label = t(
      mode === "used" ? "system.quotaMode.used" : "system.quotaMode.remaining",
    )
    return rows.map((row) => {
      const displayPercent = this.displayPercent(row.remainingPercent, mode)
      if (displayPercent === undefined) return row
      const textPercent = this.displayTextPercent(
        row.valuePercent ?? row.remainingPercent,
        mode,
      )
      const percentText = `${label} ${Math.round(textPercent ?? displayPercent)}%`
      const next = { ...row, displayPercent, percentText }
      for (const key of ["valueText", "amountText"]) {
        if (typeof row[key] === "string" && /^\d+(?:\.\d+)?%$/.test(row[key])) {
          next[key] = percentText
        }
      }
      return next
    })
  },

  isOAuthProvider(provider) {
    return this.OAUTH_PROVIDERS.has(provider)
  },

  /**
   * Every provider without a bespoke renderer is drawn from its typed
   * `allowanceWindows`, so a new provider needs no entry in this file.
   */
  isAllowanceProvider(provider) {
    return (
      !this.BESPOKE_ROW_PROVIDERS.has(provider)
      && !this.LEGACY_COUNTER_PROVIDERS.has(provider)
    )
  },

  quotaWindowLabel(id, t) {
    if (typeof id !== "string" || !id) return t("quota.window.credits")
    if (id.startsWith("bonus-")) return t("quota.window.bonusExpiring")
    const key = `quota.window.${id.replace(/[^\w-]/g, "-")}`
    const label = t(key)
    return label === key ? id : label
  },

  formatQuotaValue(value, unit) {
    if (unit === "percent") return `${Math.round(value)}%`
    // StepCode 的积分是九位数级别；完整数字会把同一行的标签挤成省略号。
    // 百万以上用紧凑写法（106M / 200M）。
    const amount = this.normalizeNumber(value)
    if (unit === "credits" && amount !== undefined && Math.abs(amount) >= 1e6) {
      return new Intl.NumberFormat(undefined, {
        notation: "compact",
        maximumFractionDigits: 2,
      }).format(amount)
    }
    return this.formatCredits(value)
  },

  getDisplayType(provider) {
    if (provider === "kimi") return "count"
    if (provider === "codebuddy" || provider === "codebuddy-cn") return "count"
    if (provider === "xai") return "usd"
    if (this.isOAuthProvider(provider)) return "percent"
    return "copilot"
  },

  normalizeNumber(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string") {
      const parsed = Number(value.trim())
      if (Number.isFinite(parsed)) return parsed
    }
    return undefined
  },

  normalizeFraction(value) {
    const normalized = this.normalizeNumber(value)
    if (normalized !== undefined) {
      return normalized <= 1 ? normalized : normalized / 100
    }
    if (typeof value === "string" && value.trim().endsWith("%")) {
      const parsed = Number(value.trim().slice(0, -1))
      if (Number.isFinite(parsed)) return parsed / 100
    }
    return undefined
  },

  normalizeCentValue(value) {
    if (value === undefined || value === null) return undefined
    if (typeof value === "object" && !Array.isArray(value)) {
      return this.normalizeNumber(value.val)
    }
    return this.normalizeNumber(value)
  },

  formatUsdFromCents(cents) {
    if (cents === undefined || cents === null) return "N/A"
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      // "$" in every locale; zh-CN would otherwise print "US$".
      currencyDisplay: "narrowSymbol",
    }).format(cents / 100)
  },

  /** 积分只是个计数（不带货币符号），去掉多余小数位照实显示。 */
  formatCredits(value) {
    const amount = this.normalizeNumber(value)
    if (amount === undefined) return "N/A"
    return new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 2,
    }).format(amount)
  },

  formatCycleUsageCost(cost) {
    if (cost === undefined || cost === null || !Number.isFinite(cost)) {
      return "$0.00"
    }
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      // "$" in every locale; zh-CN would otherwise print "US$".
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cost)
  },

  getCycleUsageMap(details) {
    if (!details || typeof details !== "object") return new Map()
    const windows = details._quotaWindows
    if (!Array.isArray(windows)) return new Map()
    const map = new Map()
    for (const window of windows) {
      if (!window || typeof window !== "object" || !window.id) continue
      const usage = window.cycleUsage
      if (!usage || typeof usage !== "object") continue
      map.set(window.id, usage)
    }
    return map
  },

  attachCycleUsageToRows(rows, details, provider, t) {
    if (!this.CYCLE_USAGE_PROVIDERS.has(provider)) return rows
    const usageMap = this.getCycleUsageMap(details)
    if (usageMap.size === 0) return rows
    return rows.map((row) => {
      if (row.hideBar) return row
      const usage = usageMap.get(row.id)
      if (!usage || !Number.isFinite(usage.cost) || usage.cost <= 0) {
        return row
      }
      return {
        ...row,
        cycleUsageText: t("quota.oauth.cycleUsage", {
          cost: this.formatCycleUsageCost(usage.cost),
        }),
      }
    })
  },

  formatUnixSeconds(value) {
    if (!value) return ""
    const date = new Date(value * 1000)
    if (Number.isNaN(date.getTime())) return ""
    return date.toLocaleString(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
  },

  formatDateTimeValue(value) {
    if (value === undefined || value === null) return ""
    if (typeof value === "number" && Number.isFinite(value)) {
      return this.formatUnixSeconds(value)
    }
    const date = new Date(String(value))
    if (Number.isNaN(date.getTime())) return String(value)
    return date.toLocaleString(undefined, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
  },

  formatCodexResetLabel(resetAtSeconds) {
    if (!resetAtSeconds) return ""
    return this.formatUnixSeconds(resetAtSeconds)
  },

  getCodexMeta(details) {
    if (!details || typeof details !== "object") return null
    const meta = details._codexMeta
    if (!meta || typeof meta !== "object") return null
    return meta
  },

  formatCodexPlanType(planType, t) {
    const normalized =
      typeof planType === "string" ? planType.trim().toLowerCase() : ""
    if (!normalized) return null
    const key = `quota.oauth.codex.plan.${normalized.replaceAll("-", "")}`
    const translated = t(key)
    if (translated && translated !== key) return translated
    return planType
  },

  canResetCodexQuota(account) {
    const meta = this.getCodexMeta(account?.quotaInfo?.details)
    return (meta?.rateLimitResetCreditsAvailableCount ?? 0) > 0
  },

  getCodexPlanSummary(account, t) {
    const meta = this.getCodexMeta(account?.quotaInfo?.details)
    if (!meta) return null
    const planLabel = this.formatCodexPlanType(meta.planType, t)
    let expiryText = ""
    if (meta.subscriptionActiveUntil) {
      const date = new Date(meta.subscriptionActiveUntil)
      if (!Number.isNaN(date.getTime())) {
        const mm = String(date.getMonth() + 1).padStart(2, "0")
        const dd = String(date.getDate()).padStart(2, "0")
        const renewWord = t("quota.oauth.codex.renewSuffix") || "续期"
        expiryText = `${mm}/${dd} ${renewWord}`
      }
    }
    if (planLabel && expiryText) {
      return `${planLabel} · ${expiryText}`
    }
    return planLabel || expiryText || null
  },

  getQoderPlanSummary(account, t) {
    const block = account?.quotaInfo?.details?.qoder
    if (!block || typeof block !== "object") return null
    const plan =
      typeof block.plan === "string" && block.plan.trim() ?
        block.plan.trim()
      : ""
    let expiryText = ""
    const expiresAtMs = this.normalizeNumber(block.expiresAtMs)
    if (expiresAtMs !== undefined && expiresAtMs > 0) {
      const date = new Date(expiresAtMs)
      if (!Number.isNaN(date.getTime())) {
        const mm = String(date.getMonth() + 1).padStart(2, "0")
        const dd = String(date.getDate()).padStart(2, "0")
        const suffix = t("quota.oauth.qoder.renewSuffix")
        const word =
          suffix && suffix !== "quota.oauth.qoder.renewSuffix" ? suffix : ""
        expiryText = `${mm}/${dd}${word ? ` ${word}` : ""}`
      }
    }
    if (plan && expiryText) return `${plan} · ${expiryText}`
    return plan || expiryText || null
  },

  getCodexResetCreditsInfo(account, t) {
    const meta = this.getCodexMeta(account?.quotaInfo?.details)
    if (!meta) return null
    const count = meta.rateLimitResetCreditsAvailableCount
    if (count === null || count === undefined || count <= 0) return null
    const credits =
      Array.isArray(meta.rateLimitResetCredits) ?
        meta.rateLimitResetCredits
      : []
    let earliestExpiresAt = null
    const formattedCredits = []
    for (const [index, credit] of credits.entries()) {
      if (!credit || typeof credit !== "object") continue
      const exp = credit.expiresAt || credit.expires_at
      if (!exp) continue
      const date = new Date(exp)
      if (!Number.isNaN(date.getTime())) {
        if (
          !earliestExpiresAt
          || date.getTime() < earliestExpiresAt.getTime()
        ) {
          earliestExpiresAt = date
        }
      }
      formattedCredits.push({
        id: credit.id || index,
        index: index + 1,
        expiresText: this.formatDateTimeValue(exp),
      })
    }
    let earliestExpiryText = ""
    if (earliestExpiresAt) {
      const mm = String(earliestExpiresAt.getMonth() + 1).padStart(2, "0")
      const dd = String(earliestExpiresAt.getDate()).padStart(2, "0")
      const hh = String(earliestExpiresAt.getHours()).padStart(2, "0")
      const min = String(earliestExpiresAt.getMinutes()).padStart(2, "0")
      earliestExpiryText = `${mm}/${dd} ${hh}:${min}`
    }
    return {
      availableCount: count,
      availableCountText:
        t("quota.oauth.codex.resetsAvailable", { count }) || `${count} 次可用`,
      earliestExpiryText,
      credits: formattedCredits,
      error: meta.rateLimitResetCreditsError,
    }
  },

  /** Percent for the low-quota badge: one decimal under 1%, else whole numbers. */
  formatCriticalPercent(percent) {
    const p = this.normalizeNumber(percent)
    if (p === undefined) return "--"
    if (p > 0 && p < 1) return String(Math.max(0.1, Math.round(p * 10) / 10))
    return String(Math.round(p))
  },

  isCriticalQuota(row) {
    if (!row || row.hideBar) return false
    const p = row.remainingPercent
    return p !== undefined && p !== null && p >= 0 && p <= 10
  },

  getCodexPlanRows(account, t) {
    const meta = this.getCodexMeta(account?.quotaInfo?.details)
    if (!meta) return []
    const rows = []
    const planLabel = this.formatCodexPlanType(meta.planType, t)
    if (planLabel) {
      rows.push({
        id: "plan",
        label: t("quota.oauth.codex.planLabel"),
        valueText: planLabel,
        hideBar: true,
      })
    }
    if (meta.subscriptionActiveUntil) {
      rows.push({
        id: "subscription-expiry",
        label: t("quota.oauth.codex.expiresLabel"),
        valueText: this.formatDateTimeValue(meta.subscriptionActiveUntil),
        hideBar: true,
      })
    }
    if (
      meta.rateLimitResetCreditsAvailableCount !== null
      && meta.rateLimitResetCreditsAvailableCount !== undefined
    ) {
      rows.push({
        id: "reset-credits",
        label: t("quota.oauth.codex.resetCreditsLabel"),
        valueText: String(meta.rateLimitResetCreditsAvailableCount),
        hideBar: true,
      })
    }

    // Per-credit expiry rows (CPA shows each available reset credit's deadline).
    const credits =
      Array.isArray(meta.rateLimitResetCredits) ?
        meta.rateLimitResetCredits
      : []
    for (const [index, credit] of credits.entries()) {
      if (!credit || typeof credit !== "object") continue
      const expiresAt = credit.expiresAt || credit.expires_at
      if (!expiresAt) continue
      rows.push({
        id: `reset-credit-expiry-${credit.id || index}`,
        label: t("quota.oauth.codex.resetCreditNumber", { index: index + 1 }),
        valueText: this.formatDateTimeValue(expiresAt),
        amountText: t("quota.oauth.codex.resetCreditExpires"),
        hideBar: true,
      })
    }
    if (credits.length === 0 && meta.rateLimitResetCreditsError) {
      rows.push({
        id: "reset-credit-expiry-error",
        label: t("quota.oauth.codex.resetCreditsExpiryFailed"),
        valueText: String(meta.rateLimitResetCreditsError),
        hideBar: true,
      })
    }
    return rows
  },

  formatResetTime(resetAt, t) {
    if (!resetAt) return ""
    const resetMs = new Date(resetAt).getTime()
    if (Number.isNaN(resetMs)) return ""
    const deltaMs = resetMs - Date.now()
    if (deltaMs <= 0) return t("quota.oauth.resetAvailable")
    const totalMinutes = Math.max(1, Math.ceil(deltaMs / 60000))
    const days = Math.floor(totalMinutes / 1440)
    const hours = Math.floor((totalMinutes % 1440) / 60)
    const minutes = totalMinutes % 60
    if (days > 0) {
      return t("quota.oauth.resetInDays", { days, hours })
    }
    if (hours > 0) {
      return t("quota.oauth.resetInHours", { hours, minutes })
    }
    return t("quota.oauth.resetInMinutes", { minutes })
  },

  getBarColor(percent) {
    if (percent === undefined || percent === null) {
      return "bg-[var(--apple-green)]"
    }
    if (percent < 20) return "bg-[var(--apple-red)]"
    if (percent < 50) return "bg-[var(--apple-orange)]"
    return "bg-[var(--apple-green)]"
  },

  buildRows(account, t) {
    const provider = account.provider || "copilot"
    const info = account.quotaInfo
    if (!info) return []

    let rows
    switch (provider) {
      case "claude": {
        rows = this.buildClaudeRows(info.details, t)

        break
      }
      case "codex": {
        rows = this.buildCodexRows(info.details, t)

        break
      }
      case "antigravity": {
        rows = this.buildAntigravityRows(info.details, t)

        break
      }
      case "kimi": {
        rows = this.buildKimiRows(info.details, t)

        break
      }
      case "minimax": {
        rows = this.buildMinimaxRows(info.details, t)

        break
      }
      case "qoder":
      case "qoder-cn": {
        rows = this.buildQoderRows(info, t)

        break
      }
      case "codebuddy":
      case "codebuddy-cn": {
        rows = this.buildCodebuddyRows(info.details, t)

        break
      }
      case "xai": {
        rows = this.buildXaiRows(info.details, t)

        break
      }
      case "windsurf": {
        rows = this.buildWindsurfRows(info.details, t)

        break
      }
      case "lobsterai": {
        rows = this.buildLobsteraiRows(info.details, t)

        break
      }
      case "trae-cn": {
        rows = this.buildTraeRows(info, provider, t)
        break
      }
      case "trae-global": {
        rows = this.buildTraeRows(info, provider, t)
        break
      }
      case "commandcode-plan":
      case "factory":
      case "zcode":
      case "dimagent":
      case "zed":
      case "gemini": {
        const key = provider === "commandcode-plan" ? "commandcode" : provider
        rows = this.buildOAuthWindowsRows(info.details, key, t)

        break
      }
      default: {
        rows =
          this.isAllowanceProvider(provider) ?
            this.buildAllowanceRows(info, t)
          : this.buildCopilotRows(info, t)
      }
    }

    return this.attachCycleUsageToRows(rows, info.details, provider, t)
  },

  /**
   * Rows from the provider's typed allowance windows. A window with `used` or
   * a positive `total` gets a bar; a bare balance is reported without one
   * rather than inventing a denominator.
   */
  buildAllowanceRows(info, t) {
    const windows =
      Array.isArray(info?.allowanceWindows) ? info.allowanceWindows : []
    const rows = []
    for (const [index, window] of windows.entries()) {
      if (!window || typeof window !== "object") continue
      const remaining = this.normalizeNumber(window.remaining)
      const total = this.normalizeNumber(window.total)
      const used = this.normalizeNumber(window.used)
      const unit = typeof window.unit === "string" ? window.unit : undefined
      let remainingPercent
      if (used !== undefined) {
        remainingPercent =
          Math.round(Math.max(0, Math.min(100, (1 - used) * 100)) * 100) / 100
      } else if (total !== undefined && total > 0 && remaining !== undefined) {
        remainingPercent =
          Math.round(
            Math.max(0, Math.min(100, (remaining / total) * 100)) * 100,
          ) / 100
      }
      const valueText =
        remaining === undefined ?
          used !== undefined && unit === "percent" ?
            `${Math.round(Math.max(0, Math.min(100, (1 - used) * 100)))}%`
          : "--"
        : total !== undefined ?
          `${this.formatQuotaValue(remaining, unit)} / ${this.formatQuotaValue(total, unit)}`
        : this.formatQuotaValue(remaining, unit)
      const resetAtMs =
        this.normalizeNumber(window.resetsAtMs)
        ?? this.normalizeNumber(window.expiresAtMs)
      rows.push({
        id: window.id ?? `window-${index + 1}`,
        label: this.quotaWindowLabel(window.id, t),
        remainingPercent,
        valueText,
        hideBar: remainingPercent === undefined,
        priority: window.priority === true,
        resetText: resetAtMs ? this.formatResetTime(resetAtMs, t) : "",
      })
    }
    return rows
  },

  buildClaudeRows(details, t) {
    if (!details || typeof details !== "object") return []
    const rows = []
    const windows = [
      ["five_hour", "quota.oauth.claude.fiveHour"],
      ["seven_day", "quota.oauth.claude.sevenDay"],
      ["seven_day_oauth_apps", "quota.oauth.claude.sevenDayOAuth"],
      ["seven_day_opus", "quota.oauth.claude.sevenDayOpus"],
      ["seven_day_sonnet", "quota.oauth.claude.sevenDaySonnet"],
      ["seven_day_cowork", "quota.oauth.claude.sevenDayCowork"],
    ]

    for (const [key, labelKey] of windows) {
      const window = details[key]
      if (!window || typeof window.utilization !== "number") continue
      const usedPercent = Math.max(0, Math.min(100, window.utilization * 100))
      rows.push({
        id: key,
        label: t(labelKey),
        remainingPercent: Math.max(0, 100 - usedPercent),
        valueText: `${Math.round(100 - usedPercent)}%`,
        resetText: this.formatResetTime(window.resets_at, t),
      })
    }

    const extra = details.extra_usage
    if (extra?.is_enabled) {
      const used = this.normalizeNumber(extra.used_credits) ?? 0
      const limit = this.normalizeNumber(extra.monthly_limit) ?? 0
      rows.push({
        id: "extra_usage",
        label: t("quota.oauth.claude.extraUsage"),
        valueText: `$${(used / 100).toFixed(2)} / $${(limit / 100).toFixed(2)}`,
        hideBar: true,
      })
    }

    return rows
  },

  collectCodexWindows(limitInfo, primaryKey, secondaryKey) {
    if (!limitInfo) return []
    const windows = []
    const primary = limitInfo.primary_window ?? limitInfo.primaryWindow
    const secondary = limitInfo.secondary_window ?? limitInfo.secondaryWindow
    if (primary) {
      windows.push({ window: primary, labelKey: primaryKey })
    }
    if (secondary) {
      windows.push({ window: secondary, labelKey: secondaryKey })
    }
    return windows
  },

  buildCodexRowsFromMeta(meta, t) {
    if (!meta?.windows?.length) return []
    return meta.windows.map((window) => {
      const used = window.usedPercent
      const clampedUsed =
        used === null || used === undefined ?
          null
        : Math.max(0, Math.min(100, used))
      const remaining =
        clampedUsed === null ? undefined : (
          Math.max(0, Math.min(100, 100 - clampedUsed))
        )
      const label =
        window.labelKey ? t(window.labelKey, window.labelParams) : window.label
      const resetText = this.formatCodexResetLabel(window.resetAtSeconds)
      return {
        id: window.id,
        label,
        remainingPercent: remaining,
        valueText: remaining === undefined ? "--" : `${Math.round(remaining)}%`,
        resetText,
      }
    })
  },

  buildCodexRows(details, t) {
    if (!details || typeof details !== "object") return []
    const meta = this.getCodexMeta(details)
    if (meta?.windows?.length) {
      return this.buildCodexRowsFromMeta(meta, t)
    }
    if (details._quotaWindows?.length) {
      return this.buildCodexRowsFromMeta({ windows: details._quotaWindows }, t)
    }

    const rows = []
    const sources = [
      {
        info: details.rate_limit ?? details.rateLimit,
        primaryKey: "quota.oauth.codex.fiveHour",
        secondaryKey: "quota.oauth.codex.weekly",
        prefix: "code",
      },
      {
        info: details.code_review_rate_limit ?? details.codeReviewRateLimit,
        primaryKey: "quota.oauth.codex.codeReviewFiveHour",
        secondaryKey: "quota.oauth.codex.codeReviewWeekly",
        prefix: "review",
      },
    ]

    for (const source of sources) {
      for (const entry of this.collectCodexWindows(
        source.info,
        source.primaryKey,
        source.secondaryKey,
      )) {
        const usedPercent = this.normalizeNumber(
          entry.window.used_percent ?? entry.window.usedPercent,
        )
        if (usedPercent === undefined) continue
        const clampedUsed = Math.max(0, Math.min(100, usedPercent))
        rows.push({
          id: `${source.prefix}-${entry.labelKey}`,
          label: t(entry.labelKey),
          remainingPercent: Math.max(0, 100 - clampedUsed),
          valueText: `${Math.round(100 - clampedUsed)}%`,
        })
      }
    }

    const additional =
      details.additional_rate_limits ?? details.additionalRateLimits ?? []
    for (const [index, item] of additional.entries()) {
      const limitInfo = item.rate_limit ?? item.rateLimit
      const name =
        item.limit_name
        ?? item.limitName
        ?? item.metered_feature
        ?? item.meteredFeature
        ?? `additional-${index + 1}`
      for (const entry of this.collectCodexWindows(
        limitInfo,
        "quota.oauth.codex.additionalFiveHour",
        "quota.oauth.codex.additionalWeekly",
      )) {
        const usedPercent = this.normalizeNumber(
          entry.window.used_percent ?? entry.window.usedPercent,
        )
        if (usedPercent === undefined) continue
        const clampedUsed = Math.max(0, Math.min(100, usedPercent))
        const labelKey = entry.labelKey
        rows.push({
          id: `additional-${index}-${labelKey}`,
          label: t(labelKey, { name }),
          remainingPercent: Math.max(0, 100 - clampedUsed),
          valueText: `${Math.round(100 - clampedUsed)}%`,
        })
      }
    }

    return rows
  },

  buildAntigravityRows(details, t) {
    if (!details || typeof details !== "object") return []
    const rows = []
    for (const group of details.groups ?? []) {
      const groupLabel =
        group.displayName
        ?? group.display_name
        ?? t("quota.oauth.antigravity.group")
      for (const bucket of group.buckets ?? []) {
        const fraction = this.normalizeFraction(
          bucket.remainingFraction ?? bucket.remaining_fraction,
        )
        const bucketId =
          bucket.bucketId ?? bucket.bucket_id ?? bucket.window ?? "bucket"
        const bucketLabel =
          bucket.displayName
          ?? bucket.display_name
          ?? bucketId
          ?? t("quota.oauth.antigravity.bucket")
        rows.push({
          id: `${groupLabel}-${bucketId}`,
          label: `${groupLabel}: ${bucketLabel}`,
          remainingPercent:
            fraction !== undefined ?
              Math.max(0, Math.min(100, fraction * 100))
            : undefined,
          valueText:
            fraction !== undefined ?
              `${Math.round(Math.max(0, Math.min(100, fraction * 100)))}%`
            : "N/A",
          resetText: this.formatResetTime(
            bucket.resetTime ?? bucket.reset_time,
            t,
          ),
        })
      }
    }
    return rows
  },

  buildKimiRows(details, t) {
    if (!details || typeof details !== "object") return []
    const rows = []
    const items = [...(details.limits ?? [])]
    if (details.usage) {
      items.unshift({
        id: "summary",
        title: t("quota.oauth.kimi.usage"),
        detail: details.usage,
      })
    }

    for (const [index, item] of items.entries()) {
      const data = item.detail ?? item
      const limit = this.normalizeNumber(data.limit)
      const remaining = this.normalizeNumber(data.remaining)
      const used =
        this.normalizeNumber(data.used)
        ?? (limit !== undefined && remaining !== undefined ?
          Math.max(0, limit - remaining)
        : undefined)
      if (remaining === undefined && used === undefined) continue
      const rowId =
        item.id
        ?? (details.usage && index === 0 ?
          "summary"
        : `limit-${details.usage ? index - 1 : index}`)
      rows.push({
        id: rowId,
        label: item.title ?? item.name ?? t("quota.oauth.kimi.limit"),
        remaining,
        total: limit,
        used,
        valueText:
          limit !== undefined ?
            `${remaining ?? "N/A"} / ${limit}`
          : String(remaining ?? "N/A"),
        remainingPercent:
          limit && limit > 0 && remaining !== undefined ?
            Math.max(0, Math.min(100, (remaining / limit) * 100))
          : undefined,
      })
    }
    return rows
  },

  /**
   * MiniMax Code 的钱分两笔：Token Plan 的额度窗口来自 `coding_plan/remains`
   * （`general` 桶带两个窗口：5 小时滚动 + 每周），积分（Credits）则来自
   * `get_membership_info`。窗口的 remainingPercent 已按 `weekly_boost_permille`
   * 放大过（周窗口可超过 100%），所以只夹到 100 做进度条，文字照实显示。
   *
   * 没有订阅的账号只有积分这一行：积分是余额而不是窗口占比，所以不画进度条
   * （没有分母可画），照实报数。
   */
  buildMinimaxRows(details, t) {
    if (!details || typeof details !== "object") return []
    const block = details.minimax
    if (!block || typeof block !== "object") return []
    const rows = []
    const windows = Array.isArray(block.windows) ? block.windows : []
    for (const window of windows) {
      if (!window || typeof window !== "object") continue
      const unlimited = window.unlimited === true
      const percent = this.normalizeNumber(window.remainingPercent)
      if (percent === undefined && !unlimited) continue
      const remaining = this.normalizeNumber(window.remaining)
      const total = this.normalizeNumber(window.total)
      rows.push({
        id: `minimax-${window.key ?? "window"}`,
        label: t(`quota.oauth.minimax.${window.key ?? "interval"}`),
        remainingPercent:
          unlimited ? undefined : Math.max(0, Math.min(100, percent ?? 0)),
        valuePercent: unlimited ? undefined : percent,
        remaining,
        total,
        valueText:
          unlimited ? t("quota.unlimited") : `${Math.round(percent ?? 0)}%`,
        amountText:
          !unlimited && remaining !== undefined && total !== undefined ?
            `${Math.round(remaining)} / ${Math.round(total)}`
          : undefined,
        hideBar: unlimited,
        resetText: this.formatResetTime(window.resetsAtMs, t),
      })
    }
    const credits = this.buildMinimaxCreditRow(block.credits, t)
    if (credits) rows.push(credits)
    return rows
  },

  /** 积分行：余额本身没有总额可算占比，所以只报数。 */
  buildMinimaxCreditRow(credits, t) {
    if (!credits || typeof credits !== "object") return undefined
    const total = this.normalizeNumber(credits.total)
    if (total === undefined) return undefined
    const free = this.normalizeNumber(credits.free)
    const purchased = this.normalizeNumber(credits.purchased)
    return {
      id: "minimax-credits",
      label: t("quota.oauth.minimax.credits"),
      remaining: total,
      valueText: this.formatCredits(total),
      amountText:
        free !== undefined && purchased !== undefined && purchased > 0 ?
          t("quota.oauth.minimax.creditsBreakdown", {
            free: this.formatCredits(free),
            purchased: this.formatCredits(purchased),
          })
        : undefined,
      hideBar: true,
    }
  },

  buildTraeRows(info, provider, t) {
    const block = info.details?.[provider] || {}
    const enterprise = block.plan === "Enterprise"
    const labelKey =
      enterprise ? "quota.oauth.trae.seatUsage"
      : provider === "trae-global" ? "quota.oauth.trae.dollarUsage"
      : "quota.oauth.trae-cn.credits"
    const windows = Array.isArray(block.windows) ? block.windows : []
    const rows = []
    // Reporting-only credits must never stand in for a missing/unlimited seat pool.
    if (
      enterprise
      && (info.unlimited || !windows.some((w) => w?.name === "Seat Usage"))
    ) {
      rows.push({
        id: `${provider}-seat`,
        label: t(labelKey),
        valueText: t(info.unlimited ? "quota.unlimited" : "quota.noData"),
        hideBar: true,
      })
    }
    for (const [index, window] of windows.entries()) {
      if (!window || typeof window !== "object") continue
      const used = this.normalizeNumber(window.usedPercent)
      const remaining =
        used === undefined ? undefined : Math.max(0, Math.min(100, 100 - used))
      rows.push({
        id: `${provider}-${index}`,
        label: t(
          window.aside ? "quota.oauth.trae.asideCredits"
          : window.name === "Credits" ? "quota.oauth.trae-cn.credits"
          : window.name === "Seat Usage" ? "quota.oauth.trae.seatUsage"
          : labelKey,
        ),
        ...(remaining === undefined ?
          { valueText: t("quota.oauth.trae-cn.usageUnknown"), hideBar: true }
        : {
            remainingPercent: remaining,
            valueText: `${Math.round(remaining)}%`,
          }),
        ...(typeof window.display === "string" && window.display ?
          { amountText: window.display }
        : {}),
      })
    }
    if (rows.length > 0 || info.unlimited) return rows
    const total =
      !enterprise && provider === "trae-cn" ?
        this.normalizeNumber(block.credits?.total)
      : undefined
    return [
      {
        id: `${provider}-${
          enterprise ? "seat"
          : provider === "trae-cn" ? "credits"
          : "usage"
        }`,
        label: t(labelKey),
        valueText:
          total !== undefined ?
            t("quota.oauth.trae-cn.usageUnknown")
          : t("quota.noData"),
        ...(total !== undefined ?
          {
            amountText: t("quota.oauth.trae-cn.knownTotal", {
              count: this.formatCredits(total),
            }),
          }
        : {}),
        hideBar: true,
      },
    ]
  },

  /**
   * 通用 OAuth provider 窗口渲染（commandcode / factory / zcode / dimagent）：
   * 读 `details[<key>].windows`，每项用已算好的 usedPercent / display。
   */
  buildOAuthWindowsRows(details, key, t) {
    if (!details || typeof details !== "object") return []
    const block = details[key]
    if (!block || typeof block !== "object") return []
    if (key === "zcode" && block.planStatus === "inactive") {
      return [
        {
          id: "zcode-plan",
          label: t("quota.zcode.claimLabel"),
          valueText: t("quota.zcode.noActivePlan"),
          hideBar: true,
        },
      ]
    }
    const windows = Array.isArray(block.windows) ? block.windows : []
    const rows = []
    for (const [index, window] of windows.entries()) {
      if (!window || typeof window !== "object") continue
      const usedPercent = this.normalizeNumber(window.usedPercent)
      if (usedPercent === undefined) continue
      const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
      rows.push({
        id: `${key}-${index}`,
        label: window.name || key,
        remainingPercent,
        valueText: `${Math.round(remainingPercent)}%`,
        amountText:
          typeof window.display === "string" && window.display ?
            window.display
          : undefined,
      })
    }
    return rows
  },

  /**
   * LobsterAI 积分：只报钱包余额，不把 /api/user/quota 的免费窗口画成进度条。
   * details.lobsterai = { host, plan, subscriptionStatus, user, credits }。
   * expiresAt 是 epoch 毫秒。
   */
  buildLobsteraiRows(details, t) {
    if (!details || typeof details !== "object") return []
    const block = details.lobsterai
    if (!block || typeof block !== "object") return []
    const credits = block.credits
    const remaining = this.normalizeNumber(credits?.remaining)
    if (remaining === undefined) return []
    const expiresAt = this.normalizeNumber(credits?.expiresAt)
    return [
      {
        id: "lobsterai-credits",
        label: t("quota.oauth.lobsterai.credits"),
        remaining,
        valueText: this.formatCredits(remaining),
        amountText:
          expiresAt !== undefined ?
            new Date(expiresAt).toLocaleString(undefined, {
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            })
          : undefined,
        hideBar: true,
      },
    ]
  },

  /**
   * Qoder 的额度来自 `sash/api/v2/me/usage` 的 `qoderUsage`：依次扣减的池
   * 合并成 `Total credits` 主窗口，各池与专属资源包（aside）单独列出；
   * 旧快照没有 `details.qoder` 时回退到 typed allowanceWindows。
   */
  buildQoderRows(info, t) {
    const details = info?.details
    const block =
      details && typeof details === "object" ? details.qoder : undefined
    const windows =
      block && typeof block === "object" && Array.isArray(block.windows) ?
        block.windows
      : []
    const rows = []
    for (const [index, window] of windows.entries()) {
      if (!window || typeof window !== "object") continue
      const id = typeof window.id === "string" ? window.id : ""
      const usedPercent = this.normalizeNumber(window.usedPercent)
      const used = this.normalizeNumber(window.used)
      const total = this.normalizeNumber(window.total)
      if (usedPercent === undefined && used === undefined) continue
      const remainingPercent =
        usedPercent === undefined ? undefined : (
          Math.max(0, Math.min(100, 100 - usedPercent))
        )
      const remaining =
        (
          total !== undefined
          && used !== undefined
          && (total > 0 || usedPercent === 100)
        ) ?
          Math.max(0, total - used)
        : undefined
      let label =
        typeof window.name === "string" && window.name ?
          window.name
        : t("quota.oauth.qoder.credits")
      const labelKey = this.QODER_WINDOW_LABEL_KEYS[id]
      if (labelKey) {
        const translated = t(labelKey)
        if (translated && translated !== labelKey) label = translated
      }
      let amountText =
        typeof window.display === "string" && window.display ?
          window.display
        : undefined
      // 专属资源包的到期时间单独占一行，避免长标题被挤成省略号。
      let noteText = ""
      const expiresAtMs = this.normalizeNumber(window.expiresAtMs)
      if (expiresAtMs !== undefined && expiresAtMs > 0) {
        const expiresKey = t("quota.oauth.qoder.expiresOn", {
          date: this.formatUnixSeconds(expiresAtMs / 1000),
        })
        if (expiresKey && expiresKey !== "quota.oauth.qoder.expiresOn") {
          noteText = expiresKey
        }
      }
      const resetsAtMs = this.normalizeNumber(window.resetsAtMs)
      rows.push({
        id: id ? `qoder-${id}` : `qoder-${index}`,
        label,
        remainingPercent,
        remaining,
        total,
        valueText:
          remainingPercent === undefined ? "N/A" : (
            `${Math.round(remainingPercent)}%`
          ),
        amountText,
        noteText,
        hideBar: window.aside === true,
        resetText: resetsAtMs ? this.formatResetTime(resetsAtMs, t) : "",
      })
    }
    if (rows.length > 0) return rows
    if (
      Array.isArray(info?.allowanceWindows)
      && info.allowanceWindows.length > 0
    ) {
      return this.buildAllowanceRows(info, t)
    }
    if (
      block
      && typeof block === "object"
      && typeof block.plan === "string"
      && block.plan.trim()
    ) {
      rows.push({
        id: "qoder-plan",
        label: t("quota.oauth.qoder.plan"),
        valueText: block.plan.trim(),
        hideBar: true,
      })
    }
    return rows
  },

  buildCodebuddyRows(details, t) {
    if (!details || typeof details !== "object") return []
    const remain = this.normalizeNumber(details.remain)
    const total = this.normalizeNumber(details.size)
    const used =
      this.normalizeNumber(details.used)
      ?? (total !== undefined && remain !== undefined ?
        Math.max(0, total - remain)
      : undefined)
    if (remain === undefined && used === undefined) return []
    const rows = [
      {
        id: "credits",
        label: t("quota.oauth.codebuddy.credits"),
        remaining: remain,
        total,
        used,
        valueText:
          total !== undefined ?
            `${this.formatCredits(remain)} / ${this.formatCredits(total)}`
          : this.formatCredits(remain),
        remainingPercent:
          total && total > 0 && remain !== undefined ?
            Math.max(0, Math.min(100, (remain / total) * 100))
          : undefined,
      },
    ]
    const packs = this.normalizeNumber(details.packs)
    if (packs !== undefined) {
      rows.push({
        id: "packs",
        label: t("quota.oauth.codebuddy.packages"),
        valueText: String(packs),
        hideBar: true,
      })
    }
    return rows
  },

  buildXaiProductUsageRows(config, t) {
    const raw =
      config.productUsage ?? config.product_usage ?? config.productUsages
    if (!Array.isArray(raw)) return []
    const rows = []
    for (const [index, item] of raw.entries()) {
      if (!item || typeof item !== "object") continue
      const product =
        typeof item.product === "string" && item.product.trim() ?
          item.product.trim()
        : `product-${index + 1}`
      const usedPercent = this.normalizeNumber(
        item.usagePercent ?? item.usage_percent,
      )
      if (usedPercent === undefined) continue
      const clampedUsed = Math.max(0, Math.min(100, usedPercent))
      const remainingPercent = Math.max(0, Math.min(100, 100 - clampedUsed))
      // Friendly labels for common xAI product buckets (API vs Grok CLI).
      const productKey = product.toLowerCase()
      let label = t("quota.oauth.xai.productUsage", { product })
      if (productKey.includes("api")) {
        label = t("quota.oauth.xai.apiUsage")
      } else if (
        productKey.includes("cli")
        || productKey.includes("grok")
        || productKey.includes("shell")
      ) {
        label = t("quota.oauth.xai.cliUsage")
      }
      rows.push({
        id: `xai-product-${productKey.replaceAll(/[^a-z0-9]+/g, "-")}`,
        label,
        // Keep the row in the same remaining-percentage vocabulary as every
        // other provider; the global Used/Remaining toggle then applies here
        // too instead of leaving a hard-coded "used" figure on screen.
        valueText: `${(100 - clampedUsed).toFixed(1)}%`,
        remainingPercent,
      })
    }
    return rows
  },

  resolveXaiPlanLabel(monthlyLimitCents, t) {
    if (monthlyLimitCents === undefined || monthlyLimitCents === null) {
      return null
    }
    // CPA maps monthly credit tiers to plan names.
    const dollars = monthlyLimitCents / 100
    if (dollars >= 200) return t("quota.oauth.xai.planSuperGrokHeavy")
    if (dollars >= 30) return t("quota.oauth.xai.planSuperGrok")
    if (dollars > 0) return t("quota.oauth.xai.planBasic")
    return null
  },

  buildXaiRows(details, t) {
    if (!details || typeof details !== "object") return []
    const config = details.config
    if (!config || typeof config !== "object") return []

    const monthlyLimit = this.normalizeCentValue(
      config.monthlyLimit ?? config.monthly_limit,
    )
    const used = this.normalizeCentValue(config.used)
    const onDemandCap = this.normalizeCentValue(
      config.onDemandCap ?? config.on_demand_cap,
    )
    const onDemandUsed = this.normalizeCentValue(
      config.onDemandUsed ?? config.on_demand_used,
    )
    const rows = []

    const creditUsagePercent = this.normalizeNumber(
      config.creditUsagePercent ?? config.credit_usage_percent,
    )
    const currentPeriod =
      (config.currentPeriod && typeof config.currentPeriod === "object" ?
        config.currentPeriod
      : null)
      || (config.current_period && typeof config.current_period === "object" ?
        config.current_period
      : null)
    const monthlyPeriodEnd =
      config.monthlyBillingPeriodEnd
      ?? config.monthly_billing_period_end
      ?? config.billingPeriodEnd
      ?? config.billing_period_end
    const weeklyPeriodEnd =
      currentPeriod?.end ?? config.billingPeriodEnd ?? config.billing_period_end

    const planLabel = this.resolveXaiPlanLabel(monthlyLimit, t)
    if (planLabel) {
      rows.push({
        id: "xai-plan",
        label: t("quota.oauth.xai.planLabel"),
        valueText: planLabel,
        hideBar: true,
      })
    }

    // Weekly / rolling credits (Grok CLI style) first — matches CPA card order.
    if (creditUsagePercent !== undefined) {
      const usedPercent = Math.max(0, Math.min(100, creditUsagePercent))
      const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
      rows.push({
        id: "weekly-credits",
        label: t("quota.oauth.xai.weeklyCredits"),
        // Same remaining-percentage vocabulary as every other row so the
        // global Used/Remaining toggle rewrites it too.
        valueText: `${(100 - usedPercent).toFixed(1)}%`,
        remainingPercent,
        resetText: this.formatResetTime(weeklyPeriodEnd, t),
      })
    }

    // Per-product breakdown (API usage / Grok CLI usage, etc.)
    rows.push(...this.buildXaiProductUsageRows(config, t))

    // Pay-as-you-go with progress when cap is set.
    if (onDemandCap !== undefined) {
      if (onDemandCap > 0) {
        const usedOnDemand =
          onDemandUsed
          ?? (monthlyLimit !== undefined && used !== undefined ?
            Math.max(0, used - monthlyLimit)
          : undefined)
        const remainingOnDemand =
          usedOnDemand !== undefined ?
            Math.max(0, onDemandCap - usedOnDemand)
          : undefined
        const remainingPercent =
          usedOnDemand !== undefined ?
            Math.max(
              0,
              Math.min(100, ((onDemandCap - usedOnDemand) / onDemandCap) * 100),
            )
          : undefined
        rows.push({
          id: "pay-as-you-go",
          label: t("quota.oauth.xai.payAsYouGo"),
          valueText:
            remainingPercent !== undefined ?
              `${Math.round(remainingPercent)}%`
            : t("quota.oauth.xai.payAsYouGoEnabled", {
                cap: this.formatUsdFromCents(onDemandCap),
              }),
          amountText:
            remainingOnDemand !== undefined ?
              `${this.formatUsdFromCents(remainingOnDemand)} / ${this.formatUsdFromCents(onDemandCap)}`
            : this.formatUsdFromCents(onDemandCap),
          remainingPercent,
        })
      } else {
        rows.push({
          id: "pay-as-you-go",
          label: t("quota.oauth.xai.payAsYouGo"),
          valueText: t("quota.oauth.xai.payAsYouGoDisabled"),
          hideBar: true,
        })
      }
    }

    if (monthlyLimit !== undefined || used !== undefined) {
      const remainingCents =
        monthlyLimit !== undefined && used !== undefined ?
          Math.max(0, monthlyLimit - used)
        : undefined
      const remainingPercent =
        monthlyLimit && monthlyLimit > 0 && used !== undefined ?
          Math.max(
            0,
            Math.min(100, ((monthlyLimit - used) / monthlyLimit) * 100),
          )
        : undefined
      rows.push({
        id: "monthly-credits",
        label: t("quota.oauth.xai.monthlyCredits"),
        remainingCents,
        totalCents: monthlyLimit,
        usedCents: used,
        valueText:
          remainingPercent !== undefined ?
            `${Math.round(remainingPercent)}%`
          : "--",
        amountText:
          monthlyLimit !== undefined && remainingCents !== undefined ?
            `${this.formatUsdFromCents(remainingCents)} / ${this.formatUsdFromCents(monthlyLimit)}`
          : this.formatUsdFromCents(remainingCents),
        remainingPercent,
        resetText: this.formatResetTime(monthlyPeriodEnd, t),
      })
    }

    return rows
  },

  buildWindsurfRows(details, t) {
    if (!details || typeof details !== "object") return []
    const rows = []
    const plan =
      typeof details.plan === "string" && details.plan.trim() ?
        details.plan.trim()
      : undefined
    if (plan) {
      rows.push({
        id: "windsurf-plan",
        label: t("quota.oauth.windsurf.planLabel"),
        valueText: plan,
        hideBar: true,
      })
    }
    const windows = [
      {
        id: "daily",
        labelKey: "quota.oauth.windsurf.daily",
        used: details.dailyUsedPercent,
        resetAt: details.dailyResetAt,
      },
      {
        id: "weekly",
        labelKey: "quota.oauth.windsurf.weekly",
        used: details.weeklyUsedPercent,
        resetAt: details.weeklyResetAt,
      },
    ]
    for (const window of windows) {
      const usedPercent = this.normalizeNumber(window.used)
      if (usedPercent === undefined) continue
      const remaining = 100 - Math.max(0, Math.min(100, usedPercent))
      rows.push({
        id: `windsurf-${window.id}`,
        label: t(window.labelKey),
        remainingPercent: remaining,
        valueText: `${Math.round(remaining)}%`,
        resetText: this.formatUnixSeconds(window.resetAt),
      })
    }
    const overage = this.normalizeNumber(details.overageCredits)
    if (overage !== undefined && overage > 0) {
      rows.push({
        id: "windsurf-overage",
        label: t("quota.oauth.windsurf.overage"),
        valueText: `${overage.toFixed(2)} ACU`,
        hideBar: true,
      })
    }
    return rows
  },

  buildCopilotRows(info, t) {
    const rows = []
    if (info.premiumInteractionsRemaining !== undefined) {
      rows.push({
        id: "premium",
        label: t("quota.premium"),
        remaining: info.premiumInteractionsRemaining,
        total: info.premiumInteractionsTotal,
        valueText: `${info.premiumInteractionsRemaining ?? "N/A"} / ${info.premiumInteractionsTotal ?? "N/A"}`,
        remainingPercent:
          info.premiumInteractionsTotal ?
            (info.premiumInteractionsRemaining / info.premiumInteractionsTotal)
            * 100
          : undefined,
      })
    }
    if (info.chatRemaining !== undefined || info.unlimited) {
      rows.push({
        id: "chat",
        label: t("quota.chat"),
        valueText:
          info.unlimited ?
            t("quota.unlimited")
          : String(info.chatRemaining ?? "N/A"),
        hideBar: info.unlimited,
      })
    }
    if (info.completionsRemaining !== undefined || info.unlimited) {
      rows.push({
        id: "completions",
        label: t("quota.completions"),
        valueText:
          info.unlimited ?
            t("quota.unlimited")
          : String(info.completionsRemaining ?? "N/A"),
        hideBar: true,
      })
    }
    return rows
  },

  formatSummary(account, t) {
    if (account.supportsQuota === false) return t("quota.unavailable")
    const info = account.quotaInfo
    if (!info) return t("quota.noData")

    if (
      account.provider === "zcode"
      && info.details?.zcode?.planStatus === "inactive"
    ) {
      return t("quota.zcode.noActivePlan")
    }

    if (info.unlimited) return t("quota.unlimited")

    const provider = account.provider || "copilot"
    if (provider === "trae-cn" || provider === "trae-global") {
      const row = this.buildRows(account, t)[0]
      return row?.hideBar ?
          [row.amountText, row.valueText].filter(Boolean).join(" · ")
        : row?.amountText || row?.valueText || t("quota.noData")
    }
    if (provider === "kimi") {
      if (info.chatRemaining !== undefined && info.chatTotal !== undefined) {
        return `${info.chatRemaining} / ${info.chatTotal}`
      }
      return t("quota.noData")
    }
    if (provider === "xai") {
      if (info.chatRemaining !== undefined && info.chatTotal !== undefined) {
        return `${this.formatUsdFromCents(info.chatRemaining)} / ${this.formatUsdFromCents(info.chatTotal)}`
      }
      if (info.premiumInteractionsRemaining !== undefined) {
        return `${Math.round(info.premiumInteractionsRemaining)}%`
      }
      return t("quota.noData")
    }
    if (this.isOAuthProvider(provider)) {
      // LobsterAI 只有一笔积分余额（无窗口占比），照实报余额而不是编百分比。
      if (provider === "lobsterai") {
        const credits = this.normalizeNumber(
          info.details?.lobsterai?.credits?.remaining,
        )
        if (credits !== undefined) {
          return t("quota.oauth.lobsterai.creditsValue", {
            count: this.formatCredits(credits),
          })
        }
        return t("quota.noData")
      }
      // Qoder 卡片摘要直接报「已用 / 总量」，与 Qoder 自己面板的口径一致。
      if (provider === "qoder" || provider === "qoder-cn") {
        const rows = this.buildRows(account, t)
        const row = rows.find((item) => !item.hideBar) ?? rows[0]
        if (!row) return t("quota.noData")
        return [row.amountText || row.valueText, row.resetText]
          .filter(Boolean)
          .join(" · ")
      }
      // MiniMax 没有订阅时卡片上只有积分：那是余额，不是某个窗口的百分比，
      // 报成百分比就是编数。
      if (
        provider === "minimax"
        && info.premiumInteractionsRemaining === undefined
      ) {
        const credits = this.normalizeNumber(
          info.details?.minimax?.credits?.total,
        )
        if (credits !== undefined) {
          return t("quota.oauth.minimax.creditsValue", {
            count: this.formatCredits(credits),
          })
        }
      }
      if (
        provider === "minimax"
        && info.premiumInteractionsRemaining !== undefined
      ) {
        return `${Math.round(info.premiumInteractionsRemaining)}%`
      }
      if (info.premiumInteractionsRemaining !== undefined) {
        return `${info.premiumInteractionsRemaining}%`
      }
      return t("quota.noData")
    }
    if (this.isAllowanceProvider(provider)) {
      const rows = this.buildRows(account, t)
      const row = rows.find((item) => !item.hideBar) ?? rows[0]
      return row ?
          [row.valueText, row.resetText].filter(Boolean).join(" · ")
        : t("quota.noData")
    }
    if (info.premiumInteractionsRemaining !== undefined) {
      return `${info.premiumInteractionsRemaining} / ${info.premiumInteractionsTotal ?? "?"}`
    }
    if (info.chatRemaining !== undefined) {
      return String(info.chatRemaining)
    }
    return t("quota.noData")
  },

  providerCardClass(provider) {
    switch (provider) {
      case "claude": {
        return "quota-card-claude"
      }
      case "codex": {
        return "quota-card-codex"
      }
      case "antigravity": {
        return "quota-card-antigravity"
      }
      case "kimi": {
        return "quota-card-kimi"
      }
      case "minimax": {
        return "quota-card-minimax"
      }
      case "xai": {
        return "quota-card-xai"
      }
      case "copilot": {
        return "quota-card-copilot"
      }
      case "windsurf": {
        return "quota-card-windsurf"
      }
      default: {
        return ""
      }
    }
  },

  providerBadgeClass(provider) {
    const cardClass = this.providerCardClass(provider)
    if (!cardClass) return "quota-badge-copilot"
    return cardClass.replace("quota-card-", "quota-badge-")
  },

  providerDisplayName(provider, t) {
    const key = `accounts.provider.${provider}.name`
    const translated = t ? t(key) : ""
    if (translated && translated !== key) return translated
    if (!provider) return "Copilot"
    return provider.charAt(0).toUpperCase() + provider.slice(1)
  },
}
