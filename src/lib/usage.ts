import type { Context } from "hono"

import type { RequestAdmission } from "~/lib/request-admission"

import { resolveConnectionModelPricing } from "~/lib/connection-pricing"
import { setLogConnection } from "~/lib/log-context"
import { logger } from "~/lib/logger"
import { resolveModelAlias } from "~/lib/model-aliases"
import { calculateModelCost } from "~/lib/models-dev"
import { isProviderId } from "~/lib/provider-config"
import {
  connectionProvider,
  getProviderConnection,
  isAccountManagedConnection,
} from "~/lib/provider-connections"
import { getRequestLogContext, patchRequestLog } from "~/lib/request-log"
import { parseGroupReference, splitMember } from "~/lib/routing-groups/resolve"
import { noteSessionAffinityCacheRead } from "~/lib/routing"
import { recordServedTokens } from "~/lib/route-target"
import {
  canonicalModelId,
  canonicalNativeModelId,
  parseModelReference,
  resolveModelRouting,
} from "~/lib/route-target/model-reference"
import { statsStore } from "~/lib/stats-store"
import { cacheUncounted } from "~/lib/stats/cache-counting"
import {
  takeUsagePricingRounds,
  type PricingRound,
} from "~/lib/usage-pricing-rounds"
import { codexServiceTierCostMultiplier } from "~/lib/stats/service-tier-pricing"
import { requestPerformanceSnapshot } from "~/lib/request-performance"
import { incrementApiKeyTokens } from "~/lib/users"

function stripConnectionIdPrefix(connectionId: string, model: string): string {
  const slashIndex = model.indexOf("/")
  if (slashIndex <= 0) return model
  const prefix = model.slice(0, slashIndex)
  const rest = model.slice(slashIndex + 1)
  if (rest.length > 0 && prefix.toLowerCase() === connectionId.toLowerCase()) {
    return rest
  }
  return model
}

/** Map request model id to the account catalog public id when possible. */
export function resolveUsageModelId(accountId: string, model: string): string {
  // 用 connection 字段直接判断（替代原 getAccount 路径）
  const conn = getProviderConnection(accountId)
  const normalizedModel =
    conn ? stripConnectionIdPrefix(conn.id, model.trim()) : model
  if (!conn || !isAccountManagedConnection(conn)) {
    // 没有 account-managed connection 时也解析别名，以便用真实 model id 查询定价
    return resolveModelAlias(normalizedModel, accountId).resolvedModelId
  }

  const native = canonicalNativeModelId(
    parseModelReference(normalizedModel, conn.modelPrefix).nativeModelId,
  )
  // 解析模型别名：将客户端请求的别名映射到真实 model id，
  // 确保用量统计和定价查询使用真实模型而非别名
  const resolvedModel = resolveModelAlias(native, accountId).resolvedModelId

  const matched = conn.models?.find(
    (entry) => canonicalNativeModelId(entry.publicId) === resolvedModel,
  )
  if (matched) return matched.publicId

  return canonicalModelId(resolvedModel, conn.modelPrefix)
}

export function identityFromAdmission(
  admission: RequestAdmission,
): UsageIdentity {
  return {
    ownerId: admission.connection.id,
    connectionId: admission.target.connectionId,
    credentialId: admission.target.credentialId,
    provider: connectionProvider(admission.connection),
  }
}

export interface UsageIdentity {
  ownerId: string
  connectionId: string
  credentialId: string
  provider: string
}

export function applyUsageIdentity(c: Context, identity: UsageIdentity): void {
  c.set("accountId", identity.ownerId)
  c.set("provider", identity.provider)
  c.set("connectionId", identity.connectionId)
  c.set("credentialId", identity.credentialId)
  setLogConnection(identity.connectionId)
}

/** Internal search and failed attempts add account consumption, not another
 * client request, user charge, performance sample, or main-request log patch. */
export function recordAccountUsage(input: {
  identity: UsageIdentity
  model: string
  rounds: Array<PricingRound>
  serviceTier?: string
}): void {
  if (input.rounds.length === 0) return
  try {
    const { identity, rounds } = input
    const connection = getProviderConnection(identity.connectionId)
    if (!connection) return
    const model = resolveUsageModelId(identity.ownerId, input.model)
    const pricing = resolveConnectionModelPricing(
      connection,
      model,
      input.model,
    )
    const totals = rounds.reduce<PricingRound & { cost: number }>(
      (sum, round) => ({
        promptTokens: sum.promptTokens + round.promptTokens,
        completionTokens: sum.completionTokens + round.completionTokens,
        cacheReadTokens: sum.cacheReadTokens + round.cacheReadTokens,
        cacheWriteTokens: sum.cacheWriteTokens + round.cacheWriteTokens,
        cost: sum.cost + (pricing ? calculateModelCost(pricing, round) : 0),
      }),
      {
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      },
    )
    const now = Date.now()
    statsStore.recordUsage({
      ...totals,
      accountId: identity.ownerId,
      connectionId: identity.connectionId,
      credentialId: identity.credentialId,
      provider: identity.provider,
      model,
      date: statsStore.getDateString(now),
      timestamp: now,
      requestCount: 0,
      totalTokens:
        totals.promptTokens
        + totals.completionTokens
        + totals.cacheReadTokens
        + totals.cacheWriteTokens,
      cost:
        totals.cost
        * codexServiceTierCostMultiplier(identity.provider, identity.ownerId, {
          connectionId: identity.connectionId,
          serviceTierResponse: input.serviceTier,
        }),
    })
  } catch (error) {
    logger.warn("Failed to record account consumption:", error)
  }
}

interface UsageRecordInput {
  c: Context
  accountId: string
  provider?: string
  connectionId?: string
  credentialId?: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWrite1hTokens?: number
  /** Override the provider's uncounted-cache rule (rarely needed). */
  cacheUnknown?: boolean
  timestamp?: number
  ttftMs?: number
  tps?: number
  streaming?: boolean
  finishReason?: string
}

interface UsageAccountingOverride {
  accountId: string
  requestId?: string
  usage: PricingRound & { totalTokens: number }
  rounds: Array<PricingRound>
  generationMs?: number
  tps?: number
}

/** Several native calls (e.g. proxy search) can share one client request. */
export function addUsageAccounting(
  c: Context | undefined,
  input: Pick<UsageAccountingOverride, "accountId" | "usage" | "tps">,
): void {
  if (!c) return
  const requestId = getRequestLogContext(c)?.requestId
  const previous = c.get("usageAccountingOverride") as
    | UsageAccountingOverride
    | undefined
  const current =
    (
      previous?.accountId === input.accountId
      && previous.requestId === requestId
    ) ?
      previous
    : undefined
  const usage = { ...input.usage }
  for (const key of [
    "promptTokens",
    "completionTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
  ] as const) {
    usage[key] += current?.usage[key] ?? 0
  }
  const unknownDuration =
    (input.usage.completionTokens > 0 && !input.tps)
    || ((current?.usage.completionTokens ?? 0) > 0
      && current?.generationMs === undefined)
  const generationMs =
    unknownDuration ? undefined : (
      (current?.generationMs ?? 0)
      + (input.tps ? (input.usage.completionTokens * 1000) / input.tps : 0)
    )
  c.set("usageAccountingOverride", {
    accountId: input.accountId,
    requestId,
    usage,
    rounds: [...(current?.rounds ?? []), input.usage],
    generationMs,
    tps:
      generationMs && usage.completionTokens > 0 ?
        (usage.completionTokens * 1000) / generationMs
      : undefined,
  } satisfies UsageAccountingOverride)
}

/** A group is a routing name; accounting follows the final responding model. */
function resolveGroupUsageModel(
  c: Context,
  accountId: string,
  requested: string,
): { model: string; upstream?: string } {
  if (parseGroupReference(requested) === undefined) return { model: requested }
  const entry = getRequestLogContext(c)?.entry
  if (entry?.connectionId !== accountId) return { model: requested }
  const upstream = entry.modelUpstream?.trim()
  const selected = entry.routingGroupSelectedMember
  if (!upstream) {
    const model =
      selected ?
        resolveModelRouting(splitMember(selected).model).modelId
      : requested
    return { model }
  }
  const connection = getProviderConnection(accountId)
  const mappings =
    connection?.models?.filter(
      (model) => model.upstreamId.toLowerCase() === upstream.toLowerCase(),
    ) ?? []
  const selectedModel =
    selected ?
      resolveModelRouting(splitMember(selected).model).modelId
    : undefined
  const mapping =
    mappings.find((model) => model.publicId === selectedModel) ?? mappings[0]
  return { model: mapping?.publicId ?? upstream, upstream }
}

export function recordUsage(input: UsageRecordInput): void {
  // CLI bridges expose the last native generation on the client wire, while
  // accounting must include every internal generation and any late reports.
  const pendingOverride = input.c.get("usageAccountingOverride") as
    | UsageAccountingOverride
    | undefined
  const override =
    (
      pendingOverride?.accountId === input.accountId
      && pendingOverride.requestId === getRequestLogContext(input.c)?.requestId
    ) ?
      pendingOverride
    : undefined
  if (pendingOverride) input.c.set("usageAccountingOverride", undefined)
  if (override) {
    input = { ...input, ...override.usage, tps: override.tps }
  }
  const {
    c,
    accountId,
    model,
    promptTokens,
    completionTokens,
    totalTokens,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    cacheWrite1hTokens,
    cacheUnknown: explicitCacheUnknown,
    timestamp,
    ttftMs,
    tps,
    streaming,
    finishReason,
    provider: explicitProvider,
    connectionId,
    credentialId,
  } = input

  void trackUserTokenUsage(c, totalTokens)

  try {
    const now = timestamp ?? Date.now()
    const actual = resolveGroupUsageModel(c, accountId, model)
    const usageModel = resolveUsageModelId(accountId, actual.model)
    // 用 connection 原生派生 provider（metadata.provider 优先）。
    // 注意：codebuddy / codebuddy-cn 共用 codebuddy-native 协议，
    // 不能用 providerFromProtocol（后写覆盖，永远得到 codebuddy-cn）。
    const conn = getProviderConnection(accountId)
    const provider =
      explicitProvider
      ?? (conn ? connectionProvider(conn) : undefined)
      ?? (c.get("provider") as string | undefined)
      ?? "unknown"
    const resolvedConnectionId =
      connectionId ?? (c.get("connectionId") as string | undefined)
    const resolvedCredentialId =
      credentialId ?? (c.get("credentialId") as string | undefined)
    const providerHint = isProviderId(provider) ? provider : undefined
    const pricing =
      conn ?
        resolveConnectionModelPricing(conn, usageModel, actual.upstream)
      : statsStore.getModelPricing(usageModel, providerHint)
    const recordedRounds = takeUsagePricingRounds(c, accountId)
    const pricingRounds = override?.rounds
      ?? recordedRounds ?? [
        {
          promptTokens,
          completionTokens,
          cacheReadTokens,
          cacheWriteTokens,
          cacheWrite1hTokens,
        },
      ]
    const cost =
      pricing ?
        pricingRounds.reduce(
          (sum, tokens) => sum + calculateModelCost(pricing, tokens),
          0,
        )
        * codexServiceTierCostMultiplier(
          provider,
          accountId,
          getRequestLogContext(c)?.entry,
        )
      : 0

    statsStore.recordUsage({
      date: statsStore.getDateString(now),
      accountId,
      connectionId: resolvedConnectionId,
      credentialId: resolvedCredentialId,
      userId: c.get("userId"),
      apiKeyId: c.get("apiKeyId"),
      model: usageModel,
      provider,
      promptTokens,
      completionTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheUnknown:
        explicitCacheUnknown
        ?? cacheUncounted(provider, cacheReadTokens, cacheWriteTokens),
      cost,
      timestamp: now,
      ttftMs,
      tps,
      streaming,
      performance: requestPerformanceSnapshot(c, streaming),
    })
    if (resolvedConnectionId && resolvedCredentialId) {
      recordServedTokens(
        resolvedConnectionId,
        resolvedCredentialId,
        completionTokens,
      )
      // Phase 4: record how much the vendor's prompt cache served, so the
      // `auto` affinity mode can decide whether sticking is worth it.
      noteSessionAffinityCacheRead(
        `${resolvedConnectionId}::${resolvedCredentialId}`,
        cacheReadTokens,
      )
    }
    patchRequestLog(c, {
      model: usageModel,
      promptTokens,
      completionTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ttftMs,
      generationTps: tps,
      streaming,
      ...(finishReason !== undefined ? { finishReason } : {}),
    })
    // logger.info(
    //   `Token usage: ${promptTokens} in + ${completionTokens} out = ${totalTokens} total (model: ${usageModel})${cacheReadTokens > 0 ? `, cache read: ${cacheReadTokens} (${Math.round((cacheReadTokens / (promptTokens + cacheReadTokens)) * 100)}%)` : ""}`,
    // )
  } catch (error) {
    logger.warn("Failed to record usage:", error)
  }
}

async function trackUserTokenUsage(c: Context, tokens: number): Promise<void> {
  if (tokens <= 0) {
    return
  }

  const userId = c.get("userId")
  if (!userId) {
    return
  }
  const apiKeyId = c.get("apiKeyId") as string | undefined

  try {
    await incrementApiKeyTokens(userId, apiKeyId, tokens)
    logger.debug(`Tracked ${tokens} tokens for user ${userId}`)
  } catch (error) {
    logger.warn("Failed to track user token usage:", error)
  }
}
