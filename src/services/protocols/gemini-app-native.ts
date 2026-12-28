/**
 * Gemini App Native Protocol Adapter (Chat Completions only).
 *
 * A turn sends the conversation as one prompt over ProcessQuery
 * (`~/services/gemini-app`): the whole history, or only what is new when the
 * previous reply's upstream conversation can be continued (see
 * `continuation.ts`). Reply frames are cumulative snapshots; this turns them
 * into Chat deltas and lifts ```tool_call fences into `tool_calls`.
 */

import { createHash, randomUUID } from "node:crypto"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import { logger } from "~/lib/logger"
import {
  getConnectionProxyUrl,
  getProviderConnection,
} from "~/lib/provider-connections"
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
  type GeminiAppImage,
} from "~/services/gemini-app/prompt"
import {
  geminiAppRequestError,
  geminiAppTemporaryChat,
  geminiAppThinkingLevel,
  resolveGeminiAppModel,
} from "~/services/gemini-app/models"
import { validatedGeminiAppFragments } from "~/services/gemini-app/output"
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

const QUOTA_DOWNGRADES = new Map([
  [2, "QUOTA_EXHAUSTED"],
  [3, "FAST_FLASH_QUOTA_EXHAUSTED"],
  [6, "GXU_QUOTA_EXHAUSTED"],
  [8, "GXU_BUDGET_LOW"],
])

const ATTRIBUTIONS = new Map([
  [1, /\b(?:helium|hydrogen)\b/i],
  [3, /\bneon\b/i],
  [8, /\bcarbon\b/i],
])

function checkDowngrade(frame: GeminiAppFrame, mode?: number | null): void {
  const { downgradeReason, resolvedModeCategory: actual, attribution } = frame
  if (frame.refused)
    throw invalidReply(
      "Gemini App refused the request",
      422,
      "NATIVE_RESPONSE_REFUSED",
    )
  if (
    frame.thinkingLevel !== undefined
    && (!Number.isSafeInteger(frame.thinkingLevel)
      || frame.thinkingLevel < 0
      || frame.thinkingLevel > 4)
  )
    throw invalidReply("Gemini App invalid thinking level")
  // Auto resolves to whichever mode upstream picks; no requested mode to defend.
  if (mode === null) return
  const code = downgradeReason && QUOTA_DOWNGRADES.get(downgradeReason)
  if (!code) {
    const expected = mode && ATTRIBUTIONS.get(mode)
    // Setup frames can have mode zero and placeholder attribution.
    const resolved = actual || frame.text || frame.completed
    if (
      downgradeReason
      || frame.fallback === 1
      || (actual && mode && actual !== mode)
      || (resolved && attribution && expected && !expected.test(attribution))
    ) {
      throw invalidReply(
        `Gemini App model mismatch: requested=${mode ?? "-"} actual=${actual ?? "-"} fallback=${frame.fallback ?? 0} reason=${downgradeReason ?? 0}; explicit models need Gemini Apps Activity (History) ON`,
      )
    }
    return
  }
  const message = `Gemini App downgrade ${downgradeReason}: ${code}`
  const body = JSON.stringify({
    error: { message, type: "rate_limit_error", code, downgradeReason },
  })
  throw new HTTPError(message, new Response(body, { status: 429 }), body)
}

function invalidReply(
  message: string,
  status = 502,
  code = "INVALID_NATIVE_RESPONSE",
): HTTPError {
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
  return new HTTPError(message, new Response(body, { status }), body)
}

const ASYNC_DEEP_THINK_PLACEHOLDER_RE =
  /^\s*I'm on it\.\s*Responses with Deep Think can take some time, so check back in a bit\.\s*https?:\/\/googleusercontent\.com\/agentic_processing_chip\/\d+\s*$/i

/** Cumulative reply snapshots → appended text. */
export async function* geminiAppDeltas(
  frames: AsyncIterable<GeminiAppFrame>,
  mode?: number | null,
): AsyncGenerator<string> {
  let seen = ""
  let completed = false
  let responseId: string | undefined
  let conversationId: string | undefined
  let shareableBytes = 0
  let structuredOutput = false
  let thoughtsPresent = false
  for await (const frame of frames) {
    checkDowngrade(frame, mode)
    if (frame.responseId && responseId && frame.responseId !== responseId) {
      throw invalidReply("Gemini App changed response identity")
    }
    responseId ||= frame.responseId
    conversationId ||= frame.handle?.conversationId ?? frame.conversationId
    if (
      (frame.handle && frame.handle.conversationId !== conversationId)
      || (frame.conversationId && frame.conversationId !== conversationId)
    ) {
      throw invalidReply("Gemini App changed conversation identity")
    }
    shareableBytes = Math.max(
      shareableBytes,
      frame.nativeShareableTextBytes ?? 0,
    )
    structuredOutput ||= frame.nativeStructuredOutputPresent === true
    thoughtsPresent ||= frame.nativeThoughtsPresent === true
    const text = frame.text
    if (text === undefined || text === seen) {
      completed ||= frame.completed
      continue
    }
    if (!text.startsWith(seen)) {
      throw invalidReply("Gemini App rewrote a reply it had already sent")
    }
    // Completion belongs to the exact snapshot, not the whole RPC.
    completed = frame.completed
    yield text.slice(seen.length)
    seen = text
  }
  if (!completed) throw invalidReply("Gemini App reply ended before completion")
  if (!seen.trim()) {
    if (shareableBytes || structuredOutput)
      throw invalidReply(
        "Gemini App returned non-text native output",
        422,
        "NATIVE_OUTPUT_NOT_TEXT",
      )
    if (thoughtsPresent)
      throw invalidReply(
        "Gemini App returned only thoughts without answer text",
        502,
        "EMPTY_NATIVE_RESPONSE",
      )
    throw invalidReply(
      "Gemini App returned an empty reply",
      502,
      "EMPTY_NATIVE_RESPONSE",
    )
  }
  if (ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(seen))
    throw invalidReply(
      "Gemini App returned an asynchronous Deep Think placeholder",
      422,
      "NATIVE_ASYNC_RESPONSE_UNSUPPORTED",
    )
}

/** gemini-app2api's ratio; the App reports no token counts of its own. */
const CHARS_PER_TOKEN = 3.5
/** Standard Gemini vision tile estimate; base64 payloads must not inflate prompt tokens. */
const TOKENS_PER_IMAGE = 258
const tokens = (bytes: number) => Math.ceil(bytes / CHARS_PER_TOKEN)

/** Images are billed per vision tile; PDFs are attachments, not image tiles. */
function geminiAppImageCount(images: Array<GeminiAppImage>): number {
  return images.filter((image) => image.mimeType.startsWith("image/")).length
}

interface ChatEventOptions {
  /** UTF-8 bytes of the full-history prompt, for the estimated usage. */
  promptBytes?: number
  /** Images in the full-history prompt (258 tokens each). */
  imageCount?: number
  /** Bytes the continued conversation already held (read at the end). */
  cachedBytes?: () => number
  /** Images the continued conversation already held (read at the end). */
  cachedImageCount?: () => number
  /** The reply as the client will see it, once the stream ends cleanly. */
  onReply?: (reply: GeminiAppReply) => void
}

/**
 * Reply text → Chat Completions SSE events, ending with `[DONE]`. Usage is a
 * local estimate (UTF-8 bytes / 3.5 plus 258 tokens per image); `cached_tokens`
 * is the text and image part of the history a continued conversation did not
 * need resent.
 */
export async function* geminiAppChatEvents(
  deltas: AsyncIterable<string>,
  payload: ChatCompletionsPayload,
  options: ChatEventOptions = {},
): AsyncGenerator<CopilotStreamEvent> {
  const reply: GeminiAppReply = { content: "", calls: [] }
  let outputBytes = 0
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
  for await (const fragment of validatedGeminiAppFragments(deltas, payload)) {
    if (fragment.kind === "text") {
      reply.content += fragment.text
      outputBytes += Buffer.byteLength(fragment.text)
      yield chunk({ content: fragment.text })
    } else {
      reply.calls.push(fragment.call)
      outputBytes +=
        Buffer.byteLength(fragment.call.name)
        + Buffer.byteLength(fragment.call.arguments)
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
  options.onReply?.(reply)
  const rawPromptBytes = options.promptBytes
  const promptBytes =
    (
      typeof rawPromptBytes === "number"
      && Number.isFinite(rawPromptBytes)
      && rawPromptBytes > 0
    ) ?
      rawPromptBytes
    : 0
  const rawImageCount = options.imageCount
  const imageCount =
    (
      typeof rawImageCount === "number"
      && Number.isInteger(rawImageCount)
      && rawImageCount > 0
    ) ?
      rawImageCount
    : 0
  const prompt = tokens(promptBytes) + imageCount * TOKENS_PER_IMAGE
  const completion = tokens(outputBytes)
  const rawCachedBytes = options.cachedBytes?.() ?? 0
  const cachedBytes =
    Number.isFinite(rawCachedBytes) && rawCachedBytes > 0 ? rawCachedBytes : 0
  const rawCachedImages = options.cachedImageCount?.() ?? 0
  const cachedImages = Math.min(
    imageCount,
    Number.isInteger(rawCachedImages) && rawCachedImages > 0 ?
      rawCachedImages
    : 0,
  )
  const rawCached =
    (cachedBytes > 0 ? Math.floor(cachedBytes / CHARS_PER_TOKEN) : 0)
    + cachedImages * TOKENS_PER_IMAGE
  const cached = rawCached > 0 ? Math.min(prompt, rawCached) : 0
  yield chunk({}, calls ? "tool_calls" : "stop", {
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
  continuation = false,
): AsyncGenerator<GeminiAppFrame> {
  const proxyUrl = getConnectionProxyUrl(connection)
  const token = await accessToken(connection, credential)
  const first = openGeminiAppTurn({
    token,
    body,
    proxyUrl,
    signal,
    continuation,
  })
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
    yield* openGeminiAppTurn({
      token: renewed,
      body,
      proxyUrl,
      signal,
      continuation,
    })
    return
  }
  if (head.done) return
  try {
    yield head.value
    yield* first
  } finally {
    await first.return(undefined)
  }
}

/**
 * A continued turn, falling back to the full history when the handle is
 * refused or belongs to another conversation before any reply text arrives.
 * Frames are held until then, so a refused attempt leaves no handle behind.
 */
export async function* continuedGeminiAppFrames(input: {
  open: (
    body: () => Promise<Buffer>,
    continuation?: boolean,
  ) => AsyncGenerator<GeminiAppFrame>
  delta: () => Promise<Buffer>
  full: () => Promise<Buffer>
  conversationId: string
  mode?: number | null
  onFallback: () => void
  signal?: AbortSignal
}): AsyncGenerator<GeminiAppFrame> {
  const held: Array<GeminiAppFrame> = []
  let started = false
  // The App names the continued conversation (1014) before any reply text;
  // a reply without it may come from a conversation that lost the history.
  let verified = false
  let refused = false
  for await (const frame of input.open(input.delta, true)) {
    if (started) {
      yield frame
      continue
    }
    // Only evidence of a stale handle warrants paying for a full replay.
    checkDowngrade(frame, input.mode)
    const id = frame.handle?.conversationId
    verified ||= Boolean(id || frame.conversationId)
    const reply = Boolean(frame.text || frame.completed)
    if (
      (id && id !== input.conversationId)
      || (frame.conversationId && frame.conversationId !== input.conversationId)
      || (reply && !verified)
    ) {
      refused = true
      break
    }
    if (!reply) held.push(frame)
    else {
      started = true
      yield* held
      held.length = 0
      yield frame
    }
  }
  if (refused) {
    input.signal?.throwIfAborted()
    input.onFallback()
    yield* input.open(input.full, false)
  }
}

/** Only numeric metadata goes into the request log. */
async function* tapHandle(
  frames: AsyncIterable<GeminiAppFrame>,
  seen: { handle?: GeminiAppHandle; mode?: number; thinking?: number },
): AsyncGenerator<GeminiAppFrame> {
  for await (const frame of frames) {
    if (frame.handle) seen.handle = frame.handle
    if (frame.resolvedModeCategory) seen.mode = frame.resolvedModeCategory
    if (frame.thinkingLevel !== undefined) seen.thinking = frame.thinkingLevel
    yield frame
  }
}

// Token refresh preserves identity; replacing an account under the same
// connection must invalidate both its continuation and uploaded image IDs.
function accountScope(connectionId: string, credential: ApiCredential): string {
  const identity =
    credential.context?.oauthAccountId || credential.context?.email
  return createHash("sha256")
    .update(
      JSON.stringify([
        connectionId,
        credential.id,
        typeof identity === "string" && identity.trim() ?
          identity
        : credential.value,
      ]),
    )
    .digest("hex")
}

// Field 23 clientInstanceId stays stable for one account's runtime session
// (ephemeral, never persisted), as gemini-app2api does per account.
const clientInstanceIds = new Map<string, string>()

export function geminiAppClientInstanceId(account: string): string {
  let id = clientInstanceIds.get(account)
  if (!id) {
    id = randomUUID()
    clientInstanceIds.set(account, id)
  }
  return id
}

export const geminiAppNativeAdapter = createOnceAdapter({
  protocol: "gemini-app-native",
  // PDFs from Responses `input_file` or Messages `document` reach it as Chat `file` parts.
  translation: { acceptsFiles: true },
  preferredChatTarget(candidates, payload, ctx) {
    if (
      !Array.isArray(payload.messages)
      || !payload.messages.some((m) => m.role === "assistant")
    )
      return
    try {
      const model = resolveGeminiAppModel(candidates[0]!.upstreamModelId)
      if (!model) return
      const plan = planGeminiAppPrefix("", { ...payload, model: model.id }, ctx)
      if (!plan?.key) return
      return candidates.find((target) => {
        const credential = getProviderConnection(
          target.connectionId,
        )?.credentials.find((item) => item.id === target.credentialId)
        return (
          credential
          && plan.canResume(accountScope(target.connectionId, credential))
        )
      })
    } catch (error) {
      // Linked images are only resolved at dispatch, never during a preview.
      if (!(error instanceof LocalPayloadUnsupportedError)) throw error
      return undefined
    }
  },
  async chat({ connection, credential }, payload, signal, ctx) {
    if (payload.store === true)
      throw geminiAppRequestError(
        "UNSUPPORTED_STORE",
        "Gemini App does not support stored responses (store: true)",
        400,
        "store",
      )
    if (
      payload.parallel_tool_calls !== undefined
      && payload.parallel_tool_calls !== null
      && typeof payload.parallel_tool_calls !== "boolean"
    )
      throw geminiAppRequestError(
        "INVALID_PARALLEL_TOOL_CALLS",
        "Invalid parallel_tool_calls",
        400,
        "parallel_tool_calls",
      )
    if (
      payload.prompt_cache_key !== undefined
      && payload.prompt_cache_key !== null
    ) {
      if (
        typeof payload.prompt_cache_key !== "string"
        || !payload.prompt_cache_key.length
        || Buffer.byteLength(payload.prompt_cache_key) > 128
      )
        throw geminiAppRequestError(
          "INVALID_PROMPT_CACHE_KEY",
          "Invalid prompt_cache_key",
          400,
          "prompt_cache_key",
        )
    }
    const model = resolveGeminiAppModel(payload.model)
    if (!model) {
      throw new HTTPError(
        `Unknown Gemini App model "${payload.model}"`,
        new Response(null, { status: 400 }),
      )
    }
    const requestPayload =
      model.id === payload.model ? payload : { ...payload, model: model.id }
    const mode = model.mode
    const thinkingLevel =
      mode === null ? null : geminiAppThinkingLevel(requestPayload)
    const temporaryChat = geminiAppTemporaryChat(mode)
    // Image links become data URLs the way CodeBuddy's are: fetched through
    // the connection's proxy, with private hosts refused.
    await inlineCompatImageReferences(requestPayload.messages, {
      fetch: connectionFetch(connection),
    })
    const images: Array<GeminiAppImage> = []
    const prompt = buildGeminiAppPrompt(requestPayload, images)
    const account = accountScope(connection.id, credential)
    const instanceId = geminiAppClientInstanceId(account)
    const attach = async (
      list: Array<GeminiAppImage>,
    ): Promise<Array<GeminiAppAttachment>> => {
      if (!list.length) return []
      const upload = (token: string) =>
        uploadGeminiAppImages(list, {
          connectionId: account,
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
      buildGeminiAppTurn(prompt, {
        mode,
        thinkingLevel,
        temporaryChat,
        instanceId,
        attachments: await attach(images),
      })
    async function* open(body: () => Promise<Buffer>, continuation = false) {
      yield* turnFrames(
        connection,
        credential,
        await body(),
        signal,
        continuation,
      )
    }
    const plan = planGeminiAppPrefix(account, requestPayload, ctx)
    const head = plan?.key ? takeGeminiAppHead(plan.key) : undefined
    const why = plan?.key && !head ? `; ${plan.explainMiss()}` : ""
    // A continued conversation already holds the earlier images: only the
    // ones after its last reply are uploaded and attached.
    const deltaImages: Array<GeminiAppImage> = []
    const delta =
      head
      && plan
      && buildGeminiAppDeltaPrompt(
        requestPayload,
        plan.from,
        deltaImages,
        head.trail?.reply?.calls?.map((call) => call.id),
      )
    let continued = Boolean(head && delta)
    let status =
      !plan ? "bypass"
      : continued ? "hit"
      : "miss"
    const seen: { handle?: GeminiAppHandle; mode?: number; thinking?: number } =
      {}
    const frames =
      head && delta ?
        continuedGeminiAppFrames({
          open,
          delta: async () =>
            buildGeminiAppTurn(delta, {
              mode,
              thinkingLevel,
              temporaryChat,
              instanceId,
              continuation: head.bytes,
              attachments: await attach(deltaImages),
            }),
          full,
          conversationId: head.conversationId,
          mode,
          signal,
          onFallback: () => {
            continued = false
            status = "fallback"
          },
        })
      : open(full)
    const onReply = (reply: GeminiAppReply) => {
      const { handle } = seen
      if (
        plan
        && handle
        && accountScope(connection.id, credential) === account
      ) {
        putGeminiAppHead(
          plan.nextKey(reply),
          handle,
          continued ? head : undefined,
          plan.nextTrail(reply),
        )
      }
      logger.info(
        `Gemini App prefix ${status}: sent ${continued ? delta!.length : prompt.length} of ${prompt.length} chars${plan && !handle ? ", no handle to keep" : ""}${status === "miss" ? why : ""}; requested=${model.id} thinking=${thinkingLevel ?? "auto"} actual=${seen.mode ?? "unknown"} observedThinking=${seen.thinking ?? "unknown"}`,
      )
    }
    const promptBytes = Buffer.byteLength(prompt)
    const deltaBytes = delta ? Buffer.byteLength(delta) : 0
    const imageCount = geminiAppImageCount(images)
    const deltaImageCount = geminiAppImageCount(deltaImages)
    const events = geminiAppChatEvents(
      geminiAppDeltas(tapHandle(frames, seen), mode),
      payload,
      {
        promptBytes,
        imageCount,
        cachedBytes: () => (continued ? promptBytes - deltaBytes : 0),
        cachedImageCount: () => (continued ? imageCount - deltaImageCount : 0),
        onReply,
      },
    )
    if (payload.stream) {
      // Pull the first event so sign-in, quota and transport failures surface
      // before the response starts and dispatch can still fail over.
      const first = await events.next()
      return (async function* () {
        try {
          if (!first.done) yield first.value
          yield* events
        } finally {
          await events.return(undefined)
        }
      })()
    }
    return aggregateSseToResponse(events, payload.model)
  },
})
