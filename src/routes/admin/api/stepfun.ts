/**
 * StepCode 活动额度（每日领取）管理端接口。
 *
 *   GET  /api/stepfun/claims/:id   查可领活动、已入账额度与最近状态
 *   POST /api/stepfun/claims/:id/claim  立即领取（仅在可领时写上游）
 *
 * 自动轮默认开启（系统设置 `stepfunAutoClaim`），这里主要给“立即检查/领取”
 * 和排障用。只对 account-managed 的 stepfun 连接开放。
 */

import { Hono } from "hono"

import {
  accountManagedProvider,
  getMutableOwnedProviderConnection,
  isAccountManagedConnection,
  persistProviderConnections,
} from "~/lib/provider-connections"
import { refreshManagedQuota } from "~/lib/quota/refresh"
import { actorOwnerUserId } from "~/lib/request-auth"
import { createLogger } from "~/lib/logger"
import {
  claimStepfunCampaign,
  previewStepfunCampaign,
  readStepfunCampaignState,
  StepfunCampaignError,
} from "~/services/stepfun/campaign"
import { StepfunSessionError } from "~/services/oauth/stepfun"

export const stepfunApiRoutes = new Hono()

const logger = createLogger("stepfun")

function requireStepfunConnection(id: string, ownerUserId?: string) {
  const connection = getMutableOwnedProviderConnection(id, ownerUserId)
  if (
    !connection
    || !isAccountManagedConnection(connection)
    || accountManagedProvider(connection) !== "stepfun"
  ) {
    return undefined
  }
  return connection
}

function errorResponse(error: unknown): {
  status: 400 | 409 | 502
  body: Record<string, unknown>
} {
  if (error instanceof StepfunSessionError) {
    // 账号会话过期不是 admin 会话过期，不能用 401（会踢回登录页）。
    return {
      status: 400,
      body: { error: error.message, code: "stepfun-session-expired" },
    }
  }
  if (error instanceof StepfunCampaignError) {
    return {
      status: error.status === 401 ? 400 : 409,
      body: {
        error: error.message,
        code: "stepfun-campaign-rejected",
        upstreamStatus: error.status,
      },
    }
  }
  return {
    status: 502,
    body: {
      error: error instanceof Error ? error.message : String(error),
      code: "stepfun-campaign-failed",
    },
  }
}

stepfunApiRoutes.get("/claims/:id", async (c) => {
  const connection = requireStepfunConnection(
    c.req.param("id"),
    actorOwnerUserId(c),
  )
  if (!connection) return c.json({ error: "Account not found." }, 404)
  try {
    const state = await previewStepfunCampaign(connection)
    await persistProviderConnections()
    return c.json({ state })
  } catch (error) {
    const { status, body } = errorResponse(error)
    logger.warn(
      `StepCode activity check failed for "${connection.name}": ${String(
        body.error ?? "failed",
      )}`,
    )
    return c.json(
      { ...body, state: readStepfunCampaignState(connection) },
      status,
    )
  }
})

stepfunApiRoutes.post("/claims/:id/claim", async (c) => {
  const connection = requireStepfunConnection(
    c.req.param("id"),
    actorOwnerUserId(c),
  )
  if (!connection) return c.json({ error: "Account not found." }, 404)
  try {
    const result = await claimStepfunCampaign(connection)
    await persistProviderConnections()
    if (result.claim) {
      try {
        await refreshManagedQuota(connection, { force: true })
      } catch {
        /* the claim succeeded; quota will catch up on the next tick */
      }
      logger.info(`StepCode activity claim completed for "${connection.name}"`)
    }
    return c.json(result)
  } catch (error) {
    const { status, body } = errorResponse(error)
    logger.warn(
      `StepCode activity claim failed for "${connection.name}": ${String(
        body.error ?? "failed",
      )}`,
    )
    return c.json(
      { ...body, state: readStepfunCampaignState(connection) },
      status,
    )
  }
})
