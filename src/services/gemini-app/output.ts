import Ajv from "ajv"
import Ajv2020 from "ajv/dist/2020"

import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"
import {
  type GeminiAppFragment,
  GeminiAppToolSplitter,
  geminiAppTools,
} from "~/services/gemini-app/prompt"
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

function fail(reason: string, status = 502): never {
  const message = `Gemini App: ${reason}`
  throw new HTTPError(message, new Response(message, { status }), message)
}

function jsonValidator(format: ChatCompletionsPayload["response_format"]) {
  if (format?.type === "json_object")
    return (value: unknown) => !!asRecord(value)
  if (format?.type !== "json_schema") return undefined
  try {
    const schema = format.json_schema.schema
    const Compiler =
      typeof schema.$schema === "string" && schema.$schema.includes("2020-12") ?
        Ajv2020
      : Ajv
    // Isolate caller-defined IDs and never run caller-provided regexes or load remote refs.
    const compiler = new Compiler({
      strictTypes: false,
      strictTuples: false,
      ownProperties: true,
      validateFormats: false,
      logger: false,
      inlineRefs: false,
    })
    compiler.removeKeyword("pattern").removeKeyword("patternProperties")
    const validate = compiler.compile(schema)
    if (!("$async" in validate)) return validate
  } catch {
    fail("Invalid or unsupported response_format JSON Schema", 400)
  }
  fail("Asynchronous JSON Schema is unsupported", 400)
}

function checkedJson(
  text: string,
  validate: (value: unknown) => boolean,
): string {
  const trimmed = text.trim()
  const fence = /^```(?:json)?\r?\n([\s\S]*)\r?\n```$/.exec(trimmed)
  const candidate = fence ? fence[1].trim() : trimmed
  let valid: boolean
  try {
    valid = validate(JSON.parse(candidate))
  } catch {
    fail("Invalid structured output JSON")
  }
  if (!valid) fail("Structured output does not match response_format")
  return candidate
}

async function* split(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
) {
  const splitter = new GeminiAppToolSplitter(geminiAppTools(payload), {
    stripSpans: !payload.response_format,
  })
  for await (const delta of deltas) yield* splitter.feed(delta)
  yield* splitter.flush()
}

export async function* validatedGeminiAppFragments(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
): AsyncGenerator<GeminiAppFragment> {
  const validate = jsonValidator(payload.response_format)
  const choice = payload.tool_choice
  const forced =
    choice && typeof choice === "object" ? choice.function.name : undefined
  const required = choice === "required" || forced !== undefined
  const single = payload.parallel_tool_calls === false
  const held: Array<GeminiAppFragment> = []
  let calls = 0
  let pending = ""
  let streaming = false
  for await (const fragment of split(deltas, payload)) {
    if (fragment.kind === "call") {
      calls++
      if (forced !== undefined && fragment.call.name !== forced)
        fail("Wrong tool for forced tool_choice")
      if (single && calls > 1)
        fail("Multiple calls with parallel_tool_calls=false")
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
      fail("Upstream soft error (generic_error_offer)")
    }
    if (required) fail("Missing required tool call")
    if (validate) pending = checkedJson(pending, validate)
  }
  if (pending) yield { kind: "text", text: pending }
  yield* held
}
