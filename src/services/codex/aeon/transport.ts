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

function codexTransport(connection: ProviderConnection): "aeon" | "responses" {
  const env = process.env.COPILOT_API_CODEX_TRANSPORT?.trim().toLowerCase()
  if (env === "aeon" || env === "responses") return env
  return connection.metadata?.codexTransport === "aeon" ? "aeon" : "responses"
}

/**
 * Aeon threads only offer client function tools; hosted tools (web search,
 * image generation), compaction and response chaining stay on `/responses`.
 */
export function shouldUseAeon(
  connection: ProviderConnection,
  payload: ResponsesPayload,
  ctx?: RequestExecutionContext,
): boolean {
  if (codexTransport(connection) !== "aeon" || ctx?.compact) return false
  if (payload.previous_response_id) return false
  return (payload.tools ?? []).every(
    (tool) => tool.type === "function" || tool.type === "custom",
  )
}
