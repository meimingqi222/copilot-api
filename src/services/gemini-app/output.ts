import { HTTPError } from "~/lib/error"
import {
  type GeminiAppFragment,
  GeminiAppToolSplitter,
} from "~/services/gemini-app/prompt"
import {
  compileGeminiAppToolPolicy,
  type GeminiAppResponseFormat,
  isPlainRecord,
  normalizeGeminiAppResponseFormat,
  parseBoundedJson,
  type GeminiAppToolPolicy,
  validateGeminiAppStructuredOutputValue,
} from "~/services/gemini-app/tool-protocol"
import type {
  ChatCompletionsPayload,
  Message,
} from "~/services/protocols/chat/types"

// Whole-answer signatures and literal exemptions from gemini-app2api (MIT).
const offers = [
  "I seem to be encountering an error. Can I try something else for you?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "I encountered an error doing what you asked. Could you try again?",
]

function fold(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function isLiteral(signature: string, messages: Array<Message>): boolean {
  const latestUser = messages.findLast((m) => m.role === "user")
  return messages.some((message) => {
    const { role, content } = message
    if (
      role !== "system"
      && role !== "developer"
      && message !== latestUser
      && !(role === "tool" && message === messages.at(-1))
    )
      return false
    const text =
      typeof content === "string" ? content : (
        (content
          ?.filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n") ?? "")
      )
    return fold(text).includes(signature)
  })
}

function fail(reason: string, status = 502, code = "INVALID_RESPONSE"): never {
  const message = `Gemini App: ${reason}`
  const body = JSON.stringify({
    error: {
      message,
      type:
        status >= 400 && status < 500 ?
          "invalid_request_error"
        : "upstream_error",
      code,
    },
  })
  throw new HTTPError(message, new Response(body, { status }), body)
}

function jsonValidator(format: GeminiAppResponseFormat | undefined) {
  if (format?.type === "json_object")
    return (value: unknown) => isPlainRecord(value)
  if (format?.type !== "json_schema") return undefined
  const schema = format.json_schema.schema
  return (value: unknown) =>
    validateGeminiAppStructuredOutputValue(value, schema)
}

function stripSoleTopLevelJsonFence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return trimmed
  const firstNewline = trimmed.indexOf("\n")
  if (firstNewline === -1) return trimmed
  const header = trimmed.slice(3, firstNewline).replace(/\r$/, "")
  if (header !== "" && header !== "json") return trimmed
  const beforeClosing = trimmed.slice(firstNewline + 1, -3)
  if (!beforeClosing.endsWith("\n")) return trimmed
  const inner =
    beforeClosing.endsWith("\r\n") ?
      beforeClosing.slice(0, -2)
    : beforeClosing.slice(0, -1)
  return inner.trim()
}

function checkedJson(
  text: string,
  validate: (value: unknown) => boolean,
): string {
  const candidate = stripSoleTopLevelJsonFence(text)
  let valid: boolean
  try {
    valid = validate(parseBoundedJson(candidate, 502))
  } catch {
    fail(
      "Invalid structured output JSON",
      502,
      "INVALID_STRUCTURED_OUTPUT_JSON",
    )
  }
  if (!valid)
    fail(
      "Structured output does not match response_format",
      502,
      "STRUCTURED_OUTPUT_SCHEMA_MISMATCH",
    )
  return candidate
}

async function* split(
  deltas: AsyncIterable<string>,
  tools: NonNullable<ChatCompletionsPayload["tools"]>,
  policy: GeminiAppToolPolicy,
  stripSpans: boolean,
) {
  const splitter = new GeminiAppToolSplitter(tools, { stripSpans, policy })
  for await (const delta of deltas) yield* splitter.feed(delta)
  yield* splitter.flush()
}

export async function* validatedGeminiAppFragments(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
): AsyncGenerator<GeminiAppFragment> {
  const format = normalizeGeminiAppResponseFormat(payload.response_format)
  const validate = jsonValidator(format)
  const policy = compileGeminiAppToolPolicy(
    payload.tools ?? [],
    payload.tool_choice,
  )
  const tools = policy.enabled ? (payload.tools ?? []) : []
  const forced = policy.forced
  const required = policy.choice === "required" || forced !== undefined
  const single = payload.parallel_tool_calls === false
  const held: Array<GeminiAppFragment> = []
  let calls = 0
  let pending = ""
  let streaming = false
  for await (const fragment of split(deltas, tools, policy, !format)) {
    if (fragment.kind === "call") {
      calls++
      if (forced !== undefined && fragment.call.name !== forced)
        fail("Wrong tool for forced tool_choice", 502, "TOOL_CHOICE_MISMATCH")
      if (single && calls > 1)
        fail(
          "Multiple calls with parallel_tool_calls=false",
          502,
          "PARALLEL_TOOL_CALLS_DISABLED",
        )
    }
    // Even a valid first call may be part of a forbidden batch.
    if (calls && (required || validate || single)) {
      held.push(fragment)
      continue
    }
    // Ordinary text only waits while it could still be a whole-answer offer.
    if (!streaming) {
      if (fragment.kind === "text") {
        pending += fragment.text
        if (required || validate) continue
        const signature = pending.length <= 1024 ? fold(pending) : undefined
        if (
          signature !== undefined
          && offers.some((offer) => offer.startsWith(signature))
        )
          continue
      }
      streaming = true
      if (pending) yield { kind: "text", text: pending }
      pending = ""
      if (fragment.kind === "text") continue
    }
    yield fragment
  }
  if (!calls) {
    const signature = pending.length <= 1024 ? fold(pending) : ""
    if (offers.includes(signature) && !isLiteral(signature, payload.messages)) {
      fail(
        "Upstream soft error (generic_error_offer)",
        502,
        "NATIVE_SOFT_ERROR_RESPONSE",
      )
    }
    if (required)
      fail("Missing required tool call", 502, "TOOL_CHOICE_NOT_SATISFIED")
    if (validate) pending = checkedJson(pending, validate)
  }
  if (pending) yield { kind: "text", text: pending }
  yield* held
}
