import {
  performanceFetch as fetch,
  readUpstreamJson,
  serializeUpstreamBody,
} from "~/lib/upstream-performance"

/**
 * OpenAI Responses-compatible Protocol Adapter。
 *
 * 适用于任何遵循 OpenAI Responses API(`/v1/responses`)协议的上游
 * (OpenAI 官方、以及兼容该协议的第三方服务)。同时支持 Chat Completions
 * 端点,便于在同一 connection 上为不同模型分别启用 `chat` / `responses`。
 *
 * 与 `openai-compatible` 的区别:本 adapter 额外实现 `createResponses`,
 * 让 `/v1/responses` 客户端请求可直接路由到 Endpoint Connection,无需
 * Account 路径或 chat→responses 翻译。
 */

import type { ChatCompletionResponse } from "~/services/protocols/chat/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import { logger } from "~/lib/logger"
import { asRecord } from "~/lib/json-shape"
import { currentLogContext } from "~/lib/log-context"
import { dumpUpstreamResponsesWire } from "~/lib/request-dump"
import {
  buildBaseHeaders,
  connectionFetchInit,
  detectResponsesStreamError,
  handleUpstreamFailure,
  joinUrl,
  safeSseStream,
} from "~/services/protocols/shared"

import type { AdapterResponsesResult, ProtocolAdapter } from "./types"

import {
  recordStatelessTranscript,
  sanitizeStatelessInputItems,
  snoopResponsesStreamForTranscript,
} from "./openai-responses-transcript"
import {
  noteDeltaIgnored,
  planResponsesContinuation,
  refusesPreviousResponse,
} from "./openai-responses-continuation"
import { discoverJsonModels, discoveredModelMappings } from "./discover-models"
import { createOpenAICompatibleChatCompletion } from "./openai-compatible-chat"
import { openAICompatibleAdapter } from "./openai-compatible"
import {
  COMPACTION_TRIGGER_ITEM_TYPE,
  stripCompactionTrigger,
} from "~/services/responses/compact"
import {
  replayResponsesReasoningText,
  replaysReasoningText,
} from "~/services/protocols/reasoning-replay"

function classifyDiscoveredModelEndpoints(
  id: string,
): Array<"chat" | "responses" | "embeddings"> {
  if (/embed/i.test(id)) return ["embeddings"]
  // Default: expose both chat and responses so /v1/chat/completions and
  // /v1/responses clients can both route to discovered models. Users can
  // trim endpoints per-model in the admin UI if the upstream lacks one.
  return ["chat", "responses"]
}

export const openAIResponsesCompatibleAdapter: ProtocolAdapter = {
  protocol: "openai-responses-compatible",

  async discoverModels({ connection, credential, signal }) {
    const body = (await discoverJsonModels({
      connection,
      credential,
      signal,
      headers: buildBaseHeaders(connection, credential),
      providerLabel: "openai-responses-compatible",
    })) as {
      data?: Array<{ id: string; object?: string; owned_by?: string }>
    }
    if (!body.data || !Array.isArray(body.data)) {
      return []
    }
    return discoveredModelMappings(body.data, classifyDiscoveredModelEndpoints)
  },

  async createChatCompletions(params) {
    return createOpenAICompatibleChatCompletion(params, {
      providerLabel: "openai-responses-compatible",
      parseNonStream: (raw) => raw as unknown as ChatCompletionResponse,
    })
  },

  // Embeddings share the OpenAI HTTP wire; discovered `*embed*` ids map here
  // and must be servable instead of failing with "does not support".
  async createEmbeddings(params) {
    return openAICompatibleAdapter.createEmbeddings!(params)
  },

  async createResponses({
    target,
    connection,
    credential,
    payload,
    signal,
    ctx,
  }) {
    const readableReasoning = replaysReasoningText(
      connection,
      target.upstreamModelId,
    )
    if (ctx?.compact) {
      const response = await createOpenAICompactResponse({
        connection,
        credential,
        model: target.upstreamModelId,
        payload,
        signal,
        readableReasoning,
      })
      return {
        credentialId: credential.id,
        response,
      } satisfies AdapterResponsesResult
    }
    // 续接按 Magpie 处理(见 openai-responses-continuation.ts):同账号且上游
    // 自己保存 response 时只发增量,否则补全历史再发;增量被拒或中转站没有
    // 回显 previous_response_id 时整段重发一次。翻译链路(chat 客户端经
    // createChatViaResponses 进来)不会链式引用,只在开关开启时 strip 防 400。
    const plan =
      target.isTranslated === true ?
        {
          payload:
            connection.stripPreviousResponseId ?
              {
                ...payload,
                previous_response_id: undefined,
                input: sanitizeStatelessInputItems(payload.input),
              }
            : payload,
          delta: false,
          relay: false,
          route: "",
          mode:
            connection.stripPreviousResponseId ? "translated-strip" : (
              "passthrough"
            ),
        }
      : planResponsesContinuation({ connection, credential, payload, ctx })
    let stripMode = plan.mode
    let upstreamPayload: ResponsesPayload = plan.payload
    const send = (body: ResponsesPayload) => {
      upstreamPayload = {
        ...body,
        model: target.upstreamModelId,
        // Transcript compaction preserves IDs; this wire-only normalization removes them.
        ...(readableReasoning && {
          input: replayResponsesReasoningText(body.input),
        }),
      }
      return fetch(
        joinUrl(connection.baseUrl, "/responses"),
        connectionFetchInit(connection, {
          method: "POST",
          headers: buildBaseHeaders(connection, credential),
          body: serializeUpstreamBody(upstreamPayload),
          signal,
        }),
      )
    }
    const resendWhole = (why?: string) => {
      if (why) noteDeltaIgnored(plan, why)
      stripMode = "delta-fallback"
      return send(plan.whole!)
    }

    // Once the whole payload is resent, the reply is no longer a delta and
    // will not echo the previous response id; checking it as one would pay
    // for the whole turn a second time.
    let deltaReply = plan.delta
    let response = await send(plan.payload)
    if (
      deltaReply
      && !response.ok
      && refusesPreviousResponse(
        response.status,
        await readUpstreamErrorBody(response),
      )
    ) {
      response = await resendWhole("turned away a turn")
      deltaReply = false
    }

    if (!response.ok) {
      // 上游 400 诊断:控制台只记形状统计(条数/类型/tools),不记正文;
      // 完整请求体在 DUMP_REQUESTS=1 时存独立文件(request-dumps-*.jsonl,
      // kind 为 upstream-responses),成功请求不落盘。
      const wire = summarizeResponsesWire(upstreamPayload)
      logger.warn(
        `[openai-responses-compatible] upstream ${response.status} for model "${target.upstreamModelId}" on connection "${connection.id}" (${stripMode}): ${wire}`,
      )
      // 完整请求体默认只留最近几十次失败(内存,按 requestId 取),开启
      // DUMP_REQUESTS=1 时另写 request-dumps-*.jsonl;成功请求两者都不产生。
      await dumpUpstreamResponsesWire({
        requestId: currentLogContext()?.req,
        connectionId: connection.id,
        model: target.upstreamModelId,
        stripMode,
        wire,
        upstreamBody: safeStringify(upstreamPayload),
        upstreamStatus: response.status,
        upstreamErrorBody: await readUpstreamErrorBody(response),
      })
      await handleUpstreamFailure(
        response,
        credential,
        "Failed to create responses",
        "openai-responses-compatible",
      )
    }
    const record =
      "record" in plan && plan.record ?
        { ...plan.record, readableReasoning }
      : undefined
    const echoChecked = deltaReply && plan.relay

    if (payload.stream) {
      let stream = (await safeSseStream(
        response,
        detectResponsesStreamError,
      )) as unknown as AsyncIterable<CopilotStreamEventLike>
      if (echoChecked) {
        const head = await peekCreated(stream)
        stream = head.stream
        if (head.previousId !== plan.previousId) {
          await head.cancel()
          const retried = await resendWhole(
            "answered a turn without naming the response it followed",
          )
          if (!retried.ok)
            await handleUpstreamFailure(
              retried,
              credential,
              "Failed to create responses",
              "openai-responses-compatible",
            )
          stream = (await safeSseStream(
            retried,
            detectResponsesStreamError,
          )) as unknown as AsyncIterable<CopilotStreamEventLike>
        }
      }
      return {
        credentialId: credential.id,
        response:
          record ? snoopResponsesStreamForTranscript(stream, record) : stream,
      } satisfies AdapterResponsesResult
    }

    let body = (await readUpstreamJson(response)) as ResponsesResponse
    if (echoChecked && body.previous_response_id !== plan.previousId) {
      const retried = await resendWhole(
        "answered a turn without naming the response it followed",
      )
      if (!retried.ok)
        await handleUpstreamFailure(
          retried,
          credential,
          "Failed to create responses",
          "openai-responses-compatible",
        )
      body = (await readUpstreamJson(retried)) as ResponsesResponse
    }
    const responseId = typeof body.id === "string" ? body.id.trim() : ""
    if (record && responseId && body.status !== "failed")
      recordStatelessTranscript({
        ...record,
        responseId,
        output: Array.isArray(body.output) ? body.output : [],
      })
    return {
      credentialId: credential.id,
      response: body,
    } satisfies AdapterResponsesResult
  },
}

/**
 * OpenAI `/responses/compact` 一元调用。标准 Responses API 支持
 * `POST /responses/compact` 与内联 `compaction_trigger`；兼容站点只实现内联
 * 或都不实现时，404/405 回退到 `/responses` + trigger。
 */
async function createOpenAICompactResponse(input: {
  connection: Parameters<typeof buildBaseHeaders>[0]
  credential: Parameters<typeof buildBaseHeaders>[1]
  model: string
  payload: ResponsesPayload
  signal?: AbortSignal
  readableReasoning: boolean
}): Promise<ResponsesResponse> {
  const { connection, credential, model, payload, signal } = input
  const raw = payload as unknown as Record<string, unknown>
  const strippedInput = stripCompactionTrigger(
    payload.input,
  ) as ResponsesPayload["input"]
  const compactInput =
    input.readableReasoning ?
      replayResponsesReasoningText(strippedInput)
    : strippedInput
  const compactBody: Record<string, unknown> = {
    model,
    input: compactInput,
    ...(raw.instructions !== undefined && { instructions: raw.instructions }),
    ...(raw.tools !== undefined && { tools: raw.tools }),
    ...(raw.parallel_tool_calls !== undefined && {
      parallel_tool_calls: raw.parallel_tool_calls,
    }),
    ...(raw.reasoning !== undefined && { reasoning: raw.reasoning }),
    ...(raw.service_tier !== undefined && { service_tier: raw.service_tier }),
    ...(typeof raw.prompt_cache_key === "string"
      && raw.prompt_cache_key && {
        prompt_cache_key: raw.prompt_cache_key,
      }),
    ...(raw.text !== undefined && { text: raw.text }),
    ...(raw.image !== undefined && { image: raw.image }),
  }
  const send = (path: string, body: Record<string, unknown>) =>
    fetch(
      joinUrl(connection.baseUrl, path),
      connectionFetchInit(connection, {
        method: "POST",
        headers: buildBaseHeaders(connection, credential),
        body: serializeUpstreamBody(body),
        signal,
      }),
    )
  let response = await send("/responses/compact", compactBody)
  if (response.status === 404 || response.status === 405) {
    const items = Array.isArray(compactBody.input) ? compactBody.input : []
    const inlineBody = {
      ...compactBody,
      input: [...items, { type: COMPACTION_TRIGGER_ITEM_TYPE }],
    }
    response = await send("/responses", inlineBody)
  }
  if (!response.ok) {
    await handleUpstreamFailure(
      response,
      credential,
      "Failed to compact the response",
      "openai-responses-compatible",
    )
  }
  return (await readUpstreamJson(response)) as ResponsesResponse
}

/**
 * Reads a stream up to its first typed event and reports the
 * previous_response_id its response.created names; the events read are
 * yielded again first.
 */
async function peekCreated(
  stream: AsyncIterable<CopilotStreamEventLike>,
): Promise<{
  previousId?: string
  stream: AsyncIterable<CopilotStreamEventLike>
  cancel: () => Promise<void>
}> {
  const iterator = stream[Symbol.asyncIterator]()
  const head: Array<CopilotStreamEventLike> = []
  let previousId: string | undefined
  let exhausted = false
  for (;;) {
    const next = await iterator.next()
    if (next.done) {
      exhausted = true
      break
    }
    head.push(next.value)
    let frame: Record<string, unknown> | undefined
    try {
      frame = asRecord(JSON.parse(String(next.value.data ?? "")))
    } catch {
      continue
    }
    const type = typeof frame?.type === "string" ? frame.type : ""
    if (!type || type.startsWith("codex.")) continue
    if (type === "response.created") {
      const id = asRecord(frame?.response)?.previous_response_id
      if (typeof id === "string") previousId = id
    }
    break
  }
  return {
    previousId,
    cancel: async () => {
      await iterator.return?.()
    },
    stream: (async function* () {
      try {
        yield* head
        while (!exhausted) {
          const next = await iterator.next()
          if (next.done) {
            exhausted = true
            return
          }
          yield next.value
        }
      } finally {
        if (!exhausted) {
          try {
            await iterator.return?.()
          } catch {
            // Teardown must not mask a read failure or client cancellation.
          }
        }
      }
    })(),
  }
}

/**
 * 上游失败时的 wire 摘要:条数/条目类型分布/tools 数/instructions 长度/
 * 线上是否还带 previous_response_id。不记录任何正文内容,避免用户代码
 * 落进 server.log。
 */
function summarizeResponsesWire(payload: {
  input?: unknown
  instructions?: unknown
  tools?: unknown
  stream?: unknown
  previous_response_id?: unknown
}): string {
  const input = payload.input
  let items: Array<unknown> = []
  if (typeof input === "string") {
    items = [input]
  } else if (Array.isArray(input)) {
    items = input
  }
  const typeCounts = new Map<string, number>()
  for (const item of items) {
    let key: string = typeof item
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>
      const type = typeof record.type === "string" ? record.type : ""
      const role = typeof record.role === "string" ? record.role : ""
      key = type || role || "object"
    }
    typeCounts.set(key, (typeCounts.get(key) ?? 0) + 1)
  }
  const types = [...typeCounts.entries()]
    .map(([key, count]) => `${key}x${count}`)
    .join(",")
  const tools = Array.isArray(payload.tools) ? payload.tools.length : 0
  let instructions = "none"
  if (typeof payload.instructions === "string") {
    instructions = `${payload.instructions.length}ch`
  }
  let prevId = "absent"
  if (
    typeof payload.previous_response_id === "string"
    && payload.previous_response_id.trim()
  ) {
    prevId = "present"
  }
  return `inputItems=${items.length}[${types}] tools=${tools} instructions=${instructions} stream=${payload.stream === true} previous_response_id=${prevId}`
}

/** JSON 序列化永不抛错:循环引用等极端情况降级为占位。 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return "[unserializable upstream payload]"
  }
}

/** 上游错误原文(上限 64KB),失败只返回空串,不影响错误本身的抛出。 */
async function readUpstreamErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.clone().text()
    return text.length > 64 * 1024 ? text.slice(0, 64 * 1024) : text
  } catch {
    return ""
  }
}
