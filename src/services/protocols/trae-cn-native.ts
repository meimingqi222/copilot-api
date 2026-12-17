/**
 * Trae Native Protocol Adapter（CN 与 Global 共用，按 connection 选站点）。
 *
 * 聊天走 Trae 的 IDE agent 私有 SSE 端点（按账号的模型 host：消费网关 /
 * 企业 console / Global 的 US/SG 部署）：
 *
 *   POST /api/agent/v3/llm_utils_chat   永远 text/event-stream 应答
 *
 * 鉴权用 Cloud-IDE-JWT + IDE 指纹头（services/trae-cn/client.ts）。
 * OpenAI chat 请求先翻成 Trae 的消息形状和原生工具历史，SSE 事件翻回 OpenAI
 * chunk。一个「chat function」不是全模型：先试列出过该模型的 function、再试
 * 上次成功的，code 4001/4023/1005 轮换下一个。Max 变体按 base config + __max
 * model 请求；session_id 按会话稳定（request_id 每请求一新）。企业 console
 * 拒收 chat（4245）时标记并回退消费网关再试一次。
 */

import { HTTPError, UpstreamModelUnavailableError } from "~/lib/error"
import { recordModelCooldown } from "~/lib/model-cooldown"
import { serializeUpstreamBody } from "~/lib/upstream-performance"
import { extractSessionIds } from "~/lib/routing/session-extract"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { oauthFetch } from "~/services/oauth/fetch"
import {
  markTraeCnConsoleRefused,
  traeCnAccount,
  traeCnConsoleRefuses,
  traeCnErrorOf,
  traeCnLapsed,
  traeCnProxyUrl,
  traeCnQuotaError,
  traeCnWrongFunction,
} from "~/services/oauth/trae-cn"
import {
  traeCnChain,
  traeCnChatBody,
  traeCnCollect,
  traeCnFirstParts,
  traeCnFunctionOrder,
  traeCnIdeHeaders,
  traeCnLongContextModel,
  traeCnModelCapabilities,
  traeCnNoteFunction,
  traeCnParts,
  traeCnSse,
  traeCnStreamEvents,
  type TraeChatPart,
} from "~/services/trae-cn/client"
import {
  invalidateTraeCnRead,
  readTraeCnModels,
} from "~/services/trae-cn/discovery"
import { traeConversationId } from "~/services/trae-cn/session"
import { traeCnChatDevice, type TraeSite } from "~/services/trae-cn/sites"
import {
  TraeQuietError,
  traeAskTries,
  traeAskWait,
  traeGatewayFailed,
  traePause,
  traeStreamHeadMs,
  traeUntil,
} from "~/services/trae-cn/transport"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/services/protocols/chat/types"

import type { AdapterParams, ProtocolAdapter } from "./types"

const TRAE_REFUSED_CODES: ReadonlyArray<string | number> = [4011, "4011"]
const TRAE_REFUSED_LONG_MS = 30 * 60_000
const TRAE_REFUSED_REST_S = 30 * 60

// 连接 id → 已用派生设备成功应答过 chat（之后直接用派生设备）。
const traeCnShapedDevices = new Set<string>()
// 连接 id → 派生设备被回 1001（登出码），不再尝试派生设备。
const traeCnShapeRejected = new Set<string>()
// 连接 id → 最近一次 chat 请求开始时间 / 连续 4011 拒绝区间（0.2.72）。
const traeCnAskedAt = new Map<string, number>()
const traeCnRefusalRuns = new Map<string, { since: number; idle: number }>()

export function __resetTraeCnNativeStateForTest(): void {
  traeCnShapedDevices.clear()
  traeCnShapeRejected.clear()
  traeCnAskedAt.clear()
  traeCnRefusalRuns.clear()
}

function traeSpan(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 120) return `${m} minutes`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`
}

/** Trae CN 连续 30 分钟只回 4011 时的长拒绝文案与 Retry-After（0.2.72）。 */
function traeRefusedLong(
  site: TraeSite,
  message: string,
  run: { since: number; idle: number },
  now: number,
): HTTPError {
  const since = now - run.since
  const saw =
    since >= TRAE_REFUSED_LONG_MS ?
      `every request from this account for ${traeSpan(since)} was answered`
    : `this account's first request in ${traeSpan(run.idle)}, and every one since, was answered`
  const text =
    `${site.realm}: ${saw} 4011 ("${message}"), so this isn't a short rate limit and waiting a few minutes won't clear it. `
    + `Others who met it found Trae's own app still worked on the same account, and that signing in again didn't help (plugins#2409): `
    + `Trae CN may be refusing this account's requests from outside its app. Use the account in Trae's app, or another account, meanwhile.`
  const body = JSON.stringify({
    error: { message: text, type: "rate_limit_error", code: null },
  })
  return new HTTPError(
    text,
    new Response(body, {
      status: 429,
      headers: {
        "content-type": "application/json",
        "Retry-After": String(TRAE_REFUSED_REST_S),
      },
    }),
    body,
  )
}

function traeRefusedFailure(f: {
  connectionId: string
  site: TraeSite
  code: string | number
  message: string
  body: string
  askedFrom: number
  askedBefore: number | undefined
}): HTTPError {
  const { connectionId, site, code, message, body, askedFrom, askedBefore } = f
  const now = Date.now()
  let run = traeCnRefusalRuns.get(connectionId)
  if (!run) {
    run = {
      since: askedFrom,
      idle: askedBefore == null ? 0 : askedFrom - askedBefore,
    }
    traeCnRefusalRuns.set(connectionId, run)
  }
  const text = message || "rate limited"
  if (
    now - run.since >= TRAE_REFUSED_LONG_MS
    || run.idle >= TRAE_REFUSED_LONG_MS
  )
    return traeRefusedLong(site, text, run, now)
  return traeCnFailure(429, code, `${text} (code ${code})`, site, body)
}

function traeCnFailure(
  status: number,
  code: unknown,
  message: string,
  site: TraeSite,
  body = "",
): HTTPError {
  if (status === 401 || traeCnLapsed(code, message, site)) {
    return new HTTPError(
      `${site.realm}'s sign-in has expired (${message || "not signed in"}); sign in again`,
      new Response(body || null, { status: 401 }),
      body,
    )
  }
  if (status === 429 || traeCnQuotaError(code, message, site)) {
    return new HTTPError(
      `${site.realm}: ${message || "quota exhausted"}`,
      new Response(body || null, { status: 429 }),
      body,
    )
  }
  return new HTTPError(
    `${site.realm}: ${message || `upstream failed (HTTP ${status})`}${
      code ? ` (code ${code})` : ""
    }`,
    new Response(body || null, { status: status >= 400 ? status : 502 }),
    body,
  )
}

type TraeAskResult =
  | { res: Response; opened: false }
  | {
      res: Response
      opened: true
      it: AsyncIterator<TraeChatPart>
      held: Array<TraeChatPart>
      done: boolean
    }

/**
 * 一次 llm_utils_chat 请求（magpie 0.2.74）：502/503/504 或首包前静默重试，
 * 最多 traeAskTries 次；打开流后把首包（含 usage）读完再返回，首包静默只重试
 * 一次请求，已经开始输出后的静默不重放。
 */
async function askTraeChat(args: {
  url: string
  headers: Record<string, string>
  body: string
  signal?: AbortSignal
  proxyUrl?: string
  tools: ReadonlyArray<unknown>
  maxTokens: number
}): Promise<TraeAskResult> {
  const tries = traeAskTries()
  const fetchOptions = args.proxyUrl ? { proxyUrl: args.proxyUrl } : undefined
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= tries
    const began = traeUntil(args.signal, traeStreamHeadMs(), "head")
    let res: Response
    try {
      res = await oauthFetch(
        args.url,
        {
          method: "POST",
          headers: args.headers,
          body: args.body,
          signal: began.signal,
        },
        fetchOptions,
      )
    } catch (error) {
      const why = began.reason() ?? error
      began.dispose()
      if (args.signal?.aborted || last) throw why
      await traePause(args.signal, traeAskWait(attempt))
      continue
    }
    if (traeGatewayFailed(res.status) && !last) {
      began.dispose()
      if (res.body) void res.body.cancel().catch(() => {})
      await traePause(args.signal, traeAskWait(attempt))
      continue
    }
    if (!res.ok) {
      began.done()
      return { res, opened: false }
    }
    const contentType = res.headers.get("content-type") ?? ""
    if (!contentType.includes("event-stream") || !res.body) {
      began.done()
      return { res, opened: false }
    }
    // 响应头已到，首包等待交给 traeTimedStream；这里只保留调用方取消链路。
    began.done()
    const it = traeCnParts(traeCnSse(res.body), args.tools, args.maxTokens)[
      Symbol.asyncIterator
    ]()
    try {
      const { held, done } = await traeCnFirstParts(it)
      return { res, opened: true, it, held, done }
    } catch (error) {
      began.dispose()
      const retry =
        error instanceof TraeQuietError
        && error.phase === "head"
        && !args.signal?.aborted
        && !last
      try {
        await it.return?.()
      } catch {
        // Preserve the stream error while releasing the body best-effort.
      }
      try {
        await res.body.cancel()
      } catch {
        // The reader may have already cancelled the body on timeout.
      }
      if (!retry) throw error
      await traePause(args.signal, traeAskWait(attempt))
    }
  }
}

async function prepareTraeCnChat({
  target,
  connection,
  credential,
  payload,
  signal,
  ctx,
}: AdapterParams<ChatCompletionsPayload>) {
  // 超过 dev 窗口的长请求自动换成该模型的 Max 变体。
  const upstreamModel = await traeCnLongContextModel(
    target.upstreamModelId,
    payload,
    connection.models,
  )
  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  const account = traeCnAccount(connection, token)
  const site = account.site
  if (!account.token) {
    throw traeCnFailure(401, "", "not signed in", site)
  }
  const proxyUrl = traeCnProxyUrl(connection)

  const isMax = upstreamModel.endsWith("-max")
  let order = traeCnFunctionOrder(
    connection.id,
    upstreamModel,
    site,
    connection.models,
  )
  const maxInfo = order.find((o) => o.max)?.max
  const base =
    maxInfo?.base ?? (isMax ? upstreamModel.slice(0, -4) : upstreamModel)
  const wantsEffort = Boolean(
    payload.reasoning_effort ?? payload.reasoning?.effort,
  )
  // 按账号发现的能力：看不见图的模型别收到图片，档位翻成 Trae 的叫法。
  let capabilities = traeCnModelCapabilities(
    connection.models,
    base,
    connection.id,
  )
  // 按需读列表（5 分钟缓存、共享在途）：Max 尚未登记，或请求带档位而该
  // 模型还没有档位信息。读失败/不含该模型也只付一次，chat 无需列表即可应答。
  if (
    (isMax && !maxInfo)
    || (wantsEffort && !capabilities.reasoningLevels?.length)
  ) {
    await readTraeCnModels(connection)
    signal?.throwIfAborted()
    order = traeCnFunctionOrder(
      connection.id,
      upstreamModel,
      site,
      connection.models,
    )
    capabilities = traeCnModelCapabilities(
      connection.models,
      base,
      connection.id,
    )
  }
  const explicitSession =
    ctx?.executionSessionId
    || extractSessionIds({
      headers: ctx?.forwardedHeaders,
      // Only explicit identifiers here; retain Trae's first-user fallback below.
      payload: { ...payload, messages: [] },
    }).primaryId
  const session = traeConversationId(
    payload,
    explicitSession,
    account.uid || connection.id,
  )

  const askedFrom = Date.now()
  const askedBefore = traeCnAskedAt.get(connection.id)
  traeCnAskedAt.set(connection.id, askedFrom)
  return {
    upstreamModel,
    token,
    account,
    site,
    proxyUrl,
    order,
    capabilities,
    session,
    askedFrom,
    askedBefore,
  }
}

export const traeCnNativeAdapter: ProtocolAdapter = {
  protocol: "trae-cn-native",

  async createChatCompletions(params) {
    const { target, connection, credential, payload, signal } = params
    const prep = await prepareTraeCnChat(params)
    const {
      upstreamModel,
      token,
      site,
      proxyUrl,
      order,
      capabilities,
      session,
      askedFrom,
      askedBefore,
    } = prep
    let { account } = prep

    let last: HTTPError | undefined
    let lastCode: string | number | undefined
    let lastMessage = ""
    let lastBody = ""
    const fail = (
      status: number,
      code: unknown,
      message: string,
      body = "",
    ): HTTPError => {
      last = traeCnFailure(status, code, message, site, body)
      lastCode =
        typeof code === "string" || typeof code === "number" ? code : undefined
      lastMessage = message
      lastBody = body
      return last
    }
    const is4011 = (code: unknown) =>
      code !== undefined && TRAE_REFUSED_CODES.includes(code as string | number)
    // 带 plan 的 1005：模型不在此账号套餐里。后续 function 回的 4001 不覆盖它。
    let planRefusal:
      | { code: string | number; plan: number | string }
      | undefined
    const notePlan = (code: string | number, plan?: number | string | null) => {
      if (plan != null) planRefusal = { code, plan }
    }
    // 企业 seat 在 console 上 chat；console 拒收（4245）则回退消费网关一次。
    for (let round = 0; round < 2; round++) {
      const host = account.apiHost
      const onConsole = host === site.hosts.console && host !== site.hosts.api
      let refused = false
      fns: for (const { fn, modelName, most, max } of order) {
        const sent = traeCnChatBody(payload, fn, upstreamModel, modelName, {
          ...capabilities,
          max,
          most,
          session,
        })
        // 存储设备是旧形状（16/32 或更早的 19/32）时，4011 后用派生的
        // 15 位/64 hex 设备重试一次；成功过就一直用它（magpie 0.2.73）。
        const altDevice = traeCnChatDevice(account, site)
        let dev = traeCnShapedDevices.has(connection.id) ? altDevice : account
        let triedAlt = false
        let storedLast: HTTPError | undefined
        let storedCode: string | number | undefined
        let storedMessage = ""
        let storedBody = ""
        const flip = (code: unknown, lapsed: boolean): boolean => {
          if (site.id !== "trae-cn" || altDevice === account) return false
          if (
            !triedAlt
            && dev === account
            && is4011(code)
            && !traeCnShapeRejected.has(connection.id)
          ) {
            storedLast = last
            storedCode = lastCode
            storedMessage = lastMessage
            storedBody = lastBody
            dev = altDevice
            triedAlt = true
            return true
          }
          if (dev !== account && lapsed) {
            traeCnShapedDevices.delete(connection.id)
            traeCnShapeRejected.add(connection.id)
            if (storedLast) {
              last = storedLast
              lastCode = storedCode
              lastMessage = storedMessage
              lastBody = storedBody
            }
            return false
          }
          return false
        }
        device: for (;;) {
          const asked = await askTraeChat({
            url: `${host}/api/agent/v3/llm_utils_chat`,
            headers: traeCnIdeHeaders(
              dev,
              { Accept: "text/event-stream" },
              capabilities.askAs,
            ),
            body: serializeUpstreamBody(sent),
            signal,
            proxyUrl,
            tools: payload.tools ?? [],
            maxTokens: Number(sent.max_tokens) || 0,
          })
          const response = asked.res

          if (!response.ok) {
            const text = await response.text()
            const e = traeCnErrorOf(text)
            const message = e.message || text.trim().slice(0, 300)
            last = fail(response.status, e.code, message, text)
            notePlan(e.code, e.plan)
            if (onConsole && traeCnConsoleRefuses(e.code)) {
              refused = true
              break fns
            }
            // wrong-function 轮换不看 HTTP status（Trae 也可能把 4001/4023/1005
            // 挂在非 400 下），但 401/登出不换 function。
            if (response.status !== 401 && traeCnWrongFunction(e.code))
              continue fns
            if (
              flip(
                e.code,
                response.status === 401 || traeCnLapsed(e.code, message, site),
              )
            )
              continue device
            break fns
          }

          const contentType = response.headers.get("content-type") ?? ""
          if (!contentType.includes("event-stream")) {
            // 200 但不是流：业务错误裹着 200 回来。
            const text = await response.text()
            const e = traeCnErrorOf(text)
            last = fail(502, e.code, e.message, text)
            notePlan(e.code, e.plan)
            if (onConsole && traeCnConsoleRefuses(e.code)) {
              refused = true
              break fns
            }
            if (traeCnWrongFunction(e.code)) continue fns
            if (flip(e.code, traeCnLapsed(e.code, e.message, site)))
              continue device
            break fns
          }

          if (!asked.opened) {
            throw traeCnFailure(502, "", "Trae returned an empty stream", site)
          }
          const { it, held, done } = asked
          const err = held.find(
            (
              p,
            ): p is {
              error: string
              code?: string | number
              plan?: number | string | null
            } => "error" in p,
          )
          if (err) {
            await it.return?.()
            last = fail(502, err.code, err.error)
            notePlan(err.code ?? "", err.plan)
            if (onConsole && traeCnConsoleRefuses(err.code)) {
              refused = true
              break fns
            }
            if (traeCnWrongFunction(err.code)) continue fns
            if (flip(err.code, traeCnLapsed(err.code, err.error, site)))
              continue device
            break fns
          }

          const parts = traeCnChain(held, it)
          if (payload.stream) {
            if (dev !== account) traeCnShapedDevices.add(connection.id)
            traeCnNoteFunction(connection.id, fn)
            traeCnRefusalRuns.delete(connection.id)
            return {
              credentialId: credential.id,
              response: traeCnStreamEvents(parts, upstreamModel),
            }
          }
          void done // it 已读完时 chain 也只产出 held
          const body = (await traeCnCollect(
            parts,
            upstreamModel,
          )) as unknown as
            | ChatCompletionResponse
            | { error: { message?: string; code?: string | number } }
          const inBodyError =
            "error" in body && body.error ?
              (body.error as { message?: string; code?: string | number })
            : undefined
          if (inBodyError) {
            last = fail(
              502,
              inBodyError.code,
              String(inBodyError.message ?? "Trae returned an error"),
              JSON.stringify(inBodyError),
            )
            if (onConsole && traeCnConsoleRefuses(inBodyError.code)) {
              refused = true
              break fns
            }
            if (traeCnWrongFunction(inBodyError.code)) continue fns
            if (
              flip(
                inBodyError.code,
                traeCnLapsed(
                  inBodyError.code,
                  String(inBodyError.message ?? ""),
                  site,
                ),
              )
            )
              continue device
            break fns
          }
          if (dev !== account) traeCnShapedDevices.add(connection.id)
          traeCnNoteFunction(connection.id, fn)
          traeCnRefusalRuns.delete(connection.id)
          return {
            credentialId: credential.id,
            response: body as ChatCompletionResponse,
          }
        }
      }
      if (!refused) break
      await markTraeCnConsoleRefused(connection)
      invalidateTraeCnRead(connection.id)
      account = traeCnAccount(connection, token)
    }

    if (planRefusal && last?.response.status !== 401) {
      // 只歇这个模型：账号本身健康，别的模型照常可用（不是额度用完）。
      recordModelCooldown({
        connectionId: connection.id,
        credentialId: credential.id,
        model: target.upstreamModelId,
        untilMs: Date.now() + 30 * 60_000,
        reason: `trae ${planRefusal.code} plan ${planRefusal.plan}`,
      })
      throw new UpstreamModelUnavailableError(
        `${site.realm}: the model ${upstreamModel} is not available to this account's plan (code ${planRefusal.code}, plan ${planRefusal.plan})`,
        new Response(null, { status: 403 }),
        last?.responseBody ?? "",
      )
    }
    const error =
      last
      ?? traeCnFailure(
        502,
        "",
        "Trae served the model on no chat function",
        site,
      )
    if (
      site.id === "trae-cn"
      && lastCode !== undefined
      && is4011(lastCode)
      && error.response.status === 429
    ) {
      throw traeRefusedFailure({
        connectionId: connection.id,
        site,
        code: lastCode,
        message: lastMessage,
        body: lastBody,
        askedFrom,
        askedBefore,
      })
    }
    throw error
  },
}
