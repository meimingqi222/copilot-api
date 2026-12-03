/**
 * StepCode 活动额度（每日领取）与额度概览。
 *
 * StepCode 桌面端的「活动」卡片来自 Dashboard 的 Campaign 接口：
 *
 *   POST {platform}/api/step.openapi.devcenter.Dashboard/GetCreditCampaigns
 *   POST {platform}/api/step.openapi.devcenter.Dashboard/ClaimCreditCampaign
 *   POST {platform}/api/step.openapi.devcenter.Dashboard/ListMyCreditGrants
 *
 * 这些接口用网页会话（`Oasis-Token: access...refresh`），不是 Step Plan 的
 * 推理 API key。`has_available_activity` 为 true 才代表现在能领；领取成功后
 * 返回的 grant 就是刚入账的那笔额度。
 *
 * 自动轮由系统设置 `stepfunAutoClaim` 控制，默认开启：每个账号最多一小时
 * 查一次，可领时自动领取，随后刷新额度卡片。
 */

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  getConnectionProvider,
  listAccountManagedConnections,
  persistProviderConnections,
} from "~/lib/provider-connections"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"
import { createLogger } from "~/lib/logger"
import { refreshManagedQuota } from "~/lib/quota/refresh"
import { getSystemSettings } from "~/lib/system-config"

import {
  ensureStepfunSession,
  stepfunDashboardCall,
  stepfunFetchOptions,
  StepfunSessionError,
} from "~/services/oauth/stepfun"

const logger = createLogger("stepfun")

const CAMPAIGN_STATE_KEY = "stepfunCampaign"
const ROUND_INTERVAL_MS = 60 * 60 * 1000
const CLAIM_RETRY_MS = 60 * 60 * 1000
const NO_ACTIVITY_RETRY_MS = 60 * 60 * 1000

interface StepfunCampaignActivity {
  seriesCode?: string
  activityType?: number
  state?: number
  waitReason?: number
  verifyUrl?: string
  ineligibleReason?: number
  pageTemplates: Array<{ pageType?: number; pageTemplateId?: string }>
}

interface StepfunCreditGrant {
  seriesCode?: string
  name: string
  status?: number
  creditTotal?: number
  creditUsed?: number
  creditResidual?: number
  expireAtMs?: number
  usableNow: boolean
  nextUsableAtMs?: number
  usageRuleDesc?: string
}

interface StepfunCampaignState {
  checkedAt?: number
  hasAvailableActivity?: boolean
  activities?: Array<StepfunCampaignActivity>
  grants?: Array<StepfunCreditGrant>
  total?: {
    creditTotal?: number
    creditUsed?: number
    creditResidual?: number
  }
  lastError?: string
  lastErrorAt?: number
  nextAttemptAt?: number
  lastClaim?: {
    name: string
    at: number
    creditTotal?: number
  }
}

export class StepfunCampaignError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = "StepfunCampaignError"
    this.status = status
  }
}

function envelopeError(
  payload: Record<string, unknown>,
  action: string,
): StepfunCampaignError {
  const status = asNumber(payload.status)
  const desc = asTrimmedString(payload.desc)
  return new StepfunCampaignError(
    desc ? `${action}: ${desc}` : `${action} (status ${status ?? "unknown"})`,
    status,
  )
}

function assertSuccess(payload: Record<string, unknown>, action: string): void {
  if (asNumber(payload.status) !== 1) {
    throw envelopeError(payload, action)
  }
}

function epochSeconds(value: unknown): number | undefined {
  const seconds = asNumber(value)
  if (seconds === undefined || seconds <= 0) return undefined
  const ms = Math.round(seconds * 1000)
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()) ?
      ms
    : undefined
}

function count(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed !== undefined && parsed >= 0 ? parsed : undefined
}

function parseActivity(raw: unknown): StepfunCampaignActivity | undefined {
  const activity = asRecord(raw)
  if (!activity) return undefined
  return {
    seriesCode: asTrimmedString(activity.series_code),
    activityType: asNumber(activity.activity_type),
    state: asNumber(activity.state),
    waitReason: asNumber(activity.wait_reason),
    verifyUrl: asTrimmedString(activity.verify_url),
    ineligibleReason: asNumber(activity.ineligible_reason),
    pageTemplates: (Array.isArray(activity.page_templates) ?
      activity.page_templates
    : []
    ).flatMap((entry) => {
      const template = asRecord(entry)
      if (!template) return []
      return [
        {
          pageType: asNumber(template.page_type),
          pageTemplateId: asTrimmedString(template.page_template_id),
        },
      ]
    }),
  }
}

function parseGrant(raw: unknown): StepfunCreditGrant | undefined {
  const grant = asRecord(raw)
  if (!grant) return undefined
  const name = asTrimmedString(grant.name)
  if (!name) return undefined
  return {
    seriesCode: asTrimmedString(grant.series_code),
    name,
    status: asNumber(grant.status),
    creditTotal: count(grant.credit_total),
    creditUsed: count(grant.credit_used),
    creditResidual: count(grant.credit_residual),
    expireAtMs: epochSeconds(grant.expire_at),
    usableNow: grant.usable_now === true,
    nextUsableAtMs: epochSeconds(grant.next_usable_at),
    usageRuleDesc: asTrimmedString(grant.usage_rule_desc),
  }
}

async function fetchStepfunCreditCampaigns(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<{
  hasAvailableActivity: boolean
  activities: Array<StepfunCampaignActivity>
}> {
  const payload = await stepfunDashboardCall(
    connection,
    "GetCreditCampaigns",
    {},
    stepfunFetchOptions(connection, signal),
  )
  assertSuccess(payload, "StepCode activity query failed")
  return {
    hasAvailableActivity: payload.has_available_activity === true,
    activities: (Array.isArray(payload.activities) ?
      payload.activities
    : []
    ).flatMap((entry) => {
      const activity = parseActivity(entry)
      return activity ? [activity] : []
    }),
  }
}

async function fetchStepfunCreditGrants(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<{
  total?: StepfunCampaignState["total"]
  grants: Array<StepfunCreditGrant>
}> {
  const payload = await stepfunDashboardCall(
    connection,
    "ListMyCreditGrants",
    {},
    stepfunFetchOptions(connection, signal),
  )
  assertSuccess(payload, "StepCode credit grant query failed")
  const total = asRecord(payload.total)
  return {
    total:
      total ?
        {
          creditTotal: count(total.credit_total),
          creditUsed: count(total.credit_used),
          creditResidual: count(total.credit_residual),
        }
      : undefined,
    grants: (Array.isArray(payload.grants) ? payload.grants : []).flatMap(
      (entry) => {
        const grant = parseGrant(entry)
        return grant ? [grant] : []
      },
    ),
  }
}

interface StepfunClaimResult {
  claimed: boolean
  activity?: StepfunCampaignActivity
  grant?: StepfunCreditGrant
  retryAfterMs?: number
}

async function claimStepfunCreditCampaign(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<StepfunClaimResult> {
  const payload = await stepfunDashboardCall(
    connection,
    "ClaimCreditCampaign",
    {},
    stepfunFetchOptions(connection, signal),
  )
  assertSuccess(payload, "StepCode activity claim failed")
  const retryAfterSec = asNumber(payload.retry_after)
  return {
    claimed: true,
    activity: parseActivity(payload.activity),
    grant: parseGrant(payload.grant),
    ...(retryAfterSec !== undefined && retryAfterSec > 0 ?
      { retryAfterMs: retryAfterSec * 1000 }
    : {}),
  }
}

// ── 状态持久化（metadata.stepfunCampaign） ─────────────────────

export function readStepfunCampaignState(
  connection: ProviderConnection,
): StepfunCampaignState {
  const raw = asRecord(connection.metadata?.[CAMPAIGN_STATE_KEY])
  if (!raw) return {}
  const state: StepfunCampaignState = {}
  if (typeof raw.checkedAt === "number") state.checkedAt = raw.checkedAt
  if (typeof raw.hasAvailableActivity === "boolean") {
    state.hasAvailableActivity = raw.hasAvailableActivity
  }
  if (typeof raw.lastError === "string") state.lastError = raw.lastError
  if (typeof raw.lastErrorAt === "number") state.lastErrorAt = raw.lastErrorAt
  if (typeof raw.nextAttemptAt === "number") {
    state.nextAttemptAt = raw.nextAttemptAt
  }
  if (Array.isArray(raw.activities)) {
    state.activities = raw.activities.flatMap((entry) => {
      const activity = parseActivity(entry)
      return activity ? [activity] : []
    })
  }
  if (Array.isArray(raw.grants)) {
    state.grants = raw.grants.flatMap((entry) => {
      const grant = parseGrant(entry)
      return grant ? [grant] : []
    })
  }
  const total = asRecord(raw.total)
  if (total) {
    state.total = {
      creditTotal: count(total.creditTotal),
      creditUsed: count(total.creditUsed),
      creditResidual: count(total.creditResidual),
    }
  }
  const lastClaim = asRecord(raw.lastClaim)
  if (lastClaim) {
    const name = asTrimmedString(lastClaim.name)
    const at = asNumber(lastClaim.at)
    if (name && at !== undefined) {
      state.lastClaim = {
        name,
        at,
        ...(count(lastClaim.creditTotal) !== undefined ?
          { creditTotal: count(lastClaim.creditTotal) }
        : {}),
      }
    }
  }
  return state
}

function writeStepfunCampaignState(
  connection: ProviderConnection,
  state: StepfunCampaignState,
): void {
  const metadata = (connection.metadata ??= {})
  metadata[CAMPAIGN_STATE_KEY] = state
}

/** 查一次可领活动与已入账额度；同时更新连接上的状态。 */
export async function previewStepfunCampaign(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<StepfunCampaignState> {
  const now = Date.now()
  const [campaigns, grants] = await Promise.all([
    fetchStepfunCreditCampaigns(connection, signal),
    fetchStepfunCreditGrants(connection, signal),
  ])
  const previous = readStepfunCampaignState(connection)
  const next: StepfunCampaignState = {
    ...previous,
    checkedAt: now,
    hasAvailableActivity: campaigns.hasAvailableActivity,
    activities: campaigns.activities,
    grants: grants.grants,
    total: grants.total,
    lastError: undefined,
    nextAttemptAt:
      campaigns.hasAvailableActivity ? now : now + NO_ACTIVITY_RETRY_MS,
  }
  writeStepfunCampaignState(connection, next)
  return next
}

/** 可领时领一次；返回本次结果与更新后的状态。 */
export async function claimStepfunCampaign(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<{ state: StepfunCampaignState; claim?: StepfunClaimResult }> {
  const now = Date.now()
  const state = await previewStepfunCampaign(connection, signal)
  if (!state.hasAvailableActivity) {
    return { state }
  }
  try {
    const claim = await claimStepfunCreditCampaign(connection, signal)
    const name =
      claim.grant?.name ?? claim.activity?.seriesCode ?? "StepCode activity"
    const next: StepfunCampaignState = {
      ...state,
      hasAvailableActivity: false,
      lastClaim: {
        name,
        at: now,
        ...(claim.grant?.creditTotal !== undefined ?
          { creditTotal: claim.grant.creditTotal }
        : {}),
      },
      lastError: undefined,
      nextAttemptAt: now + (claim.retryAfterMs ?? ROUND_INTERVAL_MS),
    }
    writeStepfunCampaignState(connection, next)
    logger.info(`Claimed StepCode activity "${name}" for "${connection.name}"`)
    return { state: next, claim }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const next: StepfunCampaignState = {
      ...state,
      lastError: message,
      lastErrorAt: now,
      nextAttemptAt: now + CLAIM_RETRY_MS,
    }
    writeStepfunCampaignState(connection, next)
    throw error
  }
}

// ── 自动领取轮 ─────────────────────────────────────────────────

let round: Promise<void> | undefined

/** 供测试清掉进行中的轮次。 */
function isStepfunConnection(connection: ProviderConnection): boolean {
  return getConnectionProvider(connection) === "stepfun"
}

function hasUsableCredential(connection: ProviderConnection): boolean {
  const credential = connection.credentials.at(0)
  return credential?.enabled === true && credential.status !== "disabled"
}

export function runStepfunClaimRound(now = Date.now()): Promise<void> {
  if (round) return round
  round = (async () => {
    try {
      if (!getSystemSettings().stepfunAutoClaim) return
      const connections = listAccountManagedConnections().filter(
        (connection) =>
          connection.enabled
          && isStepfunConnection(connection)
          && hasUsableCredential(connection),
      )
      let changed = false
      for (const connection of connections) {
        const state = readStepfunCampaignState(connection)
        if (state.nextAttemptAt !== undefined && state.nextAttemptAt > now) {
          continue
        }
        try {
          await ensureStepfunSession(
            connection,
            stepfunFetchOptions(connection),
          )
          const result = await claimStepfunCampaign(connection)
          changed = true
          if (result.claim) {
            try {
              await refreshManagedQuota(connection, { force: true })
            } catch (error) {
              logger.warn(
                `StepCode quota refresh after claim failed for "${connection.name}":`,
                error,
              )
            }
          }
        } catch (error) {
          changed = true
          const message = error instanceof Error ? error.message : String(error)
          const next: StepfunCampaignState = {
            ...state,
            lastError: message,
            lastErrorAt: now,
            nextAttemptAt:
              now
              + (error instanceof StepfunSessionError ?
                6 * 60 * 60 * 1000
              : CLAIM_RETRY_MS),
          }
          writeStepfunCampaignState(connection, next)
          logger.warn(
            `StepCode activity check failed for "${connection.name}":`,
            message,
          )
        }
      }
      if (changed) await persistProviderConnections()
    } finally {
      round = undefined
    }
  })()
  return round
}
