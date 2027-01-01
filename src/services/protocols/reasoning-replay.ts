import type { ProviderConnection } from "~/lib/provider-connections"
import type {
  ResponsesInputItem,
  ResponsesPayload,
} from "~/services/protocols/responses/types"
import { getResponsesReasoningText } from "~/services/protocols/responses/types"
import { riverOwnerOf } from "~/services/river/constants"
import { asRecord } from "~/lib/json-shape"

/** Select the upstream dialect that can replay readable thinking. */
export function replaysReasoningText(
  connection: ProviderConnection,
  upstreamModelId: string,
): boolean {
  if (connection.protocol === "river-native")
    return riverOwnerOf(connection, upstreamModelId) === "river"
  // Devin/Windsurf stores historical reasoning in ChatMessagePrompt.thinking
  // (field 11) without requiring a vendor signature. Replaying the readable
  // text keeps reasoning models' tool loops coherent; dropping unsigned
  // history is what leaves them reasoning from a truncated transcript.
  if (connection.protocol === "windsurf-native") return true
  if (
    connection.protocol !== "openai-responses-compatible"
    && connection.protocol !== "anthropic-compatible"
    && connection.protocol !== "openkodo-native"
  )
    return false
  const url = URL.parse(connection.baseUrl)
  if (!url) return false
  const host = url.hostname
  if (
    [
      "chatgpt.com",
      "api.openai.com",
      "api.x.ai",
      "api.githubcopilot.com",
      "api.anthropic.com",
    ].includes(host)
    || host.endsWith(".openai.azure.com")
  )
    return false
  return (
    host === "api.deepseek.com"
    || upstreamModelId.toLowerCase().includes("deepseek")
  )
}

/** Same-wire replay can contain summaries produced by a previous Chat target. */
export function replayResponsesReasoningText(
  input: ResponsesPayload["input"],
  preserveIds = false,
): ResponsesPayload["input"] {
  if (!Array.isArray(input)) return input
  const replay: Array<ResponsesInputItem> = []
  let stepStart = 0
  let hasReasoning = false
  for (const item of input) {
    const raw = asRecord(item)
    const isAssistantStep =
      raw?.type === "reasoning"
      || (raw?.role === "assistant"
        && (raw.type === undefined || raw.type === "message"))
      || (typeof raw?.type === "string" && raw.type.endsWith("_call"))
    if (raw?.type !== "reasoning") {
      replay.push(item)
      if (!isAssistantStep) {
        stepStart = replay.length
        hasReasoning = false
      }
      continue
    }
    const text = getResponsesReasoningText(raw)
    // An opaque-only history has no recoverable thought; never invent one.
    if (!text) continue
    const reasoning: ResponsesInputItem = {
      type: "reasoning",
      // Internal transcripts need identity for overlap dedupe; the wire does not.
      ...(preserveIds && typeof raw.id === "string" ? { id: raw.id } : {}),
      summary: [],
      content: [{ type: "reasoning_text", text }],
    }
    // DeepSeek reads the step's leading item as its thinking. Move only the
    // first readable block; later blocks and every other item keep their order.
    if (!hasReasoning) replay.splice(stepStart, 0, reasoning)
    else replay.push(reasoning)
    hasReasoning = true
  }
  return replay
}
