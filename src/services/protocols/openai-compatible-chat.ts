/**
 * Shared OpenAI-compatible chat forwarding.
 *
 * The `openai-compatible` and `openai-responses-compatible` adapters forward
 * chat completions identically (same URL, headers, failure handling and SSE
 * branch); only the provider label and the non-stream body parsing differ
 * (e.g. the Cline Pass `data` envelope). Those two hooks are supplied by the
 * caller so the forwarding rule lives in one place.
 */

import {
  performanceFetch as fetch,
  readUpstreamJson,
  serializeUpstreamBody,
} from "~/lib/upstream-performance"

import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"

import {
  buildBaseHeaders,
  connectionFetchInit,
  detectOpenAIStreamError,
  handleUpstreamFailure,
  joinUrl,
  safeSseStream,
} from "~/services/protocols/shared"

import type { AdapterChatResult, AdapterParams } from "./types"

export async function createOpenAICompatibleChatCompletion(
  params: AdapterParams<ChatCompletionsPayload>,
  options: {
    providerLabel: string
    parseNonStream: (raw: Record<string, unknown>) => ChatCompletionResponse
    streamReady?: (event: { data?: string }) => boolean
    /**
     * 替换默认的「POST /chat/completions」出站实现（代理、重发与排队由
     * 调用方的 send 自己负责，如 StepCode 的 /stepcode/v1/queue 准入）。
     */
    send?: (url: string, init: RequestInit) => Promise<Response>
  },
): Promise<AdapterChatResult> {
  const { target, connection, credential, payload, signal } = params
  const upstreamPayload = {
    ...payload,
    model: target.upstreamModelId,
  }

  const url = joinUrl(connection.baseUrl, "/chat/completions")
  const init: RequestInit = {
    method: "POST",
    headers: buildBaseHeaders(connection, credential),
    body: serializeUpstreamBody(upstreamPayload),
    signal,
  }
  const response =
    options.send !== undefined ?
      await options.send(url, init)
    : await fetch(url, connectionFetchInit(connection, init))

  if (!response.ok) {
    await handleUpstreamFailure(
      response,
      credential,
      "Failed to create chat completions",
      options.providerLabel,
    )
  }

  if (payload.stream) {
    const stream = await safeSseStream(response, detectOpenAIStreamError, {
      ready: options.streamReady,
    })
    return {
      credentialId: credential.id,
      response: stream as unknown as AsyncIterable<CopilotStreamEvent>,
    }
  }

  const raw = (await readUpstreamJson(response)) as Record<string, unknown>
  return {
    credentialId: credential.id,
    response: options.parseNonStream(raw),
  }
}
