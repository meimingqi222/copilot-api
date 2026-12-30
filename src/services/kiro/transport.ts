import { createHash, randomUUID } from "node:crypto"

import { asRecord } from "~/lib/json-shape"
import {
  getConnectionProxyUrl,
  type ProviderConnection,
} from "~/lib/provider-connections"

import {
  KIRO_CHAT_TIMEOUT,
  KIRO_GAP_MS,
  KIRO_IDE_VERSION,
  KIRO_MACHINE_ID,
  KIRO_PACE,
  KIRO_TRIES,
  kiroIdeApp,
  kiroIdeSdkUa,
  kiroRuntimeUrl,
} from "./constants"
import { kiroSaidWait, kiroUsedUpSaid } from "./errors"
import { kiroFetch } from "./http"
import { kiroResponsesBody } from "./request"
import type { KiroAuthContext } from "./types"

const FEATURE_SALT = "kiro-feature-config-key-salt-3e9b1d7a"
const featureKey = (name: string): string =>
  createHash("sha256")
    .update(FEATURE_SALT + name)
    .digest("hex")
export const KIRO_CREATE_RESPONSE = featureKey("create_response_api")

const FEATURE_TTL = 15 * 60_000
const FEATURE_RETRY = 60_000
const FEATURE_TIMEOUT = 5000

interface FeatureEntry {
  token: string
  profile: string
  until: number
  config: Record<string, unknown>
  pending?: Promise<void>
}

const features = new Map<string, FeatureEntry>()

export function resetKiroFeatureCacheForTest(): void {
  features.clear()
}

export function kiroSdkHeaders(
  auth: KiroAuthContext,
  attempt = 1,
  invocation: string = randomUUID(),
): Record<string, string> {
  const machineId = auth.machineId ?? KIRO_MACHINE_ID
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    ...(auth.tokenType ? { tokentype: auth.tokenType } : {}),
    "amz-sdk-invocation-id": invocation,
    "amz-sdk-request": `attempt=${attempt}; max=${KIRO_TRIES}`,
    "x-amz-user-agent": `aws-sdk-js/1.0.0 ${kiroIdeApp(machineId)}`,
    "User-Agent": kiroIdeSdkUa(machineId),
    "x-amzn-kiro-client-attribution": "kiro-ide",
  }
  if (!auth.tokenType && auth.idc) headers.tokentype = "SSO_OIDC"
  return headers
}

export interface KiroSendParams {
  connection: ProviderConnection
  auth: KiroAuthContext
  body: string
  signal: AbortSignal | undefined
  attempt?: number
  invocation?: string
}

export function kiroSendKiro(params: KiroSendParams): Promise<Response> {
  const { connection, auth, body, signal, attempt = 1, invocation } = params
  return kiroFetch(
    `${kiroRuntimeUrl(auth.region)}/generateAssistantResponse`,
    {
      method: "POST",
      headers: {
        ...kiroSdkHeaders(auth, attempt, invocation),
        "x-amzn-kiro-attempt": `${attempt};max=${KIRO_TRIES}`,
        "x-amzn-codewhisperer-optout": "true",
        "x-amzn-kiro-agent-mode": "vibe",
        "Content-Type": "application/json",
        Accept: "application/vnd.amazon.eventstream",
      },
      body,
    },
    { signal, proxyUrl: getConnectionProxyUrl(connection) },
    KIRO_CHAT_TIMEOUT,
  )
}

const CR_REASONS: Record<string, string> = {
  context_length_exceeded: "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
  model_not_found: "INVALID_MODEL_ID",
  invalid_function_parameters: "TOOL_SCHEMA_INVALID",
  invalid_json: "REQUEST_BODY_INVALID_JSON",
  "kiro:model_requires_user_opt_in": "MODEL_REQUIRES_USER_OPT_IN",
  server_is_overloaded: "MODEL_TEMPORARILY_UNAVAILABLE",
  rate_limit_exceeded: "USER_REQUEST_RATE_EXCEEDED",
}

export function kiroCrReason(
  status: number,
  code: unknown,
): string | undefined {
  if (status === 413) return "CONTENT_LENGTH_EXCEEDS_THRESHOLD"
  if (typeof code !== "string" || !code) return undefined
  return (
    CR_REASONS[code]
    ?? (code.startsWith("kiro:") ? code.slice(5).toUpperCase() : code)
  )
}

export function kiroCrRefusal(status: number, text: string): string {
  const parsed = parseJsonObject(text)
  const error = asRecord(parsed.error) ?? {}
  const message =
    error.message
    ?? parsed.message
    ?? parsed.Message
    ?? (text.trim() || `CreateResponse HTTP ${status}`)
  const reason = kiroCrReason(status, error.code ?? parsed.reason)
  const out: Record<string, unknown> = {
    message,
    ...(reason ? { reason } : {}),
  }
  if (
    typeof parsed.retryAfterMilliseconds === "number"
    && Number.isFinite(parsed.retryAfterMilliseconds)
    && parsed.retryAfterMilliseconds >= 0
  ) {
    out.retryAfterMilliseconds = parsed.retryAfterMilliseconds
  }
  return JSON.stringify(out)
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(text)) ?? {}
  } catch {
    return {}
  }
}

export async function kiroReadFeatures(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({
    origin: "AI_EDITOR",
    version: KIRO_IDE_VERSION,
  })
  const headers: Record<string, string> = {
    ...kiroSdkHeaders(auth, 1),
    "amz-sdk-request": "attempt=1; max=1",
    Accept: "application/json",
  }
  if (auth.profile) headers["x-amzn-kiro-profile-arn"] = auth.profile
  const response = await kiroFetch(
    `${kiroRuntimeUrl(auth.region)}/featureConfiguration?${query}`,
    { headers },
    { signal, proxyUrl: getConnectionProxyUrl(connection) },
    FEATURE_TIMEOUT,
  )
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`featureConfiguration ${response.status}`)
  }
  const parsed = asRecord(await response.json())
  const configuration = asRecord(parsed?.configuration)
  return configuration ?? {}
}

async function featuresOf(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const who = auth.key || auth.profile || auth.token
  let entry = features.get(who)
  if (!entry || entry.token !== auth.token || entry.profile !== auth.profile) {
    entry = { token: auth.token, profile: auth.profile, until: 0, config: {} }
    features.set(who, entry)
  }
  if (Date.now() < entry.until) return entry.config
  if (!entry.pending) {
    const current = entry
    current.pending = kiroReadFeatures(connection, auth, signal)
      .then((config) => {
        current.config = config
        current.until = Date.now() + FEATURE_TTL
      })
      .catch(() => {
        current.until = Date.now() + FEATURE_RETRY
      })
      .finally(() => {
        current.pending = undefined
      })
  }
  await entry.pending
  return entry.config
}

export async function kiroCreateResponseFor(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  signal?: AbortSignal,
): Promise<boolean> {
  const config = await featuresOf(connection, auth, signal)
  return config[KIRO_CREATE_RESPONSE] === "create_response"
}

async function sendResponses(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  body: string,
  signal: AbortSignal | undefined,
  attempt = 1,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${auth.token}`,
    "x-amzn-kiro-origin": "AI_EDITOR",
    "x-amzn-codewhisperer-optout": "true",
    "User-Agent": kiroIdeApp(auth.machineId ?? KIRO_MACHINE_ID),
    "x-amzn-kiro-attempt": `${attempt};max=${KIRO_TRIES}`,
  }
  if (auth.profile) headers["x-amzn-kiro-profile"] = auth.profile
  const kind = auth.tokenType || (auth.idc ? "SSO_OIDC" : "")
  if (kind) headers.TokenType = kind
  const response = await kiroFetch(
    `${kiroRuntimeUrl(auth.region)}/v1/responses`,
    { method: "POST", headers, body },
    { signal, proxyUrl: getConnectionProxyUrl(connection) },
    KIRO_CHAT_TIMEOUT,
  )
  if (!response.ok) {
    const text = (await response.text()).slice(0, 1 << 20)
    return new Response(kiroCrRefusal(response.status, text), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
  return response
}

const THROTTLES = new Set([
  "USER_REQUEST_RATE_EXCEEDED",
  "CREDIT_CONSUMPTION_RATE_EXCEEDED",
  "SERVICE_REQUEST_RATE_EXCEEDED",
])

function throttleSaid(text: string): boolean {
  let parsed: Record<string, unknown> = {}
  try {
    parsed = asRecord(JSON.parse(text)) ?? {}
  } catch {
    // not JSON
  }
  if (parsed.reason) return THROTTLES.has(String(parsed.reason))
  return (
    !kiroUsedUpSaid(text)
    && !/INSUFFICIENT_MODEL_CAPACITY/.test(text)
    && /too many requests|throttl/i.test(text)
  )
}

function abortedError(): Error {
  return Object.assign(new Error("the request was cancelled"), {
    name: "AbortError",
  })
}

export function kiroSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(timer)
      reject(abortedError())
    }
    signal?.addEventListener("abort", stop, { once: true })
  })
}

const paceOf = (n: number): number =>
  Math.min(KIRO_PACE.max, KIRO_PACE.base * 2 ** (n - 1))
  * (1 - KIRO_PACE.jitter + Math.random() * 2 * KIRO_PACE.jitter)

const lastSent = new Map<string, number>()

export function resetKiroPacingForTest(): void {
  lastSent.clear()
}

function kiroGapMs(): number {
  const raw = process.env.KIRO_MIN_INTERVAL_MS
  if (raw === undefined || raw === "") return KIRO_GAP_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : KIRO_GAP_MS
}

/**
 * Keep one account's request starts at least KIRO_GAP_MS apart. Concurrent
 * callers reserve slots in order; the first request never waits.
 */
export async function kiroWaitTurn(
  key: string,
  signal?: AbortSignal,
): Promise<void> {
  const gap = kiroGapMs()
  if (gap <= 0) return
  const now = Date.now()
  const prev = lastSent.get(key)
  if (prev === undefined || prev + gap <= now) {
    lastSent.set(key, now)
    return
  }
  const jittered =
    gap * (1 - KIRO_PACE.jitter + Math.random() * 2 * KIRO_PACE.jitter)
  const slot = Math.max(prev + jittered, now)
  lastSent.set(key, slot)
  if (slot > now) await kiroSleep(slot - now, signal)
}

export interface KiroPacedResult {
  res: Response
  sse: boolean
}

/** Send a chat call as the Kiro IDE does, riding out short throttles. */
export async function kiroPaced(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  body: string,
  signal?: AbortSignal,
): Promise<KiroPacedResult> {
  const invocation = randomUUID()
  const sse = await kiroCreateResponseFor(connection, auth, signal)
  const sent = sse ? JSON.stringify(kiroResponsesBody(JSON.parse(body))) : body
  for (let n = 1; ; n++) {
    await kiroWaitTurn(connection.id, signal)
    const res =
      sse ?
        await sendResponses(connection, auth, sent, signal, n)
      : await kiroSendKiro({
          connection,
          auth,
          body: sent,
          signal,
          attempt: n,
          invocation,
        })
    if (res.status !== 429 || n >= KIRO_TRIES) return { res, sse }
    const text = (await res.text()).slice(0, 1 << 20)
    const again = (): Response =>
      new Response(text, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    if (!throttleSaid(text)) return { res: again(), sse }
    const said = kiroSaidWait(res.headers, text)
    if (said !== undefined && said > KIRO_PACE.max) {
      return { res: again(), sse }
    }
    await kiroSleep(said ?? paceOf(n), signal)
  }
}
