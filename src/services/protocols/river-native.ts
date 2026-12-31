/**
 * River Native Protocol Adapter（River Pilot 托管账号）。
 *
 * 上游 `https://services.river.ai/river-pilot/v1` 同一基址下分两条线：
 * - Responses：`POST /responses`，服务 `owned_by` 非 anthropic/gemini 的模型
 *   （含 River 自营开源模型与 OpenAI 系）；
 * - Messages：`POST /messages`，服务 `owned_by == "anthropic"` 的模型。
 * gemini 模型在该服务走 Interactions API（`POST /v1beta/interactions`），
 * 本仓暂无该 wire，故模型发现直接跳过 gemini 模型，不误报可用。
 *
 * 伪装口径与官方守护进程一致（安装构建 261227-14b02315 对应的提交：
 * crates/core/presets/river.toml、crates/harness/src/{responses,messages,auth}.rs）：
 * - 每条请求带 `User-Agent: river-pilot/<build>`（凭据上下文存的本机真实
 *   构建号，缺失时回落最近发布构建，见 services/river/constants.ts）；
 *   连接上用户自配的 UA 优先。
 * - 两条线都**恒流式**（守护进程 body 里 `stream: true` 写死）：客户端要
 *   非流式时由本适配器把 SSE 聚合回整包。
 * - Responses **按官方白名单从零重建 body**（守护进程 body_for 的字段集）：
 *   `model`、`input`、`tools`、`tool_choice`、`parallel_tool_calls: true`、
 *   `stream: true`、`store: false`、`include: ["reasoning.encrypted_content"]`、
 *   `instructions`、`reasoning`、`prompt_cache_key`；客户端自带的
 *   temperature / max_output_tokens / text / metadata 等字段不会出站。
 *   `input` 逐项按官方 input_items 整理（去 id/native_step、annotations 过滤、
 *   river owner 的 developer/system 降级为 user 与明文 reasoning 保留等）。
 *   `reasoning` 只发 `{effort, summary: "auto"}`，effort 按 owner 档位表钳制
 *   （river → low/high/max，表外落 high），空值不发。
 *   `prompt_cache_key`：meta 系模型固定 `"river-pilot"`
 *   （ownerDialects.meta.cacheKey），其余优先客户端已给，其次用会话作用域 id。
 * - Messages 带 `anthropic-version: 2023-06-01`，并恒带守护进程的默认 beta
 *   `thinking-binding-controls-2026-08-01`（客户端转发的 beta 依次排在其后）；
 *   body 缺省补 `max_tokens`（`-4-5` 系 64k，其余 128k）与官方 adaptive
 *   thinking 块（带 `block_binding.prefix_mismatch_behavior = "drop_block"`）。
 * - hosted web_search 的工具替换与 `web_search_call.action.sources` 暂未移植
 *   （客户端带什么工具就发什么）；meta 的 messagePhases 等不适用于免费模型。
 */

import {
  performanceFetch as fetch,
  serializeUpstreamBody,
} from "~/lib/upstream-performance"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import {
  RIVER_API_BASE_URL,
  RIVER_ANTHROPIC_BETA,
  RIVER_ANTHROPIC_VERSION,
  RIVER_MESSAGES_THINKING,
  RIVER_META_CACHE_KEY,
  RIVER_RESPONSES_INCLUDE,
  riverEffortsForOwner,
  riverMessagesMaxTokens,
  riverUserAgent,
} from "~/services/river/constants"
import { riverBuildOf } from "~/services/oauth/river"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { readSettingString } from "~/services/oauth/token-response"
import { collectResponsesFromEventStream } from "~/services/responses/sse-collector"
import type { AnthropicMessagesPayload } from "./anthropic/types"
import { discoverJsonModels, discoveredModelMappings } from "./discover-models"
import { planResponsesContinuation } from "./openai-responses-continuation"
import {
  recordStatelessTranscript,
  snoopResponsesStreamForTranscript,
} from "./openai-responses-transcript"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesReasoningEffort,
  ResponsesResponse,
} from "./responses/types"
import { aggregateAnthropicStream } from "./sse-aggregate"
import {
  buildBaseHeaders,
  connectionFetchInit,
  detectAnthropicStreamError,
  detectResponsesStreamError,
  getHeader,
  handleUpstreamFailure,
  joinUrl,
  safeSseStream,
  setHeader,
} from "./shared"
import type {
  AdapterMessagesResult,
  AdapterParams,
  AdapterResponsesResult,
  ProtocolAdapter,
} from "./types"

function buildRiverHeaders(
  connection: ProviderConnection,
  credential: ApiCredential,
  accessToken?: string,
): Record<string, string> {
  const headers = buildBaseHeaders(connection, credential)
  // OAuth 连接的 credential.authMode 是 "header"（createOAuthConnection），
  // buildBaseHeaders 会原样写 `Authorization: <token>`；River 只认
  // `Authorization: Bearer <token>`（守护进程 auth = "bearer"），必须补前缀。
  const token = accessToken ?? credential.value
  if (token) {
    setHeader(headers, "Authorization", `Bearer ${token}`)
  }
  if (!getHeader(headers, "user-agent")) {
    setHeader(headers, "User-Agent", riverUserAgent(riverBuildOf(connection)))
  }
  return headers
}

/**
 * 上游基址：OAuth 连接把 baseUrl 写在 metadata.settings 里（顶层
 * connection.baseUrl 为空串，见 applyOAuthConnectionSettings），管理员在
 * 连接上显式改过顶层 baseUrl 时以顶层为准，最后回落官方常量。
 */
function riverBaseUrl(connection: ProviderConnection): string {
  const top = connection.baseUrl?.trim()
  if (top) return top
  return readSettingString(connection, "baseUrl") ?? RIVER_API_BASE_URL
}

/**
 * 发一条 River POST：access token 由 ensureOAuthConnectionAccessToken 取
 * （临近过期会先刷新）；上游回 401 时强制刷新一次再重发。和 raccoon /
 * astudio 等 OAuth 适配器同一套，避免一次 401 就被 dispatch 记成
 * auth_error 把整条连接锁死。
 */
async function postRiver(
  params: {
    connection: ProviderConnection
    credential: ApiCredential
    signal?: AbortSignal
  },
  path: string,
  body: object,
  decorate?: (headers: Record<string, string>) => void,
): Promise<Response> {
  const { connection, credential, signal } = params
  const url = joinUrl(riverBaseUrl(connection), path)
  const send = (accessToken: string | undefined) => {
    const headers = buildRiverHeaders(connection, credential, accessToken)
    decorate?.(headers)
    return fetch(
      url,
      connectionFetchInit(connection, {
        method: "POST",
        headers,
        body: serializeUpstreamBody(body),
        signal,
      }),
    )
  }
  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  let response = await send(token)
  if (response.status === 401 && token) {
    signal?.throwIfAborted()
    const renewed = await ensureOAuthConnectionAccessToken(
      connection,
      credential,
      { forceRefresh: true, failedAccessToken: token },
    )
    if (renewed && renewed !== token) {
      await response.body?.cancel().catch(() => {})
      response = await send(renewed)
    }
  }
  return response
}

/** 模型清单里记的 `owned_by`（ModelMapping.vendor），缺省 undefined。 */
function riverOwnerOf(
  connection: ProviderConnection,
  upstreamModelId: string,
): string | undefined {
  const mapping = connection.models?.find(
    (model) =>
      model.upstreamId === upstreamModelId
      || model.publicId === upstreamModelId
      || model.aliases?.includes(upstreamModelId)
      || model.hiddenAliases?.includes(upstreamModelId),
  )
  return typeof mapping?.vendor === "string" ?
      mapping.vendor.toLowerCase()
    : undefined
}

/**
 * 官方 Messages 请求恒带默认 beta；客户端转发的 flag 排在其后并去重
 * （messages.rs `with_header` 的 `{ANTHROPIC_BETA},{value}` 同序）。
 */
function riverAnthropicBeta(forwarded: string | undefined): string {
  const flags = [RIVER_ANTHROPIC_BETA]
  for (const flag of (forwarded ?? "").split(",")) {
    const trimmed = flag.trim()
    if (trimmed && !flags.includes(trimmed)) flags.push(trimmed)
  }
  return flags.join(",")
}

type RiverThinking = NonNullable<AnthropicMessagesPayload["thinking"]>

/**
 * 官方恒带 adaptive thinking 块（block_binding 与默认 beta 配套）。调用方
 * 自己声明了 thinking 就保留其选择，只补缺省的 block_binding；没声明时用
 * 守护进程那一份。
 */
function riverThinking(thinking: RiverThinking | undefined): RiverThinking {
  if (!thinking) return { ...RIVER_MESSAGES_THINKING }
  if (thinking.type === "adaptive" && !thinking.block_binding) {
    return {
      ...thinking,
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    }
  }
  return thinking
}

type RiverModelRow = { id?: unknown; owned_by?: unknown }

type InputRecord = Record<string, unknown>

function isRecord(value: unknown): value is InputRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * 不能发给 River 的 hosted / 服务端工具记录：官方 input_items 会丢掉 hosted
 * 记录（web_search_call / anthropic_block / anthropic_pause）；另外 River 网关
 * 对 local_shell_call、image_generation_call 这类记录直接回 400
 * invalid_request（实测），一并丢弃。
 */
const RIVER_DROPPED_INPUT_TYPES = new Set([
  "web_search_call",
  "anthropic_block",
  "anthropic_pause",
  "local_shell_call",
  "image_generation_call",
  "file_search_call",
  "computer_call",
  "computer_call_output",
  "code_interpreter_call",
  "mcp_call",
  "mcp_list_tools",
  "mcp_approval_request",
  "mcp_approval_response",
])

/**
 * 官方 outgoing_annotations：annotations 开启（river Responses dialect 为 true）
 * 时只留带文本偏移（start_index/end_index）的引用，空数组整个去掉。
 */
function stripRiverAnnotations(part: InputRecord): void {
  const annotations = part.annotations
  if (!Array.isArray(annotations)) return
  const kept = annotations.filter(
    (annotation) =>
      isRecord(annotation)
      && Number.isInteger(annotation.start_index)
      && Number.isInteger(annotation.end_index)
      && (annotation.start_index as number) >= 0
      && (annotation.end_index as number) >= 0,
  )
  if (kept.length === 0) delete part.annotations
  else part.annotations = kept
}

/**
 * 官方 input_items 的逐项整理（responses.rs）：
 * - message / function_call 去掉 `id`，所有 item 去掉内部的 `native_step`；
 * - message 的 content 去掉内部附件字段，annotations 按上面过滤；
 *   owner 为 river 时把对话中途的 developer/system 消息改成 user
 *   （river.toml inlineDeveloperAsUserOwners = ["river"]）；
 * - function_call_output 去掉 River Pilot 内部字段 is_error/capture/exit_code；
 * - reasoning 去掉 source/native_step；`reasoningText` 只在 river owner 开启，
 *   其余 owner 去掉明文 `content`（只留 summary/加密块）。
 */
function shapeRiverInputItem(
  item: unknown,
  inlineDeveloperAsUser: boolean,
  keepReasoningContent: boolean,
): unknown | null {
  if (!isRecord(item)) return item
  // Responses 允许省略 `type` 只写 role 的消息项；官方的 Item::Message 恒带
  // type "message"，这里按消息项处理（否则会漏掉下面这些整理）。
  const type =
    typeof item.type === "string" ? item.type
    : typeof item.role === "string" ? "message"
    : ""
  if (RIVER_DROPPED_INPUT_TYPES.has(type)) return null
  const next: InputRecord = { ...item }
  delete next.native_step
  if (type === "message" || type === "function_call") delete next.id
  if (type === "function_call_output") {
    delete next.is_error
    delete next.capture
    delete next.exit_code
    return next
  }
  if (type === "reasoning") {
    delete next.source
    if (!keepReasoningContent) delete next.content
    return next
  }
  if (type === "message") {
    if (typeof next.type !== "string") next.type = "message"
    if (Array.isArray(next.content)) {
      next.content = next.content.map((part) => {
        if (!isRecord(part)) return part
        const copy: InputRecord = { ...part }
        delete copy.attached_video
        delete copy.attached_pdf
        stripRiverAnnotations(copy)
        return copy
      })
    }
    if (
      inlineDeveloperAsUser
      && (next.role === "developer" || next.role === "system")
    )
      next.role = "user"
  }
  return next
}

function shapeRiverInput(
  input: ResponsesPayload["input"],
  owner: string | undefined,
): ResponsesPayload["input"] {
  // 官方 input 恒为 item 数组（Item::user_text 包装），字符串入参转成单条
  // user message，保持出站形状与守护进程一致。
  if (typeof input === "string") {
    return [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: input }],
      },
    ] as unknown as ResponsesPayload["input"]
  }
  if (!Array.isArray(input)) return input
  const inlineDeveloperAsUser = owner === "river"
  const keepReasoningContent = owner === "river"
  const shaped: Array<unknown> = []
  for (const item of input) {
    const next = shapeRiverInputItem(
      item,
      inlineDeveloperAsUser,
      keepReasoningContent,
    )
    if (next !== null) shaped.push(next)
  }
  return shaped as unknown as ResponsesPayload["input"]
}

/**
 * 官方 dialect.effort：不在模型档位表里的档位一律落到 `high`（没有 high 时
 * 取最强一档）；空值不发 `reasoning`。路由层已按模型公布的档位钳过一次，
 * 这里兜住未声明 efforts 的连接与直接调用适配器的路径。
 */
function riverEffort(
  requested: string | undefined,
  owner: string | undefined,
): string | undefined {
  if (!requested) return undefined
  const allowed = riverEffortsForOwner(owner)
  if (allowed.includes(requested)) return requested
  return allowed.includes("high") ? "high" : allowed[allowed.length - 1]
}

function riverEndpointsForModel(
  model: RiverModelRow,
): Array<"responses" | "messages"> | null {
  if (model.owned_by === "gemini") return null
  if (model.owned_by === "anthropic") return ["messages"]
  return ["responses"]
}

async function createRiverResponses(
  params: AdapterParams<ResponsesPayload>,
): Promise<AdapterResponsesResult> {
  const { target, connection, credential, payload, ctx } = params
  // River 上游无状态（恒 store:false、不认 previous_response_id），但 WS 客户端
  // （Maka/Codex）会用 previous_response_id 只发增量。沿用无状态 Responses 的
  // 续接：从本地 transcript 补全整段历史，再按官方白名单重建 body 发出；
  // 增量请求缺本地历史时抛 LocalResponsesHistoryError，让客户端整段重发。
  const plan = planResponsesContinuation({
    connection,
    credential,
    payload: { ...payload, store: false },
    ctx,
  })
  const request = plan.payload
  const owner = riverOwnerOf(connection, target.upstreamModelId)
  const promptCacheKey =
    owner === "meta" ? RIVER_META_CACHE_KEY : (
      (request.prompt_cache_key
      ?? ctx?.conversationScopeId
      ?? ctx?.transcriptScopeId)
    )
  const effort = riverEffort(request.reasoning?.effort, owner)
  // 官方白名单重建（responses.rs body_for 的全部字段，按守护进程的参数处理）。
  // 只属于 River 这条线：其它 provider 的 adapter 不做重建，仍透传客户端 payload。
  const upstreamPayload: ResponsesPayload = {
    model: target.upstreamModelId,
    input: shapeRiverInput(request.input, owner),
    instructions: request.instructions ?? "",
    tools: request.tools ?? [],
    store: false,
    // 官方 include 只有这一项（hosted search 时再加 sources，本层不做）。
    include: [...RIVER_RESPONSES_INCLUDE],
    parallel_tool_calls: request.parallel_tool_calls ?? true,
    tool_choice: request.tool_choice ?? "auto",
    // 守护进程恒流式；客户端要非流式时在下面聚合回整包。
    stream: true,
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(effort ?
      {
        reasoning: {
          effort: effort as ResponsesReasoningEffort,
          summary: "auto",
        },
      }
    : {}),
  }
  const response = await postRiver(params, "/responses", upstreamPayload)
  if (!response.ok) {
    await handleUpstreamFailure(
      response,
      credential,
      "Failed to create response",
      "river-native",
    )
  }
  const stream = (await safeSseStream(
    response,
    detectResponsesStreamError,
  )) as unknown as AsyncIterable<CopilotStreamEventLike>
  const record = plan.record
  if (payload.stream) {
    return {
      credentialId: credential.id,
      response:
        record ? snoopResponsesStreamForTranscript(stream, record) : stream,
    } satisfies AdapterResponsesResult
  }
  const body = (await collectResponsesFromEventStream(
    stream,
    target.upstreamModelId,
  )) as ResponsesResponse
  const responseId = typeof body.id === "string" ? body.id.trim() : ""
  if (record && responseId && body.status !== "failed") {
    recordStatelessTranscript({
      ...record,
      responseId,
      output: Array.isArray(body.output) ? body.output : [],
    })
  }
  return { credentialId: credential.id, response: body }
}

async function createRiverMessages(
  params: AdapterParams<AnthropicMessagesPayload>,
): Promise<AdapterMessagesResult> {
  const { target, credential, payload, ctx } = params
  const upstreamPayload: AnthropicMessagesPayload = {
    ...payload,
    model: target.upstreamModelId,
    max_tokens:
      payload.max_tokens ?? riverMessagesMaxTokens(target.upstreamModelId),
    thinking: riverThinking(payload.thinking),
    // 守护进程恒流式；客户端要非流式时在下面聚合回整包。
    stream: true,
  }
  const response = await postRiver(
    params,
    "/messages",
    upstreamPayload,
    (headers) => {
      setHeader(headers, "anthropic-version", RIVER_ANTHROPIC_VERSION)
      setHeader(
        headers,
        "anthropic-beta",
        riverAnthropicBeta(ctx?.forwardedHeaders?.["anthropic-beta"]),
      )
    },
  )
  if (!response.ok) {
    await handleUpstreamFailure(
      response,
      credential,
      "Failed to create messages",
      "river-native",
    )
  }
  const stream = await safeSseStream(response, detectAnthropicStreamError)
  if (payload.stream) {
    return {
      credentialId: credential.id,
      response: stream as AsyncIterable<unknown>,
    } satisfies AdapterMessagesResult
  }
  return {
    credentialId: credential.id,
    response: await aggregateAnthropicStream(
      stream as AsyncIterable<{ data?: string }>,
      target.upstreamModelId,
    ),
  } satisfies AdapterMessagesResult
}

export const riverNativeAdapter: ProtocolAdapter = {
  protocol: "river-native",

  async discoverModels({ connection, credential, signal }) {
    const token = await ensureOAuthConnectionAccessToken(connection, credential)
    const body = (await discoverJsonModels({
      // discoverJsonModels 读顶层 connection.baseUrl；OAuth 连接的基址在
      // settings 里，这里先解析好再交给它。
      connection: { ...connection, baseUrl: riverBaseUrl(connection) },
      credential,
      signal,
      headers: buildRiverHeaders(connection, credential, token),
      providerLabel: "river-native",
    })) as { data?: Array<RiverModelRow> }
    if (!Array.isArray(body.data)) return []
    const usable = body.data.filter((model) =>
      Boolean(riverEndpointsForModel(model)),
    )
    return discoveredModelMappings(usable, (id) => {
      const model = usable.find((m) => m.id === id)
      return riverEndpointsForModel(model ?? {}) ?? ["responses"]
    }).map((mapping) => ({
      ...mapping,
      // 档位表按模型清单里的 owned_by（存在 vendor）取官方 ownerDialects。
      efforts: riverEffortsForOwner(mapping.vendor),
    }))
  },

  createResponses: createRiverResponses,
  createMessages: createRiverMessages,
}
