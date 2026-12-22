import type { ChatCompletionReasoningDetail } from "~/services/protocols/chat/types"
import type { IRSealedReasoning } from "~/services/ir/types"

import { extractReasoningBlockText } from "~/lib/thinking"
import {
  rememberSealedOrigin,
  rememberSignatureOrigin,
  withSealedIssuer,
} from "~/services/ir/opaque-provenance"

/** One reasoning block in stream/page order: readable text, a seal, or both. */
interface ChatReasoningBlock {
  text?: string
  signature?: string
  sealed?: IRSealedReasoning
}

/** OpenRouter's encrypted reasoning detail: opaque data with no readable text. */
function isChatSealedDetail(detail: ChatCompletionReasoningDetail): boolean {
  if (detail.type === "reasoning.encrypted") return true
  return (
    typeof detail.data === "string"
    && detail.data.length > 0
    && !extractReasoningBlockText(detail)
    && !detail.signature
  )
}

function chatSealedDetail(
  detail: ChatCompletionReasoningDetail,
  issuer?: string,
): IRSealedReasoning {
  const sealed = withSealedIssuer({
    by: "chat",
    ...(issuer && { issuer }),
    payload: { ...detail } as Record<string, unknown>,
  })
  rememberSealedOrigin(sealed)
  return sealed
}

/**
 * Convert a Chat delta/message's top-level reasoning aliases and
 * `reasoning_details` into ordered blocks. An alias that echoes the readable
 * detail text is not emitted twice; sealed details are never collapsed.
 */
export function chatReasoningBlocksFromDetails(
  details: Array<ChatCompletionReasoningDetail> | null | undefined,
  alias: string | undefined,
  aliasSignature: string | undefined,
  options: { issuer?: string; signatureOnly?: boolean } = {},
): Array<ChatReasoningBlock> {
  const detailBlocks: Array<ChatReasoningBlock> = []
  const textDetails: Array<string> = []
  for (const detail of details ?? []) {
    if (isChatSealedDetail(detail)) {
      detailBlocks.push({ sealed: chatSealedDetail(detail, options.issuer) })
      continue
    }
    const text = extractReasoningBlockText(detail)
    if (text) textDetails.push(text)
    if (!text && !detail.signature) continue
    if (detail.signature && options.issuer)
      rememberSignatureOrigin(detail.signature, "chat", options.issuer)
    detailBlocks.push({
      ...(text && { text }),
      ...(detail.signature && { signature: detail.signature }),
    })
  }
  const echo =
    alias !== undefined
    && textDetails.length > 0
    && (textDetails.join("") === alias || textDetails.join("\n\n") === alias)
  if (echo) {
    const blocks = detailBlocks
    if (blocks.length === 1 && !blocks[0]!.signature && aliasSignature)
      blocks[0] = { ...blocks[0]!, signature: aliasSignature }
    if (aliasSignature && options.issuer)
      rememberSignatureOrigin(aliasSignature, "chat", options.issuer)
    return blocks
  }
  if (alias !== undefined) {
    if (aliasSignature && options.issuer)
      rememberSignatureOrigin(aliasSignature, "chat", options.issuer)
    return [
      { text: alias, ...(aliasSignature && { signature: aliasSignature }) },
      ...detailBlocks,
    ]
  }
  if (detailBlocks.length === 0 && aliasSignature && options.signatureOnly) {
    if (options.issuer)
      rememberSignatureOrigin(aliasSignature, "chat", options.issuer)
    return [{ signature: aliasSignature }]
  }
  return detailBlocks
}
