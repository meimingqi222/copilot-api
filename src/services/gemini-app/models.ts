/**
 * Gemini App model catalog, after gemini-app2api (MIT, see GEMINI-APP2API-LICENSE).
 *
 * Published IDs follow gemini-app2api's current list; older IDs stay accepted as
 * aliases so existing connections keep working. `mode` is Robin's ModeCategory
 * (neon 3, carbon 8, helium 1); Auto sends no mode and asks for smart selection.
 */

import { HTTPError } from "~/lib/error"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"

interface GeminiAppModel {
  id: string
  name: string
  /** Native ModeCategory; null for Auto (omitted from the wire). */
  mode: number | null
  contextWindow: number
  maxTokens: number
  reasoning: boolean
}

export const GEMINI_APP_MODELS: ReadonlyArray<GeminiAppModel> = [
  {
    id: "gemini-neon",
    name: "Gemini Neon",
    mode: 3,
    contextWindow: 256_000,
    maxTokens: 16_384,
    reasoning: true,
  },
  {
    id: "gemini-carbon",
    name: "Gemini Carbon",
    mode: 8,
    contextWindow: 256_000,
    maxTokens: 16_384,
    reasoning: true,
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    mode: 1,
    contextWindow: 256_000,
    maxTokens: 16_384,
    reasoning: true,
  },
  {
    id: "gemini-auto",
    name: "Gemini Auto",
    mode: null,
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: false,
  },
]

const GEMINI_APP_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-argon": "gemini-neon",
  "gemini-hydrogen": "gemini-helium",
  "gemini-helium-low": "gemini-auto",
  "gemini-flash-lite": "gemini-auto",
}

const BY_ID = new Map(GEMINI_APP_MODELS.map((model) => [model.id, model]))

function canonicalGeminiAppModelId(modelId: string): string {
  const stripped = modelId.startsWith("models/") ? modelId.slice(7) : modelId
  return GEMINI_APP_MODEL_ALIASES[stripped] ?? stripped
}

export function resolveGeminiAppModel(
  modelId: string,
): GeminiAppModel | undefined {
  return BY_ID.get(canonicalGeminiAppModelId(modelId))
}

/**
 * Robin field 31 (`isTemporaryChat = 1`) makes upstream resolve every turn as
 * Auto and ignore the requested mode, so only Auto-equivalent requests may send
 * it. Explicit modes must persist (and require Gemini Apps Activity ON).
 */
export function geminiAppTemporaryChat(mode: number | null): boolean {
  return mode === null || mode === 6
}

/** OpenAI-style request error for the Gemini App adapter. */
export function geminiAppRequestError(
  code: string,
  message: string,
  status = 400,
  param?: string,
): HTTPError {
  const body = JSON.stringify({
    error: {
      message,
      type:
        status === 429 ? "rate_limit_error"
        : status >= 400 && status < 500 ? "invalid_request_error"
        : "upstream_error",
      ...(param ? { param } : {}),
      code,
    },
  })
  return new HTTPError(message, new Response(body, { status }), body)
}

/**
 * Caller reasoning effort → Robin's non-linear synchronous thinking levels
 * (0=off/minimal, 1=low, 4=medium, 2=high; xhigh/max stay on 2). Auto ignores
 * caller hints and sends no level.
 */
const REASONING_EFFORT_LEVELS: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 0,
  low: 1,
  medium: 4,
  high: 2,
  xhigh: 2,
  max: 2,
}

function effortLevel(value: unknown, param: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string")
    throw geminiAppRequestError(
      "INVALID_REASONING_EFFORT",
      "Invalid reasoning effort",
      400,
      param,
    )
  const normalized = value.trim().toLowerCase()
  // `auto` is copilot-api's "let upstream decide" sentinel; upstream defaults
  // to the normal synchronous level (2).
  if (!normalized || normalized === "auto") return undefined
  const mapped = REASONING_EFFORT_LEVELS[normalized]
  if (mapped === undefined)
    throw geminiAppRequestError(
      "INVALID_REASONING_EFFORT",
      `Unsupported reasoning effort "${value}"`,
      400,
      param,
    )
  return mapped
}

/** Thinking level for an explicit model; defaults to Robin's normal turn (2). */
export function geminiAppThinkingLevel(
  payload: ChatCompletionsPayload,
): number {
  const controls: Array<number> = []
  const direct = effortLevel(payload.reasoning_effort, "reasoning_effort")
  if (direct !== undefined) controls.push(direct)
  const reasoning = payload.reasoning
  if (reasoning && typeof reasoning === "object" && "effort" in reasoning) {
    const nested = effortLevel(reasoning.effort, "reasoning.effort")
    if (nested !== undefined) controls.push(nested)
  }
  const rawThinkingLevel = (
    payload as ChatCompletionsPayload & { thinking_level?: unknown }
  ).thinking_level
  if (rawThinkingLevel !== undefined && rawThinkingLevel !== null) {
    if (
      !Number.isSafeInteger(rawThinkingLevel)
      || (rawThinkingLevel as number) < 0
      || (rawThinkingLevel as number) > 4
    )
      throw geminiAppRequestError(
        "INVALID_THINKING_LEVEL",
        "Invalid thinking_level",
        400,
        "thinking_level",
      )
    if (rawThinkingLevel === 3)
      throw geminiAppRequestError(
        "NATIVE_DEEP_THINK_UNSUPPORTED",
        "Gemini App does not support asynchronous Deep Think (thinking_level 3)",
        422,
        "thinking_level",
      )
    controls.push(rawThinkingLevel as number)
  }
  if (controls.length) {
    if (controls.some((level) => level !== controls[0]))
      throw geminiAppRequestError(
        "CONFLICTING_THINKING_SETTINGS",
        "Conflicting thinking settings",
        400,
      )
    return controls[0]!
  }
  if (payload.thinking) {
    if (payload.thinking.type === "adaptive") return 4
    if (payload.thinking.type === "enabled") {
      const budget = payload.thinking.budget_tokens
      if (typeof budget === "number" && budget > 0)
        return (
          budget <= 2048 ? 1
          : budget <= 8192 ? 4
          : 2
        )
    }
  }
  return 2
}
