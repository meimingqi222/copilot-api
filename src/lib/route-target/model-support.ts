/**
 * ProviderConnection 的模型匹配与端点解析——单一事实来源。
 *
 * `buildRouteTargets` 选端点、`connectionModelEndpoints` 端点能力查询,
 * 以及任何需要回答"这个 connection 上此模型走哪根 wire"的调用方,
 * 都从这里取答案,不再各自维护一份匹配/回退逻辑。
 */

import type {
  ModelEndpoint,
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"

import { buildConnectionModelAliases } from "~/lib/model-aliases"
import {
  getConnectionProvider,
  isAccountManagedConnection,
} from "~/lib/provider-connections"
import {
  getOAuthProviderDescriptor,
  isOAuthProviderId,
} from "~/lib/provider-config"
import { state } from "~/lib/state"

import {
  canonicalModelId,
  canonicalNativeModelId,
  parseModelReference,
} from "./model-reference"

/** `state.models.data[].supported_endpoints` 里的 URL 形式端点。 */
const URL_TO_ENDPOINT: Record<string, ModelEndpoint> = {
  "/chat/completions": "chat",
  "/v1/chat/completions": "chat",
  "/responses": "responses",
  "/v1/responses": "responses",
  "/v1/messages": "messages",
  "/v1/embeddings": "embeddings",
}

/**
 * 有序的跨端点回退表:请求的 endpoint 不被模型支持时,按此顺序挑选
 * 语义等价的端点(dispatch 层经 IR 翻译执行)。embeddings/images/videos
 * 不参与协议翻译。
 */
export const FALLBACK_ENDPOINTS: Partial<
  Record<ModelEndpoint, Array<ModelEndpoint>>
> = {
  responses: ["chat", "messages", "gemini"],
  messages: ["chat", "responses", "gemini"],
  chat: ["responses", "messages", "gemini"],
  gemini: ["chat", "messages", "responses"],
}

/**
 * 根据请求的 endpoint 从模型支持的 endpoint 列表中解析出实际执行的 endpoint 列表。
 * 不支持时可 fallback 到语义等价的 endpoint；embeddings 不做 fallback。
 * 返回空数组表示该模型不支持此 endpoint，应跳过。
 * `translated` 表示候选走的是 fallback 分支（dispatch 层需做协议翻译），
 * 供 `selectRouteTarget` 在同级候选中优先选原生 endpoint。
 *
 * fallback 映射（ordered candidates，所有命中的端点均作为候选）：
 * - 每个客户端端点都能回退到其余三个端点：同名 wire 的 codec 已具备
 *   双向 decode/encode，所有方向统一走 `wire-pairs.ts` 的表驱动翻译
 *   （缓存断点、结构化流 twin、memory trace 等专属行为由 `*-via-*`
 *   wrapper 以钩子形式挂在同一翻译器上）。
 * - embeddings/images/videos 不参与协议翻译。
 */
export function resolveEndpoints(
  supported: Array<ModelEndpoint>,
  requested: ModelEndpoint | undefined,
): Array<{ endpoint: ModelEndpoint; translated: boolean }> {
  if (!requested) {
    return supported.map((endpoint) => ({ endpoint, translated: false }))
  }
  return [requested, ...(FALLBACK_ENDPOINTS[requested] ?? [])]
    .filter((endpoint) => supported.includes(endpoint))
    .map((endpoint) => ({ endpoint, translated: endpoint !== requested }))
}

/**
 * connection 上某个模型映射是否匹配请求的模型 id(大小写不敏感)。
 *
 * account-managed connection 走 prefix 别名集合(nativeId / prefix/nativeId
 * / provider-nativeId / 裸名)+ 模型自身 aliases/hiddenAliases;
 * 普通 connection 只看 publicId/aliases/hiddenAliases。
 */
export function matchesConnectionModel(
  connection: ProviderConnection,
  model: ModelMapping,
  requestedId: string,
): boolean {
  const normalized = requestedId.toLowerCase()
  const ids =
    isAccountManagedConnection(connection) ?
      [
        ...buildConnectionModelAliases(connection, model.publicId),
        ...(model.aliases ?? []),
        ...(model.hiddenAliases ?? []),
      ]
    : [model.publicId, ...(model.aliases ?? []), ...(model.hiddenAliases ?? [])]
  return ids.some((id) => id.toLowerCase() === normalized)
}

/**
 * 该 connection 上此模型声明的端点集合。
 *
 * - `connection.models` 里的映射是首选来源;`endpoints: []` 沿用历史语义:
 *   只有 chat,且不再并入 `native_responses` 特性——逐模型声明优先于
 *   provider 级能力。
 * - 目录已加载(models 是数组)而模型不在其中:该 connection 明确不提供
 *   此模型,返回空数组,不回退全局目录。
 * - 仅 models 未加载(undefined/null,通配)时才查 `state.models` 目录;
 *   OAuth provider 的 `native_responses` 特性是目录之外的额外能力声明,
 *   只在这一支并入。
 * - 两边都没有信息时返回空数组,调用方应视为“未知”。
 */
export function connectionModelEndpoints(
  modelId: string,
  connection: ProviderConnection,
): Array<ModelEndpoint> {
  const mapping = findConnectionModel(connection, modelId)
  if (mapping) {
    return mapping.endpoints.length > 0 ? [...mapping.endpoints] : ["chat"]
  }
  if (connection.models !== undefined && connection.models !== null) {
    return []
  }
  const endpoints = new Set<ModelEndpoint>()
  for (const model of state.models?.data ?? []) {
    if (canonicalModelId(model.id) !== canonicalModelId(modelId)) continue
    for (const endpoint of model.supported_endpoints ?? []) {
      const mapped = URL_TO_ENDPOINT[endpoint]
      if (mapped) endpoints.add(mapped)
    }
  }
  if (oauthConnectionSupportsNativeResponses(connection)) {
    endpoints.add("responses")
  }
  return [...endpoints]
}

/**
 * The connection's mapping for a model, matched by every name it answers to.
 *
 * A client may ask for a model by a name that differs from the mapping's
 * public id: the public id carries a vendor prefix (`meta/muse-glimmer-1.5`)
 * while the client sends the bare model (`muse-glimmer-1.5`), the mapping
 * may declare aliases, and the upstream id may differ from both. Matching
 * only the public id loses the mapping, and the endpoint lookup then falls
 * through to the global catalog — which may list the model on a wire this
 * connection does not serve it on.
 */
function findConnectionModel(
  connection: ProviderConnection,
  modelId: string,
): ModelMapping | undefined {
  // 与 buildRouteTargets 一致:禁用的 mapping 不参与匹配——它声明的
  // endpoints 也不应让 connectionModelEndpoints 答出 ["chat"] 之类。
  const models = (connection.models ?? []).filter((model) => model.enabled)
  const byName = models.find((model) =>
    matchesConnectionModel(connection, model, modelId),
  )
  if (byName) return byName
  // canonicalized/thinking-stripped 引用或已解析的 upstreamId:
  // 第一遍按“客户端会发的名字”匹配,这里按规范化 native id 兜底。
  const nativeId = parseModelReference(modelId).nativeModelId
  const byPublicId = models.find(
    (model) => canonicalNativeModelId(model.publicId) === nativeId,
  )
  if (byPublicId) return byPublicId
  const byUpstreamId = models.find(
    (model) => canonicalNativeModelId(model.upstreamId) === nativeId,
  )
  if (byUpstreamId) return byUpstreamId
  // vendor 前缀 publicId 的裸名:`meta/muse-glimmer-1.5` 也应答 `muse-glimmer-1.5`。
  return models.find((model) => {
    const publicId = model.publicId
    const slash = publicId.lastIndexOf("/")
    if (slash <= 0) return false
    return canonicalNativeModelId(publicId.slice(slash + 1)) === nativeId
  })
}

function oauthConnectionSupportsNativeResponses(
  connection: ProviderConnection,
): boolean {
  const provider = getConnectionProvider(connection)
  if (!provider || !isOAuthProviderId(provider)) {
    return false
  }
  return getOAuthProviderDescriptor(provider).features.includes(
    "native_responses",
  )
}
