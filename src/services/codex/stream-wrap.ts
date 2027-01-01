import {
  restoreIdentityConfuseResponse,
  type IdentityConfuseState,
} from "~/lib/cache/identity-confuse"
import { cacheReasoningReplayItems } from "~/lib/cache/reasoning-replay-cache"
import { logger } from "~/lib/logger"
import type { CopilotStreamEventLike } from "~/services/protocols/responses/types"

export function logCodexReasoningSummary(
  label: string,
  output: Array<Record<string, unknown>> | undefined,
): void {
  const reasoningItems = output?.filter((item) => item.type === "reasoning")
  logger.debug(label, {
    outputTypes: output?.map((item) => item.type),
    reasoningItemCount: reasoningItems?.length ?? 0,
    reasoningHasSummary: reasoningItems?.some(
      (item) => Array.isArray(item.summary) && item.summary.length > 0,
    ),
  })
}

/**
 * Terminal-snapshot observer for the reasoning replay cache. Callers feed it
 * events from `normalizeResponsesStreamIds`, so the snapshot is already
 * reconciled — this cache must not keep its own partial state.
 */
export function handleCodexStreamCompletion(
  parsed: Record<string, unknown>,
  model: string,
  replaySessionKey: string | undefined,
): void {
  if (
    parsed.type !== "response.completed"
    && parsed.type !== "response.incomplete"
  ) {
    return
  }
  if (replaySessionKey) {
    void cacheReasoningReplayItems(model, replaySessionKey, parsed)
  }
  const output = (
    parsed.response as { output?: Array<Record<string, unknown>> }
  ).output
  logCodexReasoningSummary(`[codex] ${parsed.type} reasoning summary`, output)
}

/**
 * Identity-confuse restoration only. Terminal observation (replay cache,
 * transcript) happens on the normalization pass upstream; this wrapper stays
 * parse-free so a Codex stream is parsed exactly once end to end.
 */
export async function* wrapCodexStream(
  stream: AsyncIterable<CopilotStreamEventLike>,
  identityState: IdentityConfuseState,
): AsyncIterable<CopilotStreamEventLike> {
  if (!identityState.enabled) {
    yield* stream
    return
  }
  for await (const event of stream) {
    const data = event.data
    if (!data || data === "[DONE]") {
      yield event
      continue
    }
    yield {
      ...event,
      data: restoreIdentityConfuseResponse(data, identityState),
    }
  }
}
