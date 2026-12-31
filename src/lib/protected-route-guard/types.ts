import type { Context } from "hono"

import type { ProtectedRouteKind } from "~/lib/protected-routes"

type BehaviorEventType = "request" | "upstream_429" | "error" | "success"

export interface BehaviorEvent {
  at: number
  type: BehaviorEventType
  path?: string
  model?: string
  contentHash?: string
  status?: number
}

export interface ScoreBreakdown {
  signal: string
  points: number
  detail: string
}

export interface PrincipalBehavior {
  upstream429TotalCount: number
  upstream429DenseCount: number
  burstScore: number
  failureRate: number
  automatedPattern: boolean
  repeatedContentCount: number
  modelEnumCount: number
  authProbeCount: number
  score: number
  breakdown: Array<ScoreBreakdown>
}

export interface PrincipalGuardState {
  events: Array<BehaviorEvent>
  recentRequests: Array<number>
  warned: boolean
  blockedUntil?: number
  lastSeen: number
  lastClientIp?: string
  lastUserAgent?: string
  lastPath?: string
  lastModel?: string
  lastRouteKind?: string
  blockReason?: string
  blockedAt?: number
  lastBehavior?: PrincipalBehavior
  repeatCount: number
  lastBlockAt?: number
  blockLevel?: string
  blockStatus?: 403 | 429
  suppressUntil?: number
  suppressKey?: string
}

export interface TempBlockInfo {
  principal: string
  kind: "user" | "key" | "ip"
  userId?: string
  clientIp?: string
  userAgent?: string
  path?: string
  model?: string
  routeKind?: string
  reason?: string
  behavior?: PrincipalBehavior
  blockedUntil: number
  blockedAt?: number
  retryAfterSeconds: number
  recentRequestCount: number
  lastSeen: number
  level?: string
  repeatCount?: number
  score?: number
  status?: 403 | 429
}

export interface GuardInput {
  routeKind?: ProtectedRouteKind
  model?: string
  maxTokens?: number
  stream?: boolean
  trustedClient?: boolean
  messageContent?: string
  /**
   * Raw protocol request payload (Chat / Anthropic / Responses / Gemini).
   * Used to fingerprint the full conversation (including assistant/tool turns)
   * for `repeated_content` and to scope probe detection to the latest user
   * text turn.
   */
  requestPayload?: unknown
  /** Selected provider kind — automation detection skips non-Copilot routes. */
  provider?: string
  /**
   * Skip the behavior score/block for now because the final provider is not
   * known yet (a routing-group classifier can change the leading member).
   * `checkDeferredProtectedRouteGuardBehavior` finishes that half afterwards;
   * the provider-independent gates still run here.
   */
  deferBehavior?: boolean
}

export interface EnforceInput {
  c: Context
  principal: string
  state: PrincipalGuardState
  routeKind: ProtectedRouteKind
  guardInput: GuardInput
  now: number
}

export interface BehaviorBlockInput extends EnforceInput {
  behavior: PrincipalBehavior
}
