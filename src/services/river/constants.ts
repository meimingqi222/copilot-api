import type { ProviderConnection } from "~/lib/provider-connections"

/**
 * River Pilot 托管账号（River）的上游常量。
 *
 * 接口面来自开源客户端 riverai-org/river-pilot 的 preset 数据
 * （crates/core/presets/river.toml）与守护进程的实际请求构造：
 *
 * - Responses  服务 `POST https://services.river.ai/river-pilot/v1/responses`
 *            （`data[].owned_by` 非 anthropic/gemini 的模型）
 * - Messages   服务 `POST https://services.river.ai/river-pilot/v1/messages`
 *            （`owned_by == "anthropic"` 的模型）
 * - Gemini 模型在该服务走 Interactions API，本次不实现，故不纳管。
 * - 模型列表   `GET  https://services.river.ai/river-pilot/v1/models`
 * - 用量限制   `GET  https://services.river.ai/river-pilot/v1/account/limits`
 * - OAuth      issuer `https://services.river.ai/river-pilot`，
 *            RFC 8414 发现端点在 `/.well-known/oauth-authorization-server/river-pilot`，
 *            无 scope、无 client_secret（`token_endpoint_auth_methods_supported: ["none"]`），
 *            授权码 + PKCE S256，access token 寿命约 15 分钟，refresh token 每次轮换，
 *            且服务端支持“同一 refresh token 在短时间内重问同一个后继”。
 */

export const RIVER_ISSUER = "https://services.river.ai/river-pilot"
export const RIVER_AUTHORIZE_URL = `${RIVER_ISSUER}/oauth/authorize`
export const RIVER_TOKEN_URL = `${RIVER_ISSUER}/oauth/token`
export const RIVER_CLIENT_ID = "river-pilot"
export const RIVER_API_BASE_URL = "https://services.river.ai/river-pilot/v1"
export const RIVER_LIMITS_URL =
  "https://services.river.ai/river-pilot/v1/account/limits"

/** loopback 回调端口：River Pilot 本体用任意空闲端口，这里固定一个空闲号。 */
export const RIVER_CALLBACK_PORT = 1456
export const RIVER_REDIRECT_URI = `http://127.0.0.1:${RIVER_CALLBACK_PORT}/auth/callback`

/** access token 仅约 15 分钟；提前 2 分钟刷新，避免临期请求撞上失效。 */
export const RIVER_REFRESH_LEAD_MS = 2 * 60 * 1000

/**
 * River Pilot 守护进程发给每个上游的 User-Agent 是 `river-pilot/<build>`：
 * build 为已发布构建号 `YYMMDD-COMMIT8`（如本机安装的 `261227-14b02315`），
 * 开发构建发 `river-pilot/dev`。UA 与构建号不一致、或发 dev，是服务端风控
 * （含 `X-River-Min-Client-Version` 最低版本门槛）最容易识别的信号，故：
 * 从本机应用 bundle 读到的真实构建号存进凭据上下文，导入与登录时落盘；
 * 读不到时用最近一个已发布构建号，而不是 `dev`。
 */
export const RIVER_DEFAULT_BUILD = "261227-14b02315"

const BUILD_TOKEN = /^[A-Za-z0-9-]+$/

export function riverUserAgent(build: string | undefined): string {
  const valid =
    build && build.length > 0 && BUILD_TOKEN.test(build) ? build : undefined
  return `river-pilot/${valid ?? RIVER_DEFAULT_BUILD}`
}

/** 服务端给 Interactions 线的版本头；Messages 线固定 anthropic-version。 */
export const RIVER_ANTHROPIC_VERSION = "2023-06-01"

/**
 * Messages 线恒带的默认 anthropic-beta（守护进程 messages.rs 的 ANTHROPIC_BETA）。
 * 与下面的 adaptive thinking 块（block_binding）配套；客户端转发的 beta 依次排在其后。
 */
export const RIVER_ANTHROPIC_BETA = "thinking-binding-controls-2026-08-01"

/** 官方 Messages 请求恒带的 thinking 配置（messages.rs body 里写死）。 */
export const RIVER_MESSAGES_THINKING = {
  type: "adaptive",
  display: "summarized",
  block_binding: { prefix_mismatch_behavior: "drop_block" },
} as const

/** 官方 Messages 的 max_tokens 缺省：-4-5 系 64k，其余 128k（messages.rs max_tokens）。 */
export function riverMessagesMaxTokens(model: string): number {
  return model.includes("-4-5") ? 64_000 : 128_000
}

/** meta 系模型的固定 prompt_cache_key（river.toml ownerDialects.meta.cacheKey）。 */
export const RIVER_META_CACHE_KEY = "river-pilot"

// Resolve the actual upstream model before aliases shared by other owners.
export function riverOwnerOf(
  connection: ProviderConnection,
  upstreamModelId: string,
): string | undefined {
  const mapping =
    connection.models?.find((model) => model.upstreamId === upstreamModelId)
    ?? connection.models?.find(
      (model) =>
        model.publicId === upstreamModelId
        || model.aliases?.includes(upstreamModelId)
        || model.hiddenAliases?.includes(upstreamModelId),
    )
  return typeof mapping?.vendor === "string" ?
      mapping.vendor.toLowerCase()
    : undefined
}

/**
 * Responses 线的思考档位表（river.toml：providers.dialect.efforts 与
 * ownerDialects.<owner>.efforts）。免费的两个模型（Kimi 3.1 Pro / DS 4.1
 * Flash）在模型清单里 owned_by 都是 "river"，走 ownerDialects.river。
 */
const RIVER_EFFORTS_BY_OWNER: Record<string, ReadonlyArray<string>> = {
  river: ["low", "high", "max"],
  meta: ["minimal", "low", "medium", "high", "xhigh", "max"],
}

/** 没有 owner 覆盖时用 providers.dialect.efforts。 */
export const RIVER_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"] as const

export function riverEffortsForOwner(owner: string | undefined): Array<string> {
  const list = owner ? RIVER_EFFORTS_BY_OWNER[owner.toLowerCase()] : undefined
  return [...(list ?? RIVER_DEFAULT_EFFORTS)]
}

/** 与守护进程一致：Responses 请求恒带 `store: false`（无状态全量历史）。 */
export const RIVER_RESPONSES_INCLUDE = ["reasoning.encrypted_content"] as const
