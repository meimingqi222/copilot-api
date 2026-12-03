import type { ProviderConnection } from "~/lib/provider-connections"
import type { QuotaSnapshot } from "~/lib/quota/types"

import { logger } from "~/lib/logger"
import {
  getConnectionProvider,
  getConnectionQuotaInfo,
  getMutableProviderConnection,
  persistProviderConnections,
} from "~/lib/provider-connections"
import { applyOAuthQuotaSnapshot } from "~/lib/quota"
import {
  buildCodexQuotaMeta,
  consumeCodexRateLimitResetCredit,
  fetchCodexResetCredits,
} from "~/lib/quota/codex"
import { fetchCodexQuota } from "~/lib/quota/fetchers/codex"
import { getSystemSettings } from "~/lib/system-config"

type CodexQuotaMeta = ReturnType<typeof buildCodexQuotaMeta>
const RESET_LEAD_MS = 5 * 60_000
const resetting = new Set<string>()

interface AutoResetAttempt {
  creditKey: string
  redeemRequestId: string
  completed: boolean
  completedAt?: number
}

function quotaMeta(snapshot?: QuotaSnapshot): CodexQuotaMeta | undefined {
  return snapshot?.details?._codexMeta as CodexQuotaMeta | undefined
}

function creditExpiry(expiresAt: string): number {
  const numeric = Number(expiresAt)
  if (Number.isFinite(numeric)) return numeric * (numeric < 1e12 ? 1000 : 1)
  return Date.parse(expiresAt)
}

type CodexResetCredit = CodexQuotaMeta["rateLimitResetCredits"][number]

function soonestExpiringCredit(
  credits: Array<CodexResetCredit>,
  now: number,
): CodexResetCredit | undefined {
  return credits
    .filter(
      (credit) =>
        credit.status === "available" && creditExpiry(credit.expiresAt) > now,
    )
    .sort((a, b) => creditExpiry(a.expiresAt) - creditExpiry(b.expiresAt))[0]
}

export function expiringCodexResetCredit(
  meta: CodexQuotaMeta | undefined,
  now = Date.now(),
): CodexResetCredit | undefined {
  if (!meta || meta.rateLimitResetCreditsError) return undefined
  if ((meta.rateLimitResetCreditsAvailableCount ?? 0) <= 0) return undefined
  const credit = soonestExpiringCredit(meta.rateLimitResetCredits, now)
  return credit && creditExpiry(credit.expiresAt) - now <= RESET_LEAD_MS ?
      credit
    : undefined
}

function automaticResetEnabled(connection: ProviderConnection): boolean {
  return (
    getSystemSettings().codexAutoReset
    && connection.enabled
    && connection.credentials[0]?.enabled === true
    && connection.credentials[0]?.status !== "disabled"
    && getConnectionProvider(connection) === "codex"
    && getMutableProviderConnection(connection.id) === connection
  )
}

function hasUsedQuota(meta: CodexQuotaMeta | undefined): boolean {
  return (
    meta?.windows.some(
      (window) =>
        ["five-hour", "weekly", "monthly"].includes(window.id)
        && window.usedPercent !== null
        && window.usedPercent > 0,
    ) ?? false
  )
}

/**
 * The only path that spends a Codex reset credit. Manual resets (admin UI) and
 * the background tick both go through it, so they cannot spend twice, and it
 * decides which credit to target for both.
 */
export async function resetCodexQuotaForConnection(
  connection: ProviderConnection,
  options: { automatic?: boolean; signal?: AbortSignal } = {},
): Promise<QuotaSnapshot | undefined> {
  if (resetting.has(connection.id)) return undefined
  resetting.add(connection.id)
  const signal = options.signal ?? AbortSignal.timeout(20_000)
  try {
    let attempt: AutoResetAttempt | undefined
    let creditId: string | undefined
    if (!options.automatic) {
      // The backend otherwise spends the oldest grant, which may outlive a
      // credit about to expire. Fall back to its pick only when the list is
      // unreadable, so a manual reset still works.
      const { credits } = await fetchCodexResetCredits(connection, signal)
      creditId = soonestExpiringCredit(credits, Date.now())?.id || undefined
    } else {
      if (!automaticResetEnabled(connection)) return undefined
      // Cached quota can be five minutes old. Verify both usage and credits
      // immediately before spending, even if the normal refresh was throttled.
      const fresh = await fetchCodexQuota(connection, signal)
      applyOAuthQuotaSnapshot(connection, fresh)
      const meta = quotaMeta(fresh)
      const credit = expiringCodexResetCredit(meta)
      // An ID-less credit cannot be targeted, and an untargeted consume
      // spends whichever credit the backend picks.
      if (
        !credit?.id
        || !hasUsedQuota(meta)
        || !automaticResetEnabled(connection)
      ) {
        return undefined
      }
      creditId = credit.id
      const creditKey = credit.id
      const previous = connection.metadata?.codexAutoResetAttempt as
        | AutoResetAttempt
        | undefined
      if (previous?.creditKey === creditKey && previous.completed)
        return undefined
      // Credits granted together expire together. The previous reset already
      // restored the quota, so the next credit in that batch would buy back
      // only minutes of usage; let it expire rather than spend one per tick.
      if (
        previous?.completedAt !== undefined
        && creditExpiry(credit.expiresAt) - previous.completedAt
          <= 2 * RESET_LEAD_MS
      ) {
        return undefined
      }
      attempt =
        previous?.creditKey === creditKey ?
          previous
        : {
            creditKey,
            redeemRequestId: crypto.randomUUID(),
            completed: false,
          }
      connection.metadata ??= {}
      connection.metadata.codexAutoResetAttempt = attempt
      // Preserve the redeem ID across timeouts and restarts. Retrying an
      // ambiguous POST must use the same upstream idempotency key.
      await persistProviderConnections()
      if (
        !automaticResetEnabled(connection)
        || !expiringCodexResetCredit(meta)
      ) {
        return undefined
      }
    }
    await consumeCodexRateLimitResetCredit(
      connection,
      { creditId, redeemRequestId: attempt?.redeemRequestId },
      signal,
    )
    if (attempt) {
      attempt.completed = true
      attempt.completedAt = Date.now()
      await persistProviderConnections()
    }
    const snapshot = await fetchCodexQuota(connection, signal)
    // applyOAuthQuotaSnapshot 报告配额可用时会解除本地冷却与 rest。
    applyOAuthQuotaSnapshot(connection, snapshot)
    return snapshot
  } finally {
    resetting.delete(connection.id)
  }
}

export async function autoResetExpiringCodexQuota(
  connection: ProviderConnection,
): Promise<void> {
  if (!automaticResetEnabled(connection)) return
  if (!expiringCodexResetCredit(quotaMeta(getConnectionQuotaInfo(connection))))
    return
  const snapshot = await resetCodexQuotaForConnection(connection, {
    automatic: true,
  })
  if (snapshot)
    logger.info(
      `Automatically reset expiring Codex quota for "${connection.name}"`,
    )
}
