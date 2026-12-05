// Amazon Quick chat turns behind the Chat Completions surface, after
// magpie-aws-quick lib/handler.mjs (MIT, see
// src/services/aws-quick/MAGPIE-AWS-QUICK-LICENSE).
import { randomUUID } from "node:crypto"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import { HTTPError } from "~/lib/error"
import { uploadQuickAttachment } from "~/services/aws-quick/attach"
import { markQuickExhausted, quickCooldownMs } from "~/services/aws-quick/quota"
import {
  buildQuickMessage,
  clipNote,
  pickQuickImages,
  quickMode,
  quickSystemText,
  quickTurnBase,
  type QuickImages,
} from "~/services/aws-quick/request"
import {
  isPermissionReview,
  prepareReview,
  runReview,
} from "~/services/aws-quick/review"
import { quickSession, type QuickSession } from "~/services/aws-quick/session"
import {
  QuickError,
  runQuickTurn,
  type QuickEvent,
} from "~/services/aws-quick/socket"
import { quickChunks, type QuickClientTool } from "~/services/aws-quick/stream"
import {
  chainHashes,
  conversationOf,
  quickThreads,
  sessionEntryKey,
  threadRecord,
  threadScope,
  type QuickThreadEntry,
} from "~/services/aws-quick/threads"
import type {
  ChatCompletionsPayload,
  CopilotStreamEvent,
  Message,
} from "~/services/protocols/chat/types"
import { aggregateSseToResponse } from "~/services/protocols/sse-aggregate"
import type { ProtocolAdapter } from "~/services/protocols/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"

/** Gateways wait only so long for headers while Quick runs its own tools. */
const HEADER_WAIT_MS = 10_000
/** Headers clients stamp on every request of one chat (session fallback). */
const SESSION_HEADERS = [
  "x-magpie-session",
  "session_id",
  "x-session-id",
  "x-session-affinity",
  "x-client-request-id",
  "x-thread-id",
  "x-conversation-id",
]

/**
 * Pull the first chunk so auth and quota failures surface as HTTP errors.
 * Streaming gives up waiting after `waitMs`; the pending chunk then comes
 * first in the stream.
 */
async function primed(
  stream: AsyncGenerator<CopilotStreamEvent>,
  waitMs?: number,
): Promise<AsyncIterable<CopilotStreamEvent>> {
  const first = stream.next()
  if (waitMs) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const ready = await Promise.race([
      first.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs)
      }),
    ]).finally(() => clearTimeout(timer))
    // A later failure surfaces from the stream itself.
    if (!ready) first.catch(() => undefined)
  } else await first
  let pending = true
  return {
    [Symbol.asyncIterator]: () => ({
      next() {
        if (!pending) return stream.next()
        pending = false
        return first
      },
      return: () => stream.return(undefined),
    }),
  }
}

/** Run `onAbandon` when the stream errors or is cancelled before finishing. */
async function* guarded(
  stream: AsyncIterable<CopilotStreamEvent>,
  onAbandon: (error: unknown) => void,
): AsyncGenerator<CopilotStreamEvent> {
  let finished = false
  let failure: unknown
  try {
    yield* stream
    finished = true
  } catch (error) {
    failure = error
    throw error
  } finally {
    if (!finished) onAbandon(failure)
  }
}

const statusOf = (error: unknown): number =>
  error instanceof HTTPError ? error.response.status : 0

/** Errors a fresh thread would hit just the same. */
const accountLevel = (error: unknown): boolean =>
  [401, 403, 429].includes(statusOf(error))

/** Plans without the advanced entitlement fail fast with this generic error. */
const advancedUnsupported = (error: unknown): boolean =>
  statusOf(error) === 502
  && error instanceof Error
  && error.message.includes("Something went wrong")

/** Connections whose plan lacks advanced; their advanced requests run as smart. */
const advancedDowngrades = new Set<string>()

function cooldownError(ms: number): QuickError {
  // Routers parse "resets in 3h 32m" out of the refusal; Retry-After too.
  const minutes = Math.ceil(ms / 60_000)
  const span =
    minutes >= 60 ?
      `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${minutes}m`
  return new QuickError(
    429,
    `Amazon Quick usage limit reached; this account resets in ${span} (session window). Failing fast so another account can serve the request.`,
    { "Retry-After": String(minutes * 60) },
  )
}

function sessionKeyOf(ctx: RequestExecutionContext | undefined) {
  for (const name of SESSION_HEADERS) {
    const value = ctx?.c?.req.header(name) ?? ctx?.forwardedHeaders?.[name]
    if (value?.trim()) return value.trim().slice(0, 128)
  }
  return undefined
}

/** Upload this turn's large images into the thread; failures are counted. */
async function uploadImages(
  session: QuickSession,
  images: QuickImages,
  threadId: string,
  signal?: AbortSignal,
): Promise<{ entries: Array<Record<string, unknown>>; failed: number }> {
  const results = await Promise.allSettled(
    images.toUpload.map((image) =>
      uploadQuickAttachment({
        session,
        bytes: Buffer.from(image.data, "base64"),
        mimeType: image.mimeType,
        name: image.name,
        type: "image",
        threadId,
        signal,
      }),
    ),
  )
  if (signal?.aborted) throw signal.reason
  return {
    entries: results.flatMap((r) =>
      r.status === "fulfilled" ? [r.value] : [],
    ),
    failed: results.filter((r) => r.status === "rejected").length,
  }
}

interface TurnInput {
  connection: ProviderConnection
  credential: ApiCredential
  session: QuickSession
  payload: ChatCompletionsPayload
  model: string
  signal?: AbortSignal
  ctx?: RequestExecutionContext
}

const turnEvents = (
  input: TurnInput,
  threadId: string,
  message: Record<string, unknown>,
  signal = input.signal,
) =>
  runQuickTurn({
    wsHost: input.session.wsHost,
    token: input.session.token,
    actorArn: input.session.actorArn,
    outpostId: input.session.outpostId,
    threadId,
    message,
    proxyUrl: input.session.proxyUrl,
    signal,
  })

/** Claude Code's permission reviewer: one buffered, tool-free review turn. */
async function reviewStream(
  input: TurnInput,
): Promise<AsyncIterable<CopilotStreamEvent>> {
  const base = quickTurnBase(input.payload, input.model)
  const plan = prepareReview(
    input.payload.messages,
    quickSystemText(input.payload),
    base,
  )
  const result = await runReview({
    plan,
    scope: `${input.connection.id}:${input.credential.id}`,
    base,
    run: (threadId, message, signal) =>
      turnEvents(input, threadId, message, signal),
    signal: input.signal,
  })
  async function* events(): AsyncGenerator<QuickEvent> {
    for (const usage of result.usage)
      yield { type: "turn_usage", payload: usage }
    yield { type: "text_delta", payload: { delta: result.text } }
  }
  return quickChunks(events(), { model: input.model, tools: [] })
}

/**
 * One chat turn. Quick keeps history per thread server-side: a request
 * that continues a conversation this account answered resumes that thread
 * with only the new messages; anything else starts a fresh thread.
 */
async function chatStream(
  input: TurnInput,
  streaming: boolean,
): Promise<AsyncIterable<CopilotStreamEvent>> {
  const { connection, credential, payload, model, signal } = input
  const tools: Array<QuickClientTool> =
    payload.tool_choice === "none" ?
      []
    : (payload.tools ?? []).map((tool) => ({
        name: tool.function.name,
        parameters: tool.function.parameters,
      }))
  const convo = conversationOf(payload.messages)
  const scope = threadScope({
    connectionId: connection.id,
    credentialId: credential.id,
    mode: quickMode(model),
    systemText: quickSystemText(payload),
  })
  const hashes = chainHashes(scope, convo)
  const sessionKey = sessionKeyOf(input.ctx)
  const reuse = quickThreads.takeReuse(scope, hashes, convo, sessionKey)
  const lastAssistant = convo.findLastIndex((m) => m.role === "assistant")
  const images = pickQuickImages(
    reuse ? reuse.delta : convo.slice(lastAssistant + 1),
  )

  let recorded = false
  const start = async (
    threadId: string,
    resumed?: { entry: QuickThreadEntry; delta: Array<Message> },
  ) => {
    const uploaded = await uploadImages(input.session, images, threadId, signal)
    const { message, clips } = buildQuickMessage(payload, model, {
      delta: resumed?.delta,
      entry: resumed?.entry,
      attachments: [...images.inline, ...uploaded.entries],
      undelivered: images.skipped + uploaded.failed,
    })
    // Each truncation category is announced once per thread.
    const noted = new Set(resumed?.entry.notedClips ?? [])
    const fresh = clips.filter((clip) => !noted.has(clip))
    return quickChunks(turnEvents(input, threadId, message), {
      model,
      tools,
      endNote: fresh.length ? clipNote(fresh) : undefined,
      onComplete(result) {
        recorded = true
        const { key, anchors } = threadRecord(
          scope,
          convo,
          hashes[convo.length],
          result,
        )
        const entry: QuickThreadEntry = {
          threadId,
          ...anchors,
          ...(result.salvageCalls && { salvageCalls: result.salvageCalls }),
          ...(result.droppedCall && { droppedCall: result.droppedCall }),
          ...(result.argErrors && { argErrors: result.argErrors }),
          ...((noted.size || fresh.length) && {
            notedClips: [...noted, ...fresh],
          }),
        }
        quickThreads.set(key, entry)
        // Rewritten every turn, so the fallback survives client rewrites.
        if (sessionKey)
          quickThreads.set(sessionEntryKey(scope, sessionKey), {
            ...entry,
            callIds: result.calls.map((call) => call.id),
          })
      },
    })
  }
  const waitMs = streaming ? HEADER_WAIT_MS : undefined

  if (!reuse) return primed(await start(randomUUID()), waitMs)
  // A turn that fails or is cancelled after it started leaves the thread as
  // it was: put it back. A failure before any output is decided below.
  let started = false
  const putBack = () => {
    if (started && !recorded) quickThreads.restore(reuse.taken)
  }
  try {
    const stream = await primed(
      guarded(await start(reuse.entry.threadId, reuse), putBack),
      waitMs,
    )
    started = true
    return stream
  } catch (error) {
    if (signal?.aborted || accountLevel(error)) {
      quickThreads.restore(reuse.taken)
      throw error
    }
    // The cached thread may be gone server-side: one fresh attempt with
    // the whole transcript. The dead thread is not put back.
    return primed(await start(randomUUID()), waitMs)
  }
}

async function serve(
  input: TurnInput,
  streaming: boolean,
): Promise<AsyncIterable<CopilotStreamEvent>> {
  const { payload } = input
  const offersTools =
    payload.tool_choice !== "none" && Boolean(payload.tools?.length)
  if (
    isPermissionReview(quickSystemText(payload), payload.messages, offersTools)
  )
    return reviewStream(input)
  return chatStream(input, streaming)
}

export const awsQuickNativeAdapter: ProtocolAdapter = {
  protocol: "aws-quick-native",
  async createChatCompletions({
    target,
    connection,
    credential,
    payload,
    signal,
    ctx,
  }) {
    const cooldown = await quickCooldownMs(connection)
    if (cooldown > 0) throw cooldownError(cooldown)
    const input: TurnInput = {
      connection,
      credential,
      session: await quickSession(connection, credential),
      payload,
      model:
        (
          quickMode(target.upstreamModelId) === "advanced"
          && advancedDowngrades.has(connection.id)
        ) ?
          "smart"
        : target.upstreamModelId,
      signal,
      ctx,
    }
    const streaming = Boolean(payload.stream || ctx?.preferStreamingResponse)
    const noteQuota = (error: unknown) => {
      if (statusOf(error) === 429) markQuickExhausted(connection)
    }
    let stream: AsyncIterable<CopilotStreamEvent>
    try {
      stream = await serve(input, streaming)
    } catch (error) {
      if (
        quickMode(input.model) !== "advanced"
        || signal?.aborted
        || !advancedUnsupported(error)
      ) {
        noteQuota(error)
        throw error
      }
      // advanced sits behind a plan entitlement: retry once as smart and
      // remember the downgrade for this account when smart works.
      try {
        stream = await serve({ ...input, model: "smart" }, streaming)
      } catch {
        throw error
      }
      advancedDowngrades.add(connection.id)
    }
    // A usage limit mid-stream marks the account like an early one does.
    stream = guarded(stream, noteQuota)
    const model = target.upstreamModelId
    if (streaming) return { credentialId: credential.id, response: stream }
    return {
      credentialId: credential.id,
      response: await aggregateSseToResponse(stream, model),
    }
  },
}
