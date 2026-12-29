/**
 * Provider Connection 类型定义
 *
 * Provider Connection 表示一个上游服务实例(如 DeepSeek、OpenRouter、企业 vLLM),
 * Protocol 决定调用方式。同一 protocol 可被多个 connection 复用,新增 OpenAI/Anthropic
 * 兼容的服务商无需新增 TypeScript runtime 文件。
 */

import type { QuotaSnapshot } from "~/lib/quota/types"

import type { CredentialRefresherType } from "./credential-refresher"

import {
  PROVIDER_PROTOCOL_MAP,
  type NativeProviderProtocol,
} from "~/lib/provider-definitions"

const COMPATIBLE_PROTOCOLS = [
  "openai-compatible",
  "openai-responses-compatible",
  "anthropic-compatible",
  "gemini-compatible",
  // OpenCode Zen 免费车道:匿名上游,自带客户端指纹与工具白名单,
  // 因此有独立的 wire adapter,但仍是手工配置的端点连接(无账号生命周期)。
  "opencode-zen-free",
] as const

export type ProviderProtocol =
  | NativeProviderProtocol
  | (typeof COMPATIBLE_PROTOCOLS)[number]

const PROVIDER_PROTOCOLS: ReadonlyArray<ProviderProtocol> = [
  ...COMPATIBLE_PROTOCOLS,
  ...new Set(Object.values(PROVIDER_PROTOCOL_MAP)),
]

export function isProviderProtocol(value: string): value is ProviderProtocol {
  return PROVIDER_PROTOCOLS.includes(value as ProviderProtocol)
}

/**
 * 是否「plain connection」协议 —— 即 *-compatible 这类不绑定任何服务商、
 * 只描述线上协议的自定义上游。
 *
 * 与 isProviderProtocol 的区别：后者对 account-managed 的原生协议
 * (codex-native / copilot-native …) 也返回 true。只有这里返回 true 的
 * protocol 才是「同一个值底下挂着多个不同服务商」的那一类，统计汇总必须
 * 额外下沉到 connection 才能还原真实上游(见 lib/stats/provider-labels)。
 */
export function isCompatibleProtocol(
  value: string,
): value is (typeof COMPATIBLE_PROTOCOLS)[number] {
  return (COMPATIBLE_PROTOCOLS as ReadonlyArray<string>).includes(value)
}

export type ModelEndpoint =
  | "chat"
  | "responses"
  | "messages"
  | "gemini"
  | "embeddings"
  | "images"
  | "videos"

const MODEL_ENDPOINTS: ReadonlyArray<ModelEndpoint> = [
  "chat",
  "responses",
  "messages",
  "gemini",
  "embeddings",
  "images",
  "videos",
]

export function isModelEndpoint(value: string): value is ModelEndpoint {
  return MODEL_ENDPOINTS.includes(value as ModelEndpoint)
}

/**
 * 根据 protocol 返回默认的 model endpoints。
 *
 * 当用户通过 admin API 添加模型但未显式指定 endpoints 时使用此函数,
 * 确保默认 endpoint 与 protocol adapter 实际支持的能力匹配。
 *
 * - `anthropic-compatible` / `claude-native`: adapter 只实现 createMessages → `["messages"]`
 * - `gemini-compatible`: adapter 只实现 createGeminiGenerateContent → `["gemini"]`
 * - 其他所有 protocol: adapter 至少实现 createChatCompletions → `["chat"]`
 */
export function defaultEndpointsForProtocol(
  protocol: ProviderProtocol,
): Array<ModelEndpoint> {
  if (
    protocol === "anthropic-compatible"
    || protocol === "claude-native"
    || protocol === "minimax-native"
    || protocol === "zcode-native"
    || protocol === "zed-native"
    || protocol === "kiro-native"
  ) {
    return ["messages"]
  }
  if (
    protocol === "gemini-compatible"
    || protocol === "aistudio-native"
    || protocol === "gemini-native"
  ) {
    return ["gemini"]
  }
  return ["chat"]
}

/**
 * 上游提供 `/responses/compact` 服务端压缩的协议。
 *
 * compact 是 responses-native 的直通能力，不经过 chat hub 翻译
 * （见 docs/translation-conventions.md R1 的例外说明）：
 * - `codex-native`: `{base}/responses/compact`（ChatGPT 后端）。
 * - `xai-native`: 仅官方 API `api.x.ai/v1/responses/compact`
 *  （cli-chat-proxy 返回 404，compact 必须走官方地址）。
 * - `openai-responses-compatible`: OpenAI 官方 Responses API 已公开
 *  `POST /responses/compact`（`/responses` 上的内联 `compaction_trigger` 同样
 *  是标准输入项）；兼容站点不支持时执行层 404/405 回退到内联。
 */
const COMPACT_CAPABLE_PROTOCOLS: ReadonlySet<ProviderProtocol> = new Set([
  "codex-native",
  "xai-native",
  "openai-responses-compatible",
])

/**
 * LobsterAI 的 deepseek 系后端对 OpenAI 兼容 payload 格外挑剔，需要额外的严格
 * 归一化（applyStrictBackendNormalization）。直连上游逐项实测（同一账号、同一
 * payload 只改一处）：
 *
 * - 非自家形状的 `tool_call_id`：它无条件接受自家 `call_<n>_ET_…` 形状，外来 id
 *   回 500 "服务器内部错误"；按此形状确定性重写后 10/10 通过（含同轮多调用、
 *   多轮回放、它自己签发的 id 重写后回放）。
 * - 具名 / `required` 的 tool_choice、`n > 1`、json 型 response_format、
 *   裸字符串 image_url、role=developer、孤儿 tool 结果、声明 tools 时末尾为
 *   assistant → 均 500。
 * - 同一 payload 复测偶见 200（上游有滚动发布），故每项都按"曾 500"处理。
 *
 * glm/kimi/qwen/MiniMax 等其余模型对上述形状照收，不做归一化。
 */
export function isStrictOpenAICompatBackend(
  protocol: ProviderProtocol,
  upstreamModelId: string,
): boolean {
  return (
    protocol === "lobsterai-native"
    && /^deepseek/i.test((upstreamModelId ?? "").trim())
  )
}

export function supportsCompactEndpoint(protocol: ProviderProtocol): boolean {
  return COMPACT_CAPABLE_PROTOCOLS.has(protocol)
}

/**
 * 凭据鉴权模式。
 *
 * - `bearer`: `Authorization: Bearer <value>`(默认)。
 * - `header`: 自定义 header,需配合 `headerName`(如 `X-API-Key`)。
 *
 * 备注:原始方案区分 `api-key-header` 与 `custom-header`,实现上两者本质相同,
 * 收敛为单一 `header` 模式以简化分支。
 */
export type CredentialAuthMode = "bearer" | "header"

const CREDENTIAL_AUTH_MODES: ReadonlyArray<CredentialAuthMode> = [
  "bearer",
  "header",
]

export function isCredentialAuthMode(
  value: string,
): value is CredentialAuthMode {
  return CREDENTIAL_AUTH_MODES.includes(value as CredentialAuthMode)
}

/**
 * 凭据可用性状态机:
 * - `ready`: 可调度。
 * - `cooldown`: 临时冷却(429 / 上游 retry-after / 5xx 短退避),到期自动恢复。
 * - `auth_error`: 401/403 等鉴权错误,需手动激活。
 * - `quota_exhausted`: 明确余额/配额耗尽。默认配置长冷却(24h)后自动恢复,
 *   也可通过 admin API 手动 reset。
 * - `disabled`: 用户手动禁用。
 */
export type CredentialStatus =
  | "ready"
  | "cooldown"
  | "auth_error"
  | "quota_exhausted"
  | "disabled"

export interface ApiCredential {
  id: string
  label?: string
  authMode: CredentialAuthMode
  /** 当 authMode === "header" 时使用的 header 名,默认 "Authorization"。 */
  headerName?: string
  /** 凭据原始值(secret)。导出 API 必须脱敏。 */
  value: string
  enabled: boolean
  priority?: number
  weight?: number
  status: CredentialStatus
  cooldownUntil?: number
  lastRateLimitAt?: number
  lastErrorAt?: number
  lastError?: string
  createdAt: number
  updatedAt?: number
  /** 凭据刷新器类型。用于动态 token 刷新(Copilot/OAuth)。 */
  refresherType?: CredentialRefresherType
  /** 刷新所需的源材料(githubToken / refreshToken 等)。不对外暴露。 */
  context?: Record<string, unknown>
  // ── T5.2.5 Schema 终态归一化:从 metadata 提升的类型化字段 ──
  /** 配额快照(原 metadata.quotaInfo)。 */
  quota?: QuotaSnapshot
  /** 配额耗尽时间(原 metadata.quotaExhaustedAt / exhaustedAt,二合一)。 */
  exhaustedAt?: number
  /** 最近限流原因(原 metadata.lastRateLimitReason)。 */
  lastRateLimitReason?: string
}

export interface ModelMapping {
  /** 对客户端暴露的模型名,例如 `deepseek-v4-flash`。 */
  publicId: string
  /** 请求上游时实际使用的模型名。 */
  upstreamId: string
  /** 客户端可用的别名(也对外暴露)。 */
  aliases?: Array<string>
  /**
   * 可路由但不进入 `/v1/models` 的兼容 ID。
   * 与独立的 `hidden: true` mapping 不同:这里只是同一 mapping 的附加
   * 匹配名,upstream 仍沿用本 mapping 的 upstreamId。
   */
  hiddenAliases?: Array<string>
  /**
   * 可路由但不进入 `/v1/models`。
   * Windsurf 折叠后的思考档位变体用独立 hidden mapping 承载,
   * 这样 route target 能拿到该档位自己的 upstreamId——dispatch 会把
   * payload.model 覆盖成 target.upstreamModelId,挂在 head 别名上会在
   * 真实链路里丢档。
   */
  hidden?: boolean
  name?: string
  vendor?: string
  endpoints: Array<ModelEndpoint>
  enabled: boolean
  pickerEnabled?: boolean
  pickerCategory?: string
  /**
   * 上游声明的思考档位，弱到强（`minimal` … `max`）。provider 发现自己那
   * 个模型的档位后写在这里；未声明即未知，请求原样转发。对外投影与请求钳制
   * 都只看这一份（见 `~/lib/reasoning-effort`）。
   */
  efforts?: Array<string>
  metadata?: Record<string, unknown>
}

type ModelDiscoveryMode = "merge" | "replace" | "manual-only"

export interface ModelDiscoveryConfig {
  enabled: boolean
  /**
   * 自定义模型列表端点(相对 baseUrl 或绝对 URL)。
   * 默认 `${baseUrl}/models`。
   */
  endpoint?: string
  intervalMs?: number
  mode?: ModelDiscoveryMode
  include?: Array<string>
  exclude?: Array<string>
  /**
   * 只保留上游自己标记为免费的模型(`isFree: true`)。
   *
   * 免费车道(如 Kilo 公共网关)的 `/models` 一次返回全量目录——实测 390 个
   * 模型里只有 16 个匿名可用,其余带上任何请求都 401。开了这个开关,发现结果
   * 只剩免费切片,连接不会挂上一堆必然失败的付费 id。
   */
  freeOnly?: boolean
}

export interface ProviderConnection {
  id: string
  /** Owning user ID for strict multi-user pool isolation. */
  ownerUserId?: string
  name: string
  protocol: ProviderProtocol
  /**
   * 上游 API 根地址。
   * 可写带版本前缀(如 `https://api.deepseek.com/v1`)，也可写到服务根
   * (如 `https://ark.cn-beijing.volces.com/api/coding`)：
   * 对 `/messages`、`/chat/completions` 等标准路径，adapter 会在缺少
   * `/v1` 时自动补上。
   */
  baseUrl: string
  enabled: boolean
  priority: number
  weight?: number
  /** Provider 级固定 header(不应包含 secret)。 */
  headers?: Record<string, string>
  modelDiscovery?: ModelDiscoveryConfig
  /** 手工声明、覆盖或补充模型;与自动发现结果按 mode 合并。 */
  models?: Array<ModelMapping>
  credentials: Array<ApiCredential>
  /** 上次自动模型发现时间。 */
  lastModelDiscoveryAt?: number
  /** 上次自动模型发现错误。 */
  lastModelDiscoveryError?: string
  createdAt: number
  updatedAt?: number
  /** 扩展元数据。用于 account→connection 适配时承载 provider-specific 字段(cpaMetadata, proxyUrl 等)。 */
  metadata?: Record<string, unknown>
  // ── T5.2.5 Schema 终态归一化:从 metadata 提升的类型化字段 ──
  /** 代理 URL(原 metadata.proxyUrl / settings.proxyUrl)。 */
  proxyUrl?: string
  /** 模型前缀(原 metadata.modelPrefix / settings.modelPrefix)。 */
  modelPrefix?: string
  /**
   * 去掉 responses 转发中的 `previous_response_id`(无状态转发)。
   * `previous_response_id` 是可选的有状态链式特性(OpenAI / xAI 支持),
   * 部分第三方中转不支持,带上会直接 400(如 atria 的 `upstream_error`)。
   * 开启后该 connection 的 `/v1/responses` 转发不再携带该字段,代理侧用
   * 本地转录本把历史合并成自包含 input 再转发(记忆尽力保留,客户端无
   * 感知);转录本缺失(重启/淘汰/首轮)时退化为无状态(只含本轮 input)。
   * 默认 false(透传)。
   */
  stripPreviousResponseId?: boolean
}

/**
 * 调度单位:把 (connection, credential, model, endpoint) 展平为可路由的目标。
 * 选择器从所有候选 RouteTarget 中按优先级/权重挑选。
 *
 * 批次 3：account 字段已删除。protocol adapter 通过 connectionToAccount(connection)
 * 从 connection 派生 Account。
 */
export interface RouteTarget {
  /** Group member that produced this target, including its effort/fast suffixes. */
  groupMember?: string
  connectionId: string
  connectionName: string
  protocol: ProviderProtocol
  credentialId: string
  publicModelId: string
  upstreamModelId: string
  endpoint: ModelEndpoint
  connectionPriority: number
  connectionWeight: number
  credentialPriority: number
  credentialWeight: number
  /**
   * 通配 target 标志:由 availableModels === undefined 的 account 生成,
   * 可匹配任意请求模型但优先级最低(仅作兜底)。
   * session affinity 不应粘住通配 target —— 当专用 connection 可用时应
   * 优先走专用,避免通配 account 抢占本该路由到专用 provider 的请求。
   */
  isWildcard?: boolean
  /**
   * 协议转换标志:请求的 endpoint 不被该 model 支持,`resolveEndpoints`
   * 回退到了语义等价的 endpoint(如 chat 请求落到 messages 上游),
   * dispatch 层会做协议翻译。
   *
   * 翻译是有损的(client 的 cache_control 断点会丢失、字段降级),因此
   * `selectRouteTarget` 在同一层级内优先选择原生 endpoint 的 target,
   * 仅当没有原生候选时才使用翻译 target(failover 时仍可回退到它)。
   */
  isTranslated?: boolean
}

/**
 * 默认值常量。集中放置便于跨模块复用。
 */
export const DEFAULTS = {
  CONNECTION_PRIORITY: 10,
  CONNECTION_WEIGHT: 1,
  CREDENTIAL_PRIORITY: 0,
  CREDENTIAL_WEIGHT: 1,
  COOLDOWN_5XX_MS: 30_000,
  COOLDOWN_NETWORK_MS: 15_000,
  COOLDOWN_429_FALLBACK_MS: 60_000,
  QUOTA_EXHAUSTED_AUTO_RECOVERY_MS: 24 * 60 * 60 * 1000,
  MODEL_DISCOVERY_INTERVAL_MS: 60 * 60 * 1000,
} as const
