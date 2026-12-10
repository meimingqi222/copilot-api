/**
 * Gemini App Native Protocol Adapter (Chat Completions only).
 *
 * Each turn replays the conversation as one prompt over ProcessQuery
 * (`~/services/gemini-app`). Reply frames are cumulative snapshots; this
 * turns them into Chat deltas and lifts ```tool_call fences into
 * `tool_calls`. The App reports no token usage, so none is invented here.
 */

import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import {
  buildGeminiAppTurn,
  type GeminiAppFrame,
} from "~/services/gemini-app/wire"
import {
  buildGeminiAppPrompt,
  geminiAppTools,
  GeminiAppToolSplitter,
  type GeminiAppFragment,
} from "~/services/gemini-app/prompt"
import { openGeminiAppTurn } from "~/services/gemini-app/transport"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import type {
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"

import { createOnceAdapter } from "./once-adapter"
import { aggregateSseToResponse } from "./sse-aggregate"

/** Native ModeCategory per model. */
export const GEMINI_APP_MODES: Readonly<Record<string, number>> = {
  "gemini-neon": 3,
  "gemini-carbon": 8,
  "gemini-hydrogen": 1,
  "gemini-flash-lite": 6,
}

/** BardModeDowngradeReason values that mean the account's quota ran out. */
const QUOTA_DOWNGRADES = new Set([2, 3, 6, 8])

function quotaError(): HTTPError {
  const body = JSON.stringify({
    error: { message: "Gemini App quota exhausted", type: "rate_limit_error" },
  })
  return new HTTPError(
    "Gemini App quota exhausted",
    new Response(body, { status: 429 }),
    body,
  )
}

/** Cumulative reply snapshots → appended text. */
export async function* geminiAppDeltas(
  frames: AsyncIterable<GeminiAppFrame>,
): AsyncGenerator<string> {
  let seen = ""
  for await (const frame of frames) {
    if (frame.downgradeReason && QUOTA_DOWNGRADES.has(frame.downgradeReason))
      throw quotaError()
    const text = frame.text
    if (text === undefined || text.length <= seen.length) continue
    if (!text.startsWith(seen)) {
      const message = "Gemini App rewrote a reply it had already sent"
      throw new HTTPError(
        message,
        new Response(message, { status: 502 }),
        message,
      )
    }
    yield text.slice(seen.length)
    seen = text
  }
}

/** Reply text → Chat Completions SSE events, ending with `[DONE]`. */
export async function* geminiAppChatEvents(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
): AsyncGenerator<CopilotStreamEvent> {
  const splitter = new GeminiAppToolSplitter(geminiAppTools(payload))
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  let calls = 0
  let first = true
  const chunk = (
    delta: Record<string, unknown>,
    finish: string | null = null,
  ) => {
    const event = {
      data: JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model: payload.model,
        choices: [
          {
            index: 0,
            delta: first ? { role: "assistant", ...delta } : delta,
            finish_reason: finish,
          },
        ],
      }),
    }
    first = false
    return event
  }
  function* emit(fragments: Array<GeminiAppFragment>) {
    for (const fragment of fragments) {
      if (fragment.kind === "text") yield chunk({ content: fragment.text })
      else
        yield chunk({
          tool_calls: [
            {
              index: calls++,
              id: fragment.call.id,
              type: "function",
              function: {
                name: fragment.call.name,
                arguments: fragment.call.arguments,
              },
            },
          ],
        })
    }
  }
  for await (const delta of deltas) yield* emit(splitter.feed(delta))
  yield* emit(splitter.flush())
  yield chunk({}, splitter.sawCall ? "tool_calls" : "stop")
  yield { data: "[DONE]" }
}

/** Frames for one turn; a 401 before any frame refreshes the token once. */
async function* turnFrames(
  connection: ProviderConnection,
  credential: ApiCredential,
  body: Buffer,
  signal?: AbortSignal,
): AsyncGenerator<GeminiAppFrame> {
  const proxyUrl = getConnectionProxyUrl(connection)
  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  if (!token) {
    throw new HTTPError(
      "Gemini App access token is missing",
      new Response(null, { status: 401 }),
    )
  }
  const first = openGeminiAppTurn({ token, body, proxyUrl, signal })
  let head: IteratorResult<GeminiAppFrame>
  try {
    head = await first.next()
  } catch (error) {
    if (!(error instanceof HTTPError) || error.response.status !== 401)
      throw error
    const renewed = await ensureOAuthConnectionAccessToken(
      connection,
      credential,
      {
        forceRefresh: true,
        failedAccessToken: token,
      },
    )
    if (!renewed || renewed === token) throw error
    yield* openGeminiAppTurn({ token: renewed, body, proxyUrl, signal })
    return
  }
  if (head.done) return
  yield head.value
  yield* first
}

export const geminiAppNativeAdapter = createOnceAdapter({
  protocol: "gemini-app-native",
  async chat({ connection, credential }, payload, signal) {
    const mode = GEMINI_APP_MODES[payload.model]
    if (mode === undefined) {
      throw new HTTPError(
        `Unknown Gemini App model "${payload.model}"`,
        new Response(null, { status: 400 }),
      )
    }
    const body = buildGeminiAppTurn(buildGeminiAppPrompt(payload), mode)
    const events = geminiAppChatEvents(
      geminiAppDeltas(turnFrames(connection, credential, body, signal)),
      payload,
    )
    if (payload.stream) {
      // Pull the first event so sign-in, quota and transport failures surface
      // before the response starts and dispatch can still fail over.
      const head = await events.next()
      return (async function* () {
        if (!head.done) yield head.value
        yield* events
      })()
    }
    return aggregateSseToResponse(events, payload.model)
  },
})
