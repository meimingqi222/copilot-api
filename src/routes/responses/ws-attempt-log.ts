import type { Context } from "hono"

import { HTTPError } from "~/lib/error"
import {
  connectionProvider,
  type RouteTarget,
} from "~/lib/provider-connections"
import { type RequestAdmission } from "~/lib/request-admission"
import { getRequestLogContext, recordUpstreamAttempt } from "~/lib/request-log"
import { safeOrigin } from "~/lib/utils"

export function recordResponsesWsAttemptIfMissing(
  c: Context,
  admission: RequestAdmission,
  options: {
    attemptsBefore: number
    startedAt: number
    result: {
      status?: number
      errorCode?: string
      errorSnippet?: string
      retryAfterMs?: number
    }
    /**
     * The target the attempt actually ran on. Wire translation inside
     * `executeRouteTargetCall` can move the call onto a fallback endpoint,
     * so this may differ from `admission.target` in
     * `endpoint`/`isTranslated`.
     */
    executedTarget?: RouteTarget
  },
): void {
  const attempts = getRequestLogContext(c)?.entry.attempts?.length ?? 0
  if (attempts > options.attemptsBefore) return
  const target = options.executedTarget ?? admission.target
  recordUpstreamAttempt(
    c,
    {
      connectionId: target.connectionId,
      connectionName: admission.connection.name,
      credentialId: target.credentialId,
      credentialLabel: admission.credential.label,
      endpoint: target.endpoint,
      protocol: target.protocol,
      provider: connectionProvider(admission.connection),
      upstreamBaseUrl: safeOrigin(admission.connection.baseUrl),
      upstreamModelId: target.upstreamModelId,
      isTranslated: target.isTranslated,
    },
    { ...options.result, latencyMs: Date.now() - options.startedAt },
    attempts + 1,
  )
}

export function getResponsesWsErrorSnippet(error: unknown): string {
  if (error instanceof HTTPError) return error.responseBody
  if (error instanceof Error) return error.message
  return String(error)
}

export function getResponsesTerminalOutcome(
  terminal: string,
): "success" | "incomplete" | "failed" {
  if (terminal === "response.completed") return "success"
  if (terminal === "response.incomplete") return "incomplete"
  return "failed"
}
