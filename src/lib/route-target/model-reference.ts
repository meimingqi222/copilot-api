/**
 * 模型引用解析。
 *
 * 支持三种形式:
 *   - `model-name` 不指定 connection
 *   - `connectionId/model-name` 强制 connection
 *   - alias(在 ModelMapping.aliases 中)
 *
 * 解析时优先匹配已注册的 ProviderConnection.id,fallback 到 legacy ProviderId
 * (保留 `copilot/` `windsurf/` `codebuff/` 兼容)。
 */

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  resolveModelAlias,
  type ModelAliasRestriction,
} from "~/lib/model-aliases"
import { isProviderId, type ProviderId } from "~/lib/provider-config"
import { logger } from "~/lib/logger"
import {
  accountManagedModelPrefix,
  listAccountManagedConnectionsForOwner,
  listProviderConnectionsForOwner,
} from "~/lib/provider-connections"
import { parseThinkingModel } from "~/lib/thinking"

interface ParsedModelRef {
  /** 命中已注册 connection 时的 connection id;否则 undefined。 */
  connectionId?: string
  /** 命中 legacy provider id 时填充(用于兼容现有 account 路由)。 */
  legacyProvider?: ProviderId
  /** 命中账户自定义 modelPrefix 时填充。 */
  accountPrefix?: string
  /** 去掉 provider 前缀后的模型名(可能仍包含厂商前缀如 `anthropic/claude-...`)。 */
  modelId: string
}

export interface ResolvedModelRouting {
  connectionId?: string
  legacyProvider?: ProviderId
  accountPrefix?: string
  modelId: string
  aliasChain?: Array<string>
  matchedAliasRuleIds?: Array<string>
  aliasRestriction?: ModelAliasRestriction
}

export function parseModelRef(
  modelId: string,
  connections?: Array<ProviderConnection>,
  ownerUserId?: string,
): ParsedModelRef {
  const trimmed = parseThinkingModel(modelId).model
  const slashIndex = trimmed.indexOf("/")
  if (slashIndex <= 0) {
    return { modelId: trimmed }
  }

  const prefix = trimmed.slice(0, slashIndex)
  const rest = trimmed.slice(slashIndex + 1)
  const pool = connections ?? listProviderConnectionsForOwner(ownerUserId)

  // 1) 优先匹配已注册 connection(大小写敏感优先,fallback 不敏感)
  const exactMatch = pool.find((c) => c.id === prefix)
  if (exactMatch) {
    return { connectionId: exactMatch.id, modelId: rest }
  }
  const lower = prefix.toLowerCase()
  const ciMatch = pool.find((c) => c.id.toLowerCase() === lower)
  if (ciMatch) {
    return { connectionId: ciMatch.id, modelId: rest }
  }

  // 2) 匹配 legacy provider id(copilot/codebuff/windsurf)
  if (isProviderId(lower)) {
    return { legacyProvider: lower, modelId: rest }
  }

  // 3) 都不匹配:视为模型名整体(可能是 `anthropic/claude-*` 之类的厂商前缀)
  return { modelId: trimmed }
}

export function canonicalNativeModelId(modelId: string): string {
  const normalized = modelId.trim().toLowerCase()
  if (normalized === "z-ai/glm5" || normalized === "glm5") {
    return "z-ai/glm-5.1"
  }
  return normalized
}

/**
 * 规范化模型 ID(Phase 5:从 accounts.ts 迁移到 model-reference.ts)。
 *
 * 去除 modelPrefix 前缀,返回 `provider/nativeModelId` 或 `nativeModelId`。
 * `modelPrefix` 为可选的账户模型前缀(原 Account 版本传 Account,
 * 现直接传前缀字符串;普通 connection 不传)。
 */
export function canonicalModelId(
  modelId: string,
  modelPrefix?: string,
): string {
  const trimmed = modelId.trim()
  const parsed = parseModelReference(trimmed, modelPrefix)
  const slashIndex = trimmed.indexOf("/")
  if (modelPrefix && slashIndex > 0) {
    const prefix = trimmed.slice(0, slashIndex)
    if (modelPrefix.toLowerCase() === prefix.toLowerCase()) {
      return `${modelPrefix}/${parsed.nativeModelId}`
    }
  }
  if (parsed.provider) {
    return `${parsed.provider}/${parsed.nativeModelId}`
  }
  return parsed.nativeModelId
}

/**
 * 解析模型引用到 (provider, nativeModelId)。
 * `modelPrefix` 为 account-managed connection 的模型前缀(原 account 版本
 * 传 Account,现直接传前缀字符串;普通 connection 不传)。
 */
export function parseModelReference(
  modelId: string,
  modelPrefix?: string,
): {
  provider?: ProviderId
  nativeModelId: string
} {
  const trimmed = parseThinkingModel(modelId).model
  const slashIndex = trimmed.indexOf("/")
  if (slashIndex > 0) {
    const prefix = trimmed.slice(0, slashIndex)
    const rest = trimmed.slice(slashIndex + 1)
    const maybeProvider = prefix.toLowerCase()
    if (isProviderId(maybeProvider)) {
      return {
        provider: maybeProvider,
        nativeModelId: canonicalNativeModelId(rest),
      }
    }
    if (modelPrefix && modelPrefix.toLowerCase() === maybeProvider) {
      return {
        nativeModelId: canonicalNativeModelId(rest),
      }
    }
  }
  return {
    nativeModelId: canonicalNativeModelId(trimmed),
  }
}

// 退役过渡(B2):provider 前缀路由(copilot/ 等)已废弃,首次命中时记一条警告。
// 按 provider 进程内去重,避免高频请求刷屏;观察期结束后随该路由一起移除。
const warnedLegacyProviderPrefixes = new Set<string>()

/** Test-only:清空 provider 前缀 deprecation 警告的去重记忆。 */
export function __resetLegacyProviderPrefixWarningsForTest(): void {
  warnedLegacyProviderPrefixes.clear()
}

function warnLegacyProviderPrefix(provider: ProviderId, modelId: string): void {
  if (warnedLegacyProviderPrefixes.has(provider)) return
  warnedLegacyProviderPrefixes.add(provider)
  logger.warn(
    `Model "${modelId}" routes via the legacy "${provider}/" provider prefix. `
      + "Prefer a connection-id prefix or the bare model id; provider-prefix "
      + "routing is deprecated and will be removed in a future major version.",
  )
}

export function resolveModelRouting(
  modelId: string,
  connections?: Array<ProviderConnection>,
  ownerUserId?: string,
): ResolvedModelRouting {
  const scopedAll = connections ?? listProviderConnectionsForOwner(ownerUserId)
  const scopedManaged =
    connections ?? listAccountManagedConnectionsForOwner(ownerUserId)
  const ref = parseModelRef(modelId, scopedAll, ownerUserId)
  const baseModelId = parseThinkingModel(modelId).model
  let accountPrefix: string | undefined
  let aliasModelId = ref.modelId
  if (!ref.connectionId && !ref.legacyProvider) {
    const slashIndex = baseModelId.indexOf("/")
    const prefix = slashIndex > 0 ? baseModelId.slice(0, slashIndex) : ""
    const rest = slashIndex > 0 ? baseModelId.slice(slashIndex + 1).trim() : ""
    const matchingConnection =
      rest ?
        scopedManaged.find(
          (connection) =>
            accountManagedModelPrefix(connection).toLowerCase()
            === prefix.toLowerCase(),
        )
      : undefined
    if (matchingConnection && rest) {
      accountPrefix = prefix
      aliasModelId = rest
    }
  }
  const alias = resolveModelAlias(aliasModelId, ref.connectionId, ownerUserId)
  if (ref.connectionId || ref.legacyProvider) {
    if (ref.legacyProvider) {
      warnLegacyProviderPrefix(ref.legacyProvider, modelId)
    }
    return {
      connectionId: ref.connectionId,
      legacyProvider: ref.legacyProvider,
      modelId: alias.resolvedModelId,
      aliasChain: alias.aliasChain,
      matchedAliasRuleIds: alias.matchedRuleIds,
      aliasRestriction: alias.restriction,
    }
  }

  if (accountPrefix) {
    return {
      accountPrefix,
      modelId: alias.resolvedModelId,
      aliasChain: alias.aliasChain,
      matchedAliasRuleIds: alias.matchedRuleIds,
      aliasRestriction: alias.restriction,
    }
  }

  return {
    modelId: alias.resolvedModelId,
    aliasChain: alias.aliasChain,
    matchedAliasRuleIds: alias.matchedRuleIds,
    aliasRestriction: alias.restriction,
  }
}
