/**
 * Protocol Adapter 接口。
 *
 * 把"调用协议"从"上游服务实例"中抽离。所有 OpenAI-compatible 的上游
 * (DeepSeek、OpenRouter、自建 vLLM、SiliconFlow 等)共享同一 adapter,
 * 仅通过 ProviderConnection 配置区分。
 */

import type {
  ApiCredential,
  ModelMapping,
  ProviderConnection,
  ProviderProtocol,
  RouteTarget,
} from "~/lib/provider-connections"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
  EmbeddingRequest,
  EmbeddingResponse,
} from "~/services/protocols/chat/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"

export type AdapterChatResult =
  | { credentialId: string; response: AsyncIterable<CopilotStreamEvent> }
  | { credentialId: string; response: ChatCompletionResponse }

export type AdapterEmbeddingsResult = {
  credentialId: string
  response: EmbeddingResponse
}

import type { AnthropicMessagesPayload } from "./anthropic/types"
import type {
  GeminiGenerateContentRequest,
  GeminiGenerateContentResponse,
  GeminiStreamEvent,
} from "./gemini/types"

export type AdapterMessagesResult =
  | { credentialId: string; response: AsyncIterable<unknown> }
  | { credentialId: string; response: Record<string, unknown> }

export type AdapterResponsesResult =
  | { credentialId: string; response: AsyncIterable<CopilotStreamEventLike> }
  | { credentialId: string; response: ResponsesResponse }

export type AdapterGeminiResult =
  | { credentialId: string; response: AsyncIterable<GeminiStreamEvent> }
  | { credentialId: string; response: GeminiGenerateContentResponse }

/** Shared parameters for all adapter create* methods. */
export interface AdapterParams<TPayload> {
  target: RouteTarget
  connection: ProviderConnection
  credential: ApiCredential
  payload: TPayload
  signal?: AbortSignal
  ctx?: RequestExecutionContext
}

/** Parameters for discoverModels (no target/payload). */
interface DiscoverModelsParams {
  connection: ProviderConnection
  credential: ApiCredential
  signal?: AbortSignal
}

/**
 * How cross-wire translation (`wire-pairs.ts`) must treat an upstream. The
 * translation pipeline reads these instead of naming protocols; all are off
 * by default.
 */
export interface TranslationTraits {
  /**
   * `createMessages` places its own prompt-cache breakpoints (Claude Code's
   * exact layout), so Chat → Messages must not pre-seed them.
   */
  ownsPromptCache?: boolean
  /** Rejects reasoning replayed in the transcript. */
  rejectsHistoricalReasoning?: boolean
  /** Needs reasoning blocks replayed in their original order. */
  preservesReasoningOrder?: boolean
  /** Selects its own model tier from the Messages effort, so do not narrow it. */
  preservesReasoningEffort?: boolean
  /**
   * The Messages wire has no JSON mode: Chat `json_object` requests are
   * prompted for the shape, sent unstreamed and validated before replying.
   */
  promptsForJsonObject?: boolean
  /** Takes base64 files as Chat `file` parts, which the Chat wire cannot carry by default. */
  acceptsFiles?: boolean
}

export interface ProtocolAdapter {
  protocol: ProviderProtocol

  translation?: TranslationTraits

  /**
   * Override the model id sent to the adapter when a protocol needs the
   * public head id rather than the pre-resolved `upstreamModelId` (e.g.
   * Windsurf selects its SKU from `reasoning_effort` inside the adapter).
   */
  resolveDispatchModel?(target: RouteTarget): string

  /** Read-only hint among equivalent Chat routes. Never reserve or consume state here. */
  preferredChatTarget?(
    candidates: readonly RouteTarget[],
    payload: ChatCompletionsPayload,
    ctx: RequestExecutionContext,
  ): RouteTarget | undefined

  /**
   * Handle a model-scoped rate limit (e.g. CodeBuddy 6004) without penalizing
   * the whole credential/connection. Returns `true` when handled.
   */
  recordModelRateLimit?(params: {
    connection: ProviderConnection
    credential: ApiCredential
    model: string
    status: number
    body?: string
  }): boolean

  /**
   * True when `model` on `connection` is an explicit zero-credit model whose
   * credit refusal should be scoped to that model rather than exhausting the
   * entire account.
   */
  isModelCreditExempt?(connection: ProviderConnection, model: string): boolean

  /** 自动发现模型(可选)。返回上游模型映射,调用方按 mode 合并到 connection.models。 */
  discoverModels?(params: DiscoverModelsParams): Promise<Array<ModelMapping>>

  createChatCompletions?(
    params: AdapterParams<ChatCompletionsPayload>,
  ): Promise<AdapterChatResult>

  createMessages?(
    params: AdapterParams<AnthropicMessagesPayload>,
  ): Promise<AdapterMessagesResult>

  /**
   * Return native JSON or the raw Responses SSE iterable, including for a
   * unary request. Registration owns stream normalization and aggregation.
   *
   * Contract for providers (see the registry's `responsesBoundary`):
   * - Registration normalizes raw streams. Only normalize inside an adapter
   *   to attach observers or collect an upstream stream into a JSON result.
   * - When an internal pass runs (observers or unary collection), return its
   *   iterable as-is when no post-normalization transform is required: the
   *   registry recognizes it and skips a second parse. Wrapping it afterwards
   *   (even a passthrough wrapper) costs one extra parse per event.
   * - Stream observers (transcript recording, reasoning replay cache)
   *   attach through `normalizeResponsesStreamIds`' observer parameter and
   *   see every event AFTER full normalization (identity anchored, terminal
   *   reconciled, response id pinned). They must not keep their own partial
   *   reconciliation state — that is how the caches once diverged from what
   *   the client received — and must not mutate the events they observe.
   *   Attaching an observer to an already-normalized iterable appends it to
   *   the same pass; it simply does not see events yielded before then.
   * - Transform ordering: transforms that change identity (`id`, `call_id`,
   *   `output_index`) must keep the whole event sequence consistent, before
   *   or inside normalization; semantic rewrites (tool names, content
   *   filtering, reasoning shape) may run after it.
   * - Preserve item IDs and original output_index values through vendor
   *   fixups. Registration pins live identities before merging snapshots.
   */
  createResponses?(
    params: AdapterParams<ResponsesPayload>,
  ): Promise<AdapterResponsesResult>

  createGeminiGenerateContent?(
    params: AdapterParams<GeminiGenerateContentRequest>,
  ): Promise<AdapterGeminiResult>

  createEmbeddings?(
    params: Omit<AdapterParams<EmbeddingRequest>, "ctx">,
  ): Promise<AdapterEmbeddingsResult>
}

export { type AnthropicMessagesPayload } from "./anthropic/types"
