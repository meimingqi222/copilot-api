/**
 * Gemini App Native Protocol Adapter (Chat Completions only).
 *
 * A turn sends the conversation as one prompt over ProcessQuery
 * (`~/services/gemini-app`): the whole history, or only what is new when the
 * previous reply's upstream conversation can be continued (see
 * `continuation.ts`). Reply frames are cumulative snapshots; this turns them
 * into Chat deltas and lifts ```tool_call fences into `tool_calls`.
 */

import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"
import { logger } from "~/lib/logger"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import {
  planGeminiAppPrefix,
  putGeminiAppHead,
  takeGeminiAppHead,
  type GeminiAppReply,
} from "~/services/gemini-app/continuation"
import {
  buildGeminiAppTurn,
  type GeminiAppAttachment,
  type GeminiAppFrame,
  type GeminiAppHandle,
} from "~/services/gemini-app/wire"
import {
  buildGeminiAppDeltaPrompt,
  buildGeminiAppPrompt,
  geminiAppTools,
  GeminiAppToolSplitter,
  type GeminiAppFragment,
  type GeminiAppImage,
} from "~/services/gemini-app/prompt"
import { openGeminiAppTurn } from "~/services/gemini-app/transport"
import { uploadGeminiAppImages } from "~/services/gemini-app/upload"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import type {
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"

import { createOnceAdapter } from "./once-adapter"
import { inlineCompatImageReferences } from "./openai-compat-payload"
import { connectionFetch } from "./shared"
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

/** gemini-app2api's ratio; the App reports no token counts of its own. */
const CHARS_PER_TOKEN = 3.5
const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN)

interface ChatEventOptions {
  /** Length of the full-history prompt, for the estimated usage. */
  promptChars?: number
  /** How much of it the continued conversation already held (read at the end). */
  cachedChars?: () => number
  /** The reply as the client will see it, once the stream ends cleanly. */
  onReply?: (reply: GeminiAppReply) => void
}

/**
 * Reply text → Chat Completions SSE events, ending with `[DONE]`. Usage is a
 * local estimate (characters / 3.5); `cached_tokens` is the part of the
 * history a continued conversation did not need resent.
 */
export async function* geminiAppChatEvents(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
  options: ChatEventOptions = {},
): AsyncGenerator<CopilotStreamEvent> {
  const splitter = new GeminiAppToolSplitter(geminiAppTools(payload))
  const reply: GeminiAppReply = { content: "", calls: [] }
  let outputChars = 0
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  let calls = 0
  let first = true
  const chunk = (
    delta: Record<string, unknown>,
    finish: string | null = null,
    usage?: Record<string, unknown>,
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
        ...(usage ? { usage } : {}),
      }),
    }
    first = false
    return event
  }
  function* emit(fragments: Array<GeminiAppFragment>) {
    for (const fragment of fragments) {
      if (fragment.kind === "text") {
        reply.content += fragment.text
        outputChars += fragment.text.length
        yield chunk({ content: fragment.text })
      } else {
        reply.calls.push(fragment.call)
        outputChars +=
          fragment.call.name.length + fragment.call.arguments.length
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
  }
  for await (const delta of deltas) yield* emit(splitter.feed(delta))
  yield* emit(splitter.flush())
  options.onReply?.(reply)
  const prompt = tokens(options.promptChars ?? 0)
  const completion = tokens(outputChars)
  const cached = Math.min(prompt, tokens(options.cachedChars?.() ?? 0))
  yield chunk({}, splitter.sawCall ? "tool_calls" : "stop", {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  })
  yield { data: "[DONE]" }
}

async function accessToken(
  connection: ProviderConnection,
  credential: ApiCredential,
): Promise<string> {
  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  if (!token) {
    throw new HTTPError(
      "Gemini App access token is missing",
      new Response(null, { status: 401 }),
    )
  }
  return token
}

/** Frames for one turn; a 401 before any frame refreshes the token once. */
async function* turnFrames(
  connection: ProviderConnection,
  credential: ApiCredential,
  body: Buffer,
  signal?: AbortSignal,
): AsyncGenerator<GeminiAppFrame> {
  const proxyUrl = getConnectionProxyUrl(connection)
  const token = await accessToken(connection, credential)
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

/** Failures a full replay could not fix either. */
function final(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  const status = error instanceof HTTPError ? error.response.status : 0
  return status === 401 || status === 403 || status === 429
}

/**
 * A continued turn, falling back to the full history when the handle is
 * refused or belongs to another conversation before any reply text arrives.
 * Frames are held until then, so a refused attempt leaves no handle behind.
 */
export async function* continuedGeminiAppFrames(input: {
  open: (body: () => Promise<Buffer>) => AsyncGenerator<GeminiAppFrame>
  delta: () => Promise<Buffer>
  full: () => Promise<Buffer>
  conversationId: string
  onFallback: () => void
  signal?: AbortSignal
}): AsyncGenerator<GeminiAppFrame> {
  const held: Array<GeminiAppFrame> = []
  let started = false
  // The App names the continued conversation (1014) before any reply text;
  // a reply without it may come from a conversation that lost the history.
  let verified = false
  const refuse = (message: string) =>
    new HTTPError(message, new Response(message, { status: 502 }), message)
  try {
    for await (const frame of input.open(input.delta)) {
      const id = frame.handle?.conversationId ?? frame.conversationId
      if (id && id !== input.conversationId) {
        throw refuse("Gemini App continued a different conversation")
      }
      if (id) verified = true
      if (started) yield frame
      else if (frame.text || frame.completed) {
        if (!verified) {
          throw refuse("Gemini App did not confirm the continued conversation")
        }
        started = true
        yield* held
        yield frame
      } else held.push(frame)
    }
    if (!started) {
      if (!verified) {
        throw refuse("Gemini App did not confirm the continued conversation")
      }
      yield* held
    }
  } catch (error) {
    if (started || final(error, input.signal)) throw error
    input.onFallback()
    yield* input.open(input.full)
  }
}

/** Remembers the last handle and conversation the frames carried. */
async function* tapHandle(
  frames: AsyncIterable<GeminiAppFrame>,
  seen: { handle?: GeminiAppHandle; conversationId?: string },
): AsyncGenerator<GeminiAppFrame> {
  for await (const frame of frames) {
    if (frame.handle) seen.handle = frame.handle
    if (frame.conversationId) seen.conversationId = frame.conversationId
    yield frame
  }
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
    // Image links become data URLs the way CodeBuddy's are: fetched through
    // the connection's proxy, with private hosts refused.
    await inlineCompatImageReferences(payload.messages, {
      fetch: connectionFetch(connection),
    })
    const images: Array<GeminiAppImage> = []
    const prompt = buildGeminiAppPrompt(payload, images)
    const attach = async (
      list: Array<GeminiAppImage>,
    ): Promise<Array<GeminiAppAttachment>> => {
      if (!list.length) return []
      const upload = (token: string) =>
        uploadGeminiAppImages(list, {
          connectionId: connection.id,
          token,
          fetch: connectionFetch(connection),
          signal,
        })
      const token = await accessToken(connection, credential)
      try {
        return await upload(token)
      } catch (error) {
        // Same as a turn: one refresh when the upload refuses the token.
        if (!(error instanceof HTTPError) || error.response.status !== 401)
          throw error
        const renewed = await ensureOAuthConnectionAccessToken(
          connection,
          credential,
          { forceRefresh: true, failedAccessToken: token },
        )
        if (!renewed || renewed === token) throw error
        return upload(renewed)
      }
    }
    const full = async () =>
      buildGeminiAppTurn(
        prompt,
        mode,
        undefined,
        undefined,
        await attach(images),
      )
    async function* open(body: () => Promise<Buffer>) {
      yield* turnFrames(connection, credential, await body(), signal)
    }
    const plan = planGeminiAppPrefix(connection.id, payload)
    const head = plan?.key ? takeGeminiAppHead(plan.key) : undefined
    const why = plan?.key && !head ? `; ${plan.explainMiss()}` : ""
    // A continued conversation already holds the earlier images: only the
    // ones after its last reply are uploaded and attached.
    const deltaImages: Array<GeminiAppImage> = []
    const delta =
      head
      && plan
      && buildGeminiAppDeltaPrompt(
        payload,
        plan.from,
        deltaImages,
        head.trail?.reply?.calls?.map((call) => call.id),
      )
    let continued = Boolean(head && delta)
    let status =
      !plan ? "bypass"
      : continued ? "hit"
      : "miss"
    const seen: { handle?: GeminiAppHandle; conversationId?: string } = {}
    const frames =
      head && delta ?
        continuedGeminiAppFrames({
          open,
          delta: async () =>
            buildGeminiAppTurn(
              delta,
              mode,
              undefined,
              head.bytes,
              await attach(deltaImages),
            ),
          full,
          conversationId: head.conversationId,
          signal,
          onFallback: () => {
            continued = false
            status = "fallback"
          },
        })
      : open(full)
    const onReply = (reply: GeminiAppReply) => {
      const { handle } = seen
      const consistent =
        handle
        && (!seen.conversationId
          || seen.conversationId === handle.conversationId)
        && (!continued || handle.conversationId === head?.conversationId)
      if (plan && consistent) {
        putGeminiAppHead(
          plan.nextKey(reply),
          handle,
          continued ? head : undefined,
          plan.nextTrail(reply),
        )
      }
      logger.info(
        `Gemini App prefix ${status}: sent ${continued ? delta!.length : prompt.length} of ${prompt.length} chars${plan && !consistent ? ", no handle to keep" : ""}${status === "miss" ? why : ""}`,
      )
    }
    const events = geminiAppChatEvents(
      geminiAppDeltas(tapHandle(frames, seen)),
      payload,
      {
        promptChars: prompt.length,
        cachedChars: () => (continued ? prompt.length - delta!.length : 0),
        onReply,
      },
    )
    if (payload.stream) {
      // Pull the first event so sign-in, quota and transport failures surface
      // before the response starts and dispatch can still fail over.
      const first = await events.next()
      return (async function* () {
        if (!first.done) yield first.value
        yield* events
      })()
    }
    return aggregateSseToResponse(events, payload.model)
  },
})
