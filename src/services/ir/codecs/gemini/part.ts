import type { GeminiPart } from "~/services/protocols/gemini"
import type {
  IRPart,
  IRPartSignature,
  IRThinkingPart,
} from "~/services/ir/types"

import { sanitizeId } from "~/lib/id-sanitizer"
import {
  lookupSignatureOrigin,
  rememberSignatureOrigin,
  signatureReplayable,
} from "~/services/ir/opaque-provenance"

interface GeminiDecodeOptions {
  issuer?: string
  /** True when decoding an upstream response rather than a client request. */
  remember?: boolean
}

function partSignature(
  value: string | undefined,
  options: GeminiDecodeOptions,
): IRPartSignature | undefined {
  if (!value) return undefined
  if (options.remember) rememberSignatureOrigin(value, "gemini", options.issuer)
  const origin = options.remember ? undefined : lookupSignatureOrigin(value)
  const by = origin?.wire ?? "gemini"
  const issuer = options.issuer ?? origin?.issuer
  return { value, by, ...(issuer && { issuer }) }
}

/** Signature value only when the part signature belongs to this Gemini wire. */
export function replayableGeminiPartSignature(
  signature: IRPartSignature | undefined,
  issuer?: string,
): string | undefined {
  return signatureReplayable(signature, "gemini", issuer) ?
      signature?.value
    : undefined
}

/** Whether a thinking part originates on this Gemini connection. */
export function geminiThoughtIssuerMatches(
  part: IRThinkingPart,
  issuer?: string,
): boolean {
  return (
    part.source.wire === "gemini"
    && (!part.source.issuer || !issuer || part.source.issuer === issuer)
  )
}

function isImageMimeType(mimeType: string | undefined): boolean {
  return (
    typeof mimeType === "string" && mimeType.toLowerCase().startsWith("image/")
  )
}

/**
 * Media parts keep their kind: Gemini carries images, PDFs and audio through
 * the same `inlineData`/`fileData`, and only the MIME type tells them apart.
 */
function mediaPart(
  part: GeminiPart,
  signature: IRPartSignature | undefined,
): IRPart | undefined {
  if (part.inlineData && part.inlineData.data) {
    const source = {
      type: "base64" as const,
      mediaType: part.inlineData.mimeType,
      data: part.inlineData.data,
    }
    return isImageMimeType(part.inlineData.mimeType) ?
        { type: "image", source, ...(signature && { signature }) }
      : { type: "file", source, ...(signature && { signature }) }
  }
  if (part.fileData?.fileUri) {
    const source = { type: "url" as const, url: part.fileData.fileUri }
    return isImageMimeType(part.fileData.mimeType) ?
        { type: "image", source, ...(signature && { signature }) }
      : { type: "file", source, ...(signature && { signature }) }
  }
  return undefined
}

/**
 * Decodes one Gemini wire part into IR.
 *
 * Request and result directions share this: a thought part is a thinking part
 * whose `thoughtSignature` is a Gemini-issued signature, valid only for the
 * unchanged text and only on the Gemini wire (enforced during preflight).
 * Tool-call and text parts carry their own `thoughtSignature` as well.
 */
export function decodeGeminiPart(
  part: GeminiPart,
  options: GeminiDecodeOptions = {},
): IRPart | undefined {
  if (part.functionCall) {
    const signature = partSignature(part.thoughtSignature, options)
    return {
      type: "tool_call",
      id: sanitizeId(part.functionCall.id ?? part.functionCall.name),
      name: part.functionCall.name,
      arguments: JSON.stringify(part.functionCall.args ?? {}),
      ...(signature && { signature }),
    }
  }
  if (part.functionResponse)
    return {
      type: "tool_result",
      callId: part.functionResponse.id ?? part.functionResponse.name,
      content: [
        {
          type: "text",
          text: JSON.stringify(part.functionResponse.response ?? {}),
        },
      ],
    }
  const media = mediaPart(part, partSignature(part.thoughtSignature, options))
  if (media) return media
  if (typeof part.text !== "string") return undefined
  if (part.thought) {
    const signature = partSignature(part.thoughtSignature, options)
    const source = {
      wire: signature?.by ?? ("gemini" as const),
      ...(signature?.issuer && { issuer: signature.issuer }),
    }
    const thinking: IRThinkingPart = {
      type: "thinking",
      text: part.text,
      ...(signature && {
        signature: signature.value,
        signedText: part.text,
      }),
      source,
    }
    return thinking
  }
  const signature = partSignature(part.thoughtSignature, options)
  return {
    type: "text",
    text: part.text,
    ...(signature && { signature }),
  }
}
