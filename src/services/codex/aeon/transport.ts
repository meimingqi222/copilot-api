/**
 * Which Codex transport serves a request: `"responses"` (the stateless
 * `/responses` endpoint, default) or `"aeon"` (Codex Cloud threads, see
 * ./turn.ts). Aeon is opt-in per account (`metadata.codexTransport`) or
 * globally with `COPILOT_API_CODEX_TRANSPORT=aeon`; `=responses` turns it off
 * everywhere.
 */
import type { ProviderConnection } from "~/lib/provider-connections"
import type { ResponsesPayload } from "~/services/protocols/responses/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"

import {
  aeonThreadIdFromResponseId,
  findAeonThreadKeyByThreadId,
} from "./threads"

function codexTransport(connection: ProviderConnection): "aeon" | "responses" {
  const env = process.env.COPILOT_API_CODEX_TRANSPORT?.trim().toLowerCase()
  if (env === "aeon" || env === "responses") return env
  return connection.metadata?.codexTransport === "aeon" ? "aeon" : "responses"
}

/** Client tools only: function/custom, plus a namespace of nothing else. */
function offersOnlyClientTools(payload: ResponsesPayload): boolean {
  return (payload.tools ?? []).every((tool) => {
    const type = (tool as { type?: unknown }).type
    if (type === "function" || type === "custom") return true
    if (type === "namespace") {
      const children = (tool as { tools?: unknown }).tools
      return (
        Array.isArray(children)
        && children.every((child) => {
          const childType = (child as { type?: unknown } | null)?.type
          return childType === "function" || childType === "custom"
        })
      )
    }
    return false
  })
}

/**
 * Aeon threads only offer client function tools; hosted tools (web search,
 * image generation) and compaction stay on `/responses`. A chained request
 * (`previous_response_id` from an earlier Aeon turn on this connection) is
 * Aeon's home case — the cloud thread already holds the history — while a
 * foreign response id keeps the stateless path.
 */
export function shouldUseAeon(
  connection: ProviderConnection,
  payload: ResponsesPayload,
  ctx?: RequestExecutionContext,
): boolean {
  if (codexTransport(connection) !== "aeon" || ctx?.compact) return false
  if (!offersOnlyClientTools(payload)) return false
  if (payload.previous_response_id) {
    const threadId = aeonThreadIdFromResponseId(payload.previous_response_id)
    return findAeonThreadKeyByThreadId(connection.id, threadId) !== undefined
  }
  return true
}
