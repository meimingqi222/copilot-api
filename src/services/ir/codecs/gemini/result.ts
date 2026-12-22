import type {
  GeminiCandidate,
  GeminiGenerateContentResponse,
  GeminiPart,
  GeminiUsageMetadata,
} from "~/services/protocols/gemini"
import type { IRPart, IRStop, IRUsage, ResultIR } from "~/services/ir/types"

import { sanitizeId } from "~/lib/id-sanitizer"
import { decodeUsageMetadata, encodeUsageMetadata } from "~/services/ir/usage"

import {
  decodeGeminiPart,
  geminiThoughtIssuerMatches,
  replayableGeminiPartSignature,
} from "./part"
import { toBase64Image } from "~/services/ir/codecs/gemini/request"

export function stopFromGemini(
  finishReason: string | undefined,
  hasToolCalls = false,
): IRStop {
  switch (finishReason) {
    case undefined:
      return { reason: "unknown" }
    case "STOP":
      return {
        reason: hasToolCalls ? "tool_calls" : "complete",
        raw: finishReason,
      }
    case "MAX_TOKENS":
      return { reason: "max_tokens", raw: finishReason }
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
    case "BLOCKLIST":
      return { reason: "refusal", raw: finishReason }
    case "MALFORMED_FUNCTION_CALL":
      return { reason: "error", raw: finishReason }
    default:
      return { reason: "complete", raw: finishReason }
  }
}

export function geminiFinishReason(
  stop: IRStop | undefined,
): GeminiCandidate["finishReason"] {
  if (stop?.reason === "max_tokens") return "MAX_TOKENS"
  if (stop?.reason === "refusal") return "SAFETY"
  return "STOP"
}

export function geminiUsage(usage: GeminiUsageMetadata): IRUsage {
  return {
    source: "reported",
    ...decodeUsageMetadata(usage),
    ...(usage.promptTokenCount !== undefined && {
      inputTokens: usage.promptTokenCount,
    }),
    ...(usage.candidatesTokenCount !== undefined && {
      outputTokens: usage.candidatesTokenCount,
    }),
    ...(usage.totalTokenCount !== undefined && {
      totalTokens: usage.totalTokenCount,
    }),
    ...(usage.cachedContentTokenCount !== undefined && {
      cacheReadTokens: usage.cachedContentTokenCount,
    }),
    ...(usage.thoughtsTokenCount !== undefined && {
      reasoningTokens: usage.thoughtsTokenCount,
    }),
  }
}

export function geminiUsageMetadata(
  usage: IRUsage | undefined,
): GeminiUsageMetadata {
  return {
    ...encodeUsageMetadata(usage),
    ...(usage?.inputTokens !== undefined && {
      promptTokenCount: usage.inputTokens,
    }),
    ...(usage?.outputTokens !== undefined && {
      candidatesTokenCount: usage.outputTokens,
    }),
    ...(usage?.totalTokens !== undefined && {
      totalTokenCount: usage.totalTokens,
    }),
    ...(usage?.cacheReadTokens !== undefined && {
      cachedContentTokenCount: usage.cacheReadTokens,
    }),
    ...(usage?.reasoningTokens !== undefined && {
      thoughtsTokenCount: usage.reasoningTokens,
    }),
  }
}

export function decodeGeminiResult(
  response: GeminiGenerateContentResponse,
  options: { issuer?: string } = {},
): ResultIR {
  const candidate = response.candidates?.[0]
  const parts: Array<IRPart> = []
  for (const part of candidate?.content?.parts ?? []) {
    const decoded = decodeGeminiPart(part, {
      issuer: options.issuer,
      remember: true,
    })
    if (decoded) parts.push(decoded)
  }
  const blocked = response.promptFeedback?.blockReason
  return {
    id: sanitizeId(response.responseId ?? "gemini-response"),
    model: response.modelVersion ?? "",
    source: {
      wire: "gemini",
      ...(options.issuer && { issuer: options.issuer }),
    },
    parts,
    stop:
      candidate ?
        stopFromGemini(
          candidate.finishReason,
          parts.some((part) => part.type === "tool_call"),
        )
      : blocked ? { reason: "refusal", raw: blocked }
      : { reason: "unknown" },
    ...(response.usageMetadata && {
      usage: geminiUsage(response.usageMetadata),
    }),
  }
}

function toGeminiResultPart(
  part: IRPart,
  options: { issuer?: string } = {},
): GeminiPart | undefined {
  if (part.type === "text") {
    const signature = replayableGeminiPartSignature(
      part.signature,
      options.issuer,
    )
    return {
      text: part.text,
      ...(signature && { thoughtSignature: signature }),
    }
  }
  if (part.type === "image" || part.type === "file")
    return toBase64Image(part, options.issuer)
  if (part.type === "thinking") {
    const replayable =
      part.signature
      && part.signedText === part.text
      && geminiThoughtIssuerMatches(part, options.issuer)
    return {
      text: part.text,
      thought: true,
      ...(replayable && { thoughtSignature: part.signature }),
    }
  }
  if (part.type === "tool_call") {
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(part.arguments)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        args = parsed as Record<string, unknown>
    } catch {
      /* Truncated tool JSON cannot be represented; send an empty object. */
    }
    const signature = replayableGeminiPartSignature(
      part.signature,
      options.issuer,
    )
    return {
      functionCall: { id: part.id, name: part.name, args },
      ...(signature && { thoughtSignature: signature }),
    }
  }
  return undefined
}

export function encodeGeminiResult(
  result: ResultIR,
  options: { issuer?: string } = {},
): GeminiGenerateContentResponse {
  const parts = result.parts
    .map((part) => toGeminiResultPart(part, options))
    .filter((part): part is GeminiPart => part !== undefined)
  return {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts },
        finishReason: geminiFinishReason(result.stop),
      },
    ],
    ...(result.usage && { usageMetadata: geminiUsageMetadata(result.usage) }),
    ...(result.model && { modelVersion: result.model }),
    responseId: result.id,
  }
}
