import type { Context } from "hono"

import type {
  ProviderDescriptor,
  ProviderFeature,
  ProviderId,
} from "~/lib/provider-config"
import type {
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot } from "~/lib/quota/types"
import type { ProtocolAdapter } from "~/services/protocols/types"

export interface RequestExecutionContext {
  initiator?: "agent" | "user"
  enableVision?: boolean
  forwardedHeaders?: Record<string, string | undefined>
  c?: Context
  /**
   * True when the client connected via Responses WebSocket
   * (`GET /v1/responses` upgrade). Enables upstream WS for Codex/xAI
   * (CPA DownstreamWebsocket + websockets executor).
   */
  downstreamWebsocket?: boolean
  /**
   * Sticky id for reusing one upstream WS connection across multi-turn
   * `response.create` on the same client socket (CPA execution session).
   */
  executionSessionId?: string
  /** Isolation scope for reconnectable in-memory Responses transcripts. */
  transcriptScopeId?: string
  /** Stable source-wire conversation scope and storage opt-out across translation. */
  conversationScopeId?: string
  disableContinuation?: boolean
  /**
   * Cross-wire consumers can aggregate ordered events themselves. Stream-only
   * producers may skip their flat Chat aggregation even for non-streaming requests.
   */
  preferStreamingResponse?: boolean
  /** Check for an untried available route before holding an upstream queue. */
  hasFallback?: () => boolean
  /**
   * Ask a chat streaming producer to attach its structured delta twin (e.g.
   * Windsurf's `collected`) to each stream event. Cross-protocol consumers
   * (`messages-via-chat`) translate SSE JSON back into events; with the twin
   * they skip the per-token `JSON.parse` of a payload the producer just
   * serialized. Pure-chat streaming leaves this off to avoid the extra
   * allocation per token.
   */
  collectChatStreamTwin?: boolean
  /** Correlates low-overhead memory checkpoints for one Responses WS turn. */
  memoryTraceId?: string
  /**
   * Force the upstream to use HTTP POST, skipping the WS path even when the
   * client connected via WebSocket. Set by the WS handler's same-account
   * recovery after a lazy connection failure (socket dropped mid-iteration)
   * so `createResponses` does not re-enter the WS path on the retry.
   */
  forceUpstreamHttp?: boolean
  /**
   * The request is a Responses `/responses/compact` context-compaction call
   * (explicit path or `compaction_trigger` in the input). Compact-capable
   * adapters must POST to the upstream compact endpoint over plain HTTP
   * (never WebSocket), skip reasoning-replay injection (the input already is
   * the full history), and return the unary compaction result.
   */
  compact?: boolean
}

/** Numeric allowance observations exposed by a provider, not tier discovery. */
export interface ProviderQuota {
  source: "poll" | "response" | "poll-and-response" | "none"
  refreshIntervalMs?: number
}

export interface ProviderQuotaRefreshOptions {
  /** Compatibility callers may persist a batch themselves. */
  skipSave?: boolean
}

export interface ProviderRuntime {
  id: ProviderId
  descriptor: ProviderDescriptor
  quota?: ProviderQuota
  /** 对应的协议适配器。用于消除 provider↔protocol 手动映射表。 */
  adapter?: ProtocolAdapter
  supports(connection: ProviderConnection, feature: ProviderFeature): boolean
  refreshModels(connection: ProviderConnection): Promise<Array<ModelMapping>>
  refreshQuota?(
    connection: ProviderConnection,
    signal?: AbortSignal,
    options?: ProviderQuotaRefreshOptions,
  ): Promise<ProviderQuotaSnapshot | undefined>
  refreshAuth?(connection: ProviderConnection): Promise<void>
  /** See `ProviderModule.admit`. */
  admit?(connection: ProviderConnection, signal?: AbortSignal): Promise<void>
  getFallbackModels?(connection: ProviderConnection): Array<ModelMapping>
}
