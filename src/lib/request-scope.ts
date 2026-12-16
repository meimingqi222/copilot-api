/**
 * Shared per-request tenant scoping helpers.
 *
 * Anything that caches request-derived content across requests (in-memory
 * caches, replay/transcript stores, etc.) must key by a scope derived here so
 * two different authenticated principals never share a cache entry just
 * because they happened to send the same client-supplied identifier (e.g. the
 * same `prompt_cache_key`). Without this, a multi-tenant deployment could leak
 * one user's conversation content into another user's upstream request.
 */

import type { Context } from "hono"

import { createHash } from "node:crypto"

/**
 * Resolves an isolation scope for the current request's principal: the
 * authenticated user id when available, otherwise a hash of the credential
 * used to authenticate (so distinct unauthenticated/API-key callers still get
 * distinct scopes instead of colliding on a shared "anonymous" bucket).
 *
 * Used by both the Responses WebSocket handler and the plain HTTP Responses
 * handler so every transcript/replay cache key — regardless of transport —
 * carries the same tenant prefix.
 */
export function resolveTranscriptScopeId(c: Context): string {
  const userId = c.get("userId" as never) as string | undefined
  if (userId?.trim()) return `user:${userId.trim()}`
  const credential =
    c.req.header("authorization") ?? c.req.header("x-api-key") ?? "anonymous"
  return createHash("sha256").update(credential).digest("hex").slice(0, 24)
}

/** Fields continuation caches read to isolate one caller's (or socket's) history. */
interface ContinuationScopeContext {
  c?: Context
  transcriptScopeId?: string
  downstreamWebsocket?: boolean
  executionSessionId?: string
}

export function transcriptScopeOwner(
  ctx?: Pick<ContinuationScopeContext, "c" | "transcriptScopeId">,
): string {
  if (ctx?.c) return resolveTranscriptScopeId(ctx.c)
  return ctx?.transcriptScopeId ?? "anonymous"
}

/**
 * A Responses WebSocket owns its continuation history, so two sockets of one
 * caller never resolve each other's turns. A socket without its session id
 * would share an empty `:ws:` bucket; fail loudly instead of silently mixing.
 */
function socketContinuationSuffix(
  ctx?: Pick<
    ContinuationScopeContext,
    "downstreamWebsocket" | "executionSessionId"
  >,
): string {
  if (!ctx?.downstreamWebsocket) return ""
  const session = ctx.executionSessionId?.trim()
  if (!session)
    throw new Error(
      "Responses WebSocket continuation requires ctx.executionSessionId",
    )
  return `:ws:${session}`
}

/**
 * Scope key for the Responses continuation cache. Native and translated turns
 * share it: a conversation that moves between a Responses upstream and a
 * Chat/Messages one must still resolve the previous turn's id.
 */
export function continuationScope(ctx?: ContinuationScopeContext): string {
  return `responses:${transcriptScopeOwner(ctx)}${socketContinuationSuffix(ctx)}`
}

/** A WebSocket turn is kept whatever its `store` flag says (Magpie's responses_ws.go). */
export function socketKeepsContinuation(
  ctx?: Pick<ContinuationScopeContext, "downstreamWebsocket">,
): boolean {
  return ctx?.downstreamWebsocket === true
}

/** Socket session id to attach to a recorded transcript for close-time cleanup. */
export function continuationSocketSessionId(
  ctx?: Pick<
    ContinuationScopeContext,
    "downstreamWebsocket" | "executionSessionId"
  >,
): string | undefined {
  if (!ctx?.downstreamWebsocket) return undefined
  return ctx.executionSessionId?.trim() || undefined
}
