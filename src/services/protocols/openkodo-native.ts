/**
 * OpenKodo Native Protocol Adapter。
 *
 * OpenKodo 的 Chat、Responses 与 Anthropic Messages 共用 `{base}/v1`，
 * 鉴权 `Authorization: Bearer ok_live_…`。不重新实现 wire：改写 baseUrl
 * 与鉴权后委托给既有 compatible adapter。
 */

import {
  getConnectionProxyUrl,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { HTTPError, UpstreamModelUnavailableError } from "~/lib/error"
import { recordModelCooldown } from "~/lib/model-cooldown"
import { hasChatChunkOutput } from "~/services/protocols/chat/output"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import type { AdapterParams } from "~/services/protocols/types"
import { createOpenAICompatibleChatCompletion } from "~/services/protocols/openai-compatible-chat"
import {
  discoverOpenKodoModels,
  OPENKODO_BASE,
} from "~/services/openkodo/client"
import {
  isOpenKodoConcurrencyLimit,
  isOpenKodoModelUnavailable,
} from "~/services/openkodo/model-errors"

import { anthropicCompatibleAdapter } from "./anthropic-compatible"
import { openAICompatibleAdapter } from "./openai-compatible"
import { openAIResponsesCompatibleAdapter } from "./openai-responses"
import { createRewrittenAdapter } from "./rewritten-adapter"

/** A saved base (such as api.openkodo.ai) wins over the official default. */
function openKodoBaseUrl(connection: ProviderConnection): string {
  return connection.baseUrl.trim() || OPENKODO_BASE
}

function withOpenKodo(
  connection: ProviderConnection,
  credential: ApiCredential,
): { connection: ProviderConnection; credential: ApiCredential } {
  return {
    connection: { ...connection, baseUrl: openKodoBaseUrl(connection) },
    credential: { ...credential, authMode: "bearer" },
  }
}

/**
 * OpenKodo 回答「这个账号没有这个模型」时，把它变成一次可切换的失败。
 *
 * 它回 404 带 `model_not_found`：这不是请求写错了，是这个账号不提供该模型
 * （目录和账号清单不同步，或模型刚下线）。原样抛出去，客户端只会看到一个
 * 没法处理的 404，代理也不会换 provider 重试。
 *
 * 所以这里记一个**只针对这个模型**的冷却（账号本身健康），并抛出
 * `UpstreamModelUnavailableError` —— 它是调度层认得的「换个模型/账号」
 * 信号。
 */
function openKodoModelUnavailable(
  error: unknown,
  params: {
    model: string
    connectionId: string
    credentialId: string
  },
): unknown {
  if (
    !(error instanceof HTTPError)
    || !error.responseBody
    || !isOpenKodoModelUnavailable(error.responseBody)
  ) {
    return error
  }
  const body = error.responseBody
  // 只歇这个模型：账号本身健康，别的模型照常可用。
  recordModelCooldown({
    connectionId: params.connectionId,
    credentialId: params.credentialId,
    model: params.model,
    untilMs: Date.now() + 30 * 60_000,
    reason: "openkodo model_not_found",
  })
  return new UpstreamModelUnavailableError(
    `OpenKodo: the model ${params.model} is not available to this account (model_not_found)`,
    new Response(body, { status: 403 }),
    body,
  )
}

/**
 * OpenKodo 回答「这个账号的并发额度用尽」。
 *
 * 它回 429 带 `concurrency_limit`：账号还有额度，但同时能跑的请求数满了。
 * 这是典型的「换个 provider 重试」信号 —— 账号要短暂歇一下，别的账号不受
 * 影响。
 */
function openKodoConcurrencyLimit(error: unknown): unknown {
  if (
    !(error instanceof HTTPError)
    || !error.responseBody
    || !isOpenKodoConcurrencyLimit(error.responseBody)
  ) {
    return error
  }
  const body = error.responseBody
  return new HTTPError(
    "OpenKodo: this account's concurrent request limit is reached",
    new Response(body, { status: 429 }),
    body,
  )
}

async function* restAfterTruncatedChat(
  stream: AsyncIterable<CopilotStreamEvent>,
  {
    connection,
    credential,
    target,
    signal,
  }: AdapterParams<ChatCompletionsPayload>,
): AsyncGenerator<CopilotStreamEvent> {
  let terminal = false
  for await (const event of stream) {
    if (!terminal && event.data) {
      terminal =
        event.data === "[DONE]"
        || (JSON.parse(event.data) as ChatCompletionChunk).choices?.some(
          (choice) => Boolean(choice.finish_reason),
        ) === true
    }
    yield event
  }
  // The client may already have a partial answer. Move its next retry away
  // from this model instead of replaying the in-flight turn.
  if (!terminal && !signal?.aborted) {
    recordModelCooldown({
      connectionId: connection.id,
      credentialId: credential.id,
      model: target.upstreamModelId,
      untilMs: Date.now() + 60_000,
      reason: "openkodo stream ended without a terminal frame",
    })
  }
}

export const openkodoNativeAdapter = createRewrittenAdapter({
  protocol: "openkodo-native",

  rewrite: (_wire, { connection, credential }) =>
    withOpenKodo(connection, credential),

  wires: ["chat", "responses", "messages"],
  adapters: () => ({
    chat: {
      protocol: "openai-compatible",
      async createChatCompletions(params) {
        if (!params.payload.stream)
          return openAICompatibleAdapter.createChatCompletions!(params)
        const result = await createOpenAICompatibleChatCompletion(params, {
          providerLabel: "openkodo-native",
          parseNonStream: (raw) => raw as unknown as ChatCompletionResponse,
          streamReady({ data }) {
            if (data === "[DONE]")
              throw new HTTPError(
                "OpenKodo stream returned no usable output",
                new Response(null, { status: 502 }),
              )
            if (!data) return false
            const chunk = JSON.parse(data) as ChatCompletionChunk
            // Do not route around an explicit safety termination.
            return (
              chunk.choices?.some(
                (choice) => choice.finish_reason === "content_filter",
              ) || hasChatChunkOutput(chunk)
            )
          },
        })
        return Symbol.asyncIterator in result.response ?
            {
              ...result,
              response: restAfterTruncatedChat(result.response, params),
            }
          : result
      },
    },
    responses: openAIResponsesCompatibleAdapter,
    messages: anthropicCompatibleAdapter,
  }),

  discoverModels: ({ connection, credential, signal }) =>
    discoverOpenKodoModels(credential.value, openKodoBaseUrl(connection), {
      proxyUrl: getConnectionProxyUrl(connection),
      signal,
    }),

  translateError: (error, { target, connection, credential }) => {
    const concurrency = openKodoConcurrencyLimit(error)
    if (concurrency !== error) return concurrency
    const unavailable = openKodoModelUnavailable(error, {
      model: target.upstreamModelId,
      connectionId: connection.id,
      credentialId: credential.id,
    })
    if (unavailable !== error) return unavailable
    return error
  },
})
