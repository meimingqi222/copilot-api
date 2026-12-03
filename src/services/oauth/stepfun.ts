/**
 * StepCode (StepFun Step Plan) 登录、账号会话与区域约定。
 *
 * StepCode 桌面端把两套凭证分开存：
 *
 * - `auth.json`：`step_plan` 的 OAuth 凭证，`access` 是 Step Plan 的
 *   **推理 API key**（直接作 `Authorization: Bearer`，不轮换）。
 * - `step-login.json`：网页会话（accessToken / refreshToken / device_id /
 *   app_id），只用于 Dashboard 的账号功能（活动额度、套餐用量、余额）。
 *
 * 两者都从同一个浏览器登录流程拿到：
 *
 *   POST {platform}/api/stdhttp/v1/cli-login/init
 *        Authorization: Bearer <一次性 pollToken>
 *        { profile, origin, client: { name, version, platform } }
 *   → { flow_id, poll_interval_sec, expires_at }
 *   浏览器打开 {platform}/cli-login-remote?flow_id=<flow_id> 并登录
 *   GET  {platform}/api/stdhttp/v1/cli-login/poll/<flow_id>
 *   → { state: "ready", uid, credential: { api_key, login: { access_token,
 *       refresh_token, device_id, app_id, expires_in } } }
 *
 * 国内版与国际版的平台域名、模型域名都不同，凭证互不通用，必须在登录前
 * 选好：
 *
 *   cn      platform.stepfun.com + api.stepfun.com/step_plan/v1
 *   global  platform.stepfun.ai  + api.stepfun.ai/step_plan/v1
 *
 * 活动额度接口把两份 token 拼成 `accessToken...refreshToken`（三个点）放在
 * `Oasis-Token` 头和同名 cookie 上；账号会话的 accessToken 只有 30 分钟，
 * 过期用 `/passport/.../RefreshToken` 续期。
 */

import { randomBytes } from "node:crypto"

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  getConnectionProxyUrl,
  getConnectionSettings,
  getCredentialContextNumber,
  getCredentialContextString,
  setConnectionAuthStatus,
  setConnectionCredentialExtra,
  setConnectionSetting,
  setCredentialContextField,
} from "~/lib/provider-connections"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"

import { applyOAuthBundleToCredential } from "./apply-bundle"
import { oauthFetch, type OAuthFetchOptions } from "./fetch"

export type StepfunRegion = "cn" | "global"

const STEPFUN_DEFAULT_REGION: StepfunRegion = "cn"

interface StepfunRegionConfig {
  /** OAuth / Dashboard 平台域名。 */
  platform: string
  /** Step Plan 的 OpenAI 兼容 baseUrl。 */
  api: string
  /** StepCode 的浏览器登录 profile。 */
  profile: string
}

const STEPFUN_REGIONS: Record<StepfunRegion, StepfunRegionConfig> = {
  cn: {
    platform: "https://platform.stepfun.com",
    api: "https://api.stepfun.com/step_plan/v1",
    profile: "step_plan",
  },
  global: {
    platform: "https://platform.stepfun.ai",
    api: "https://api.stepfun.ai/step_plan/v1",
    profile: "step_plan_oversea",
  },
}

const REGION_ALIASES: Record<string, StepfunRegion> = {
  cn: "cn",
  com: "cn",
  china: "cn",
  mainland: "cn",
  stepfun: "cn",
  global: "global",
  ai: "global",
  intl: "global",
  international: "global",
  oversea: "global",
  overseas: "global",
}

/** 把 region 的各种写法归一到 cn / global；认不出来时按国内版处理。 */
export function normalizeStepfunRegion(value: unknown): StepfunRegion {
  const key = String(value ?? "")
    .trim()
    .toLowerCase()
  return REGION_ALIASES[key] ?? STEPFUN_DEFAULT_REGION
}

function stepfunRegionFromHost(value: unknown): StepfunRegion | undefined {
  const text = String(value ?? "")
    .trim()
    .toLowerCase()
  if (text.includes("stepfun.ai")) return "global"
  if (text.includes("stepfun.com")) return "cn"
  return undefined
}

/**
 * 解析 connection 所属区域：credential.context.region（签发凭证的区域）→
 * settings.region → baseUrl 反查 → 国内版。
 */
export function resolveStepfunRegion(
  connection: ProviderConnection,
): StepfunRegion {
  const fromContext = getCredentialContextString(connection, "region")
  if (fromContext) return normalizeStepfunRegion(fromContext)
  const fromSettings = getConnectionSettings(connection)?.region
  if (typeof fromSettings === "string" && fromSettings.trim()) {
    return normalizeStepfunRegion(fromSettings)
  }
  return stepfunRegionFromHost(connection.baseUrl) ?? STEPFUN_DEFAULT_REGION
}

function stepfunPlatformUrl(region: StepfunRegion): string {
  return STEPFUN_REGIONS[region].platform
}

export function stepfunApiBaseUrl(region: StepfunRegion): string {
  return STEPFUN_REGIONS[region].api
}

/**
 * 实际请求 Step Plan 用的 baseUrl。
 *
 * 导入的账号可能带着旧区域或默认（国内）baseUrl，但 context.region 才是
 * 签发凭证的区域；StepFun 的两个域名不能混用。自定义成非 StepFun 域名时
 * 保留用户的 baseUrl。
 */
export function stepfunEffectiveBaseUrl(
  connection: ProviderConnection,
): string {
  const region = resolveStepfunRegion(connection)
  const base = connection.baseUrl?.trim()
  if (!base) return stepfunApiBaseUrl(region)
  try {
    const host = new URL(base).hostname.toLowerCase()
    if (host.endsWith("stepfun.com") || host.endsWith("stepfun.ai")) {
      return stepfunApiBaseUrl(region)
    }
    return base
  } catch {
    return stepfunApiBaseUrl(region)
  }
}

// ── 登录流程 ────────────────────────────────────────────────────

const CLI_LOGIN_PREFIX = "/api/stdhttp/v1/cli-login"
const CLI_LOGIN_AUTHORIZE_PATH = "/cli-login-remote"
const LOGIN_REQUEST_TIMEOUT_MS = 15_000
const LOGIN_RESPONSE_LIMIT_BYTES = 64 * 1024
const LOGIN_POLL_MIN_INTERVAL_MS = 1_000
const LOGIN_POLL_MAX_INTERVAL_MS = 60_000
const FLOW_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u
/** StepCode 桌面端 1.0.2 的客户端自述；服务端按它下发登录配置。 */
export const STEPFUN_CLIENT_VERSION = "1.0.2"
const STEPFUN_CLIENT_NAME = "stepcode"

class StepfunLoginError extends Error {
  readonly retryable: boolean
  readonly httpStatus?: number

  constructor(
    message: string,
    options: { retryable: boolean; httpStatus?: number; cause?: unknown } = {
      retryable: false,
    },
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = "StepfunLoginError"
    this.retryable = options.retryable
    this.httpStatus = options.httpStatus
  }
}

interface StepfunLoginInit {
  region: StepfunRegion
  flowId: string
  pollToken: string
  authorizeUrl: string
  pollIntervalSec: number
  expiresAtMs: number
}

export interface StepfunLoginSession {
  accessToken: string
  refreshToken: string
  deviceId: string
  appId: string
  /** 毫秒时间戳；缺失时按“需要刷新”处理。 */
  sessionExpiresAt?: number
}

interface StepfunOAuthBundle {
  region: StepfunRegion
  apiKey: string
  uid?: string
  session?: StepfunLoginSession
  loginError?: string
}

function loginClient(): Record<string, string> {
  return {
    name: STEPFUN_CLIENT_NAME,
    version: STEPFUN_CLIENT_VERSION,
    platform: `${process.platform}-${process.arch}`,
  }
}

function loginTimeout(signal: AbortSignal | undefined) {
  const timeout = AbortSignal.timeout(LOGIN_REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readLoginJson(
  response: Response,
  phase: string,
): Promise<Record<string, unknown>> {
  const text = await response.text().catch((cause: unknown) => {
    throw new StepfunLoginError(
      `StepCode login ${phase} response was unreadable`,
      {
        retryable: true,
        cause,
      },
    )
  })
  if (text.length > LOGIN_RESPONSE_LIMIT_BYTES) {
    throw new StepfunLoginError(
      `StepCode login ${phase} response was too large`,
      { retryable: false },
    )
  }
  let parsed: unknown
  try {
    parsed = text.trim() ? JSON.parse(text) : undefined
  } catch (cause) {
    if (response.ok) {
      throw new StepfunLoginError(
        `StepCode login ${phase} response was not valid JSON`,
        { retryable: false, cause },
      )
    }
    parsed = undefined
  }
  const payload = asRecord(parsed)
  if (!response.ok) {
    throw new StepfunLoginError(
      `StepCode login request failed (HTTP ${response.status})${loginDescription(payload)}`,
      {
        retryable:
          response.status === 408
          || response.status === 429
          || response.status >= 500,
        httpStatus: response.status,
      },
    )
  }
  if (!payload) {
    throw new StepfunLoginError(
      `StepCode login ${phase} response was not a JSON object`,
      { retryable: false },
    )
  }
  if (payload.status !== undefined && payload.status !== 0) {
    throw new StepfunLoginError(
      `StepCode login was rejected${loginDescription(payload)}`,
      { retryable: false, httpStatus: response.status },
    )
  }
  return payload
}

function loginDescription(
  payload: Record<string, unknown> | undefined,
): string {
  const desc = asTrimmedString(payload?.desc)
  return desc ? `: ${desc.slice(0, 240)}` : ""
}

async function loginRequest(
  url: string,
  init: { method: "GET" | "POST"; pollToken: string; body?: unknown },
  options: OAuthFetchOptions | undefined,
  phase: string,
): Promise<Record<string, unknown>> {
  const response = await oauthFetch(
    url,
    {
      method: init.method,
      redirect: "error",
      credentials: "omit",
      signal: loginTimeout(options?.signal),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${init.pollToken}`,
        ...(init.body === undefined ?
          {}
        : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
    options,
  )
  return readLoginJson(response, phase)
}

/** 第 1 步：换 flow_id 和浏览器授权地址。 */
export async function startStepfunLogin(
  region: StepfunRegion,
  options: OAuthFetchOptions = {},
): Promise<StepfunLoginInit> {
  const platform = stepfunPlatformUrl(region)
  const pollToken = randomBytes(32).toString("hex")
  const payload = await loginRequest(
    `${platform}${CLI_LOGIN_PREFIX}/init`,
    {
      method: "POST",
      pollToken,
      body: {
        profile: STEPFUN_REGIONS[region].profile,
        origin: platform,
        client: loginClient(),
      },
    },
    options,
    "init",
  )
  const flowId = asTrimmedString(payload.flow_id)
  if (!flowId || !FLOW_ID_PATTERN.test(flowId)) {
    throw new StepfunLoginError(
      "StepCode login init did not return a usable flow_id",
      { retryable: false },
    )
  }
  const pollIntervalSec = asNumber(payload.poll_interval_sec)
  const expiresAtSec = asNumber(payload.expires_at)
  if (pollIntervalSec === undefined || pollIntervalSec < 1) {
    throw new StepfunLoginError(
      "StepCode login init did not return poll_interval_sec",
      { retryable: false },
    )
  }
  if (expiresAtSec === undefined || expiresAtSec <= 0) {
    throw new StepfunLoginError(
      "StepCode login init did not return expires_at",
      { retryable: false },
    )
  }
  const authorizeUrl = new URL(CLI_LOGIN_AUTHORIZE_PATH, `${platform}/`)
  authorizeUrl.searchParams.set("flow_id", flowId)
  return {
    region,
    flowId,
    pollToken,
    authorizeUrl: authorizeUrl.toString(),
    pollIntervalSec: Math.min(
      pollIntervalSec,
      LOGIN_POLL_MAX_INTERVAL_MS / 1000,
    ),
    expiresAtMs: expiresAtSec * 1000,
  }
}

function parseLoginSession(credential: Record<string, unknown>): {
  session?: StepfunLoginSession
  error?: string
} {
  const raw = credential.login
  if (raw === undefined || raw === null) return {}
  const login = asRecord(raw)
  if (!login) return { error: "the login field was not an object" }
  const accessToken = asTrimmedString(login.access_token)
  const refreshToken = asTrimmedString(login.refresh_token)
  const deviceId = asTrimmedString(login.device_id)
  const appId = asTrimmedString(login.app_id)
  if (!accessToken || !refreshToken || !deviceId || !appId) {
    return { error: "the login field was missing a token, device id or app id" }
  }
  const expiresIn = asNumber(login.expires_in)
  return {
    session: {
      accessToken,
      refreshToken,
      deviceId,
      appId,
      ...(expiresIn !== undefined && expiresIn > 0 ?
        { sessionExpiresAt: Date.now() + expiresIn * 1000 }
      : {}),
    },
  }
}

/** 第 2 步：轮询一次登录状态。 */
export async function pollStepfunLogin(
  init: Pick<StepfunLoginInit, "region" | "flowId" | "pollToken">,
  options: OAuthFetchOptions = {},
): Promise<
  | { state: "pending" }
  | { state: "failed"; reason: "denied" | "unknown" }
  | { state: "ready"; bundle: StepfunOAuthBundle }
> {
  const platform = stepfunPlatformUrl(init.region)
  const payload = await loginRequest(
    `${platform}${CLI_LOGIN_PREFIX}/poll/${encodeURIComponent(init.flowId)}`,
    { method: "GET", pollToken: init.pollToken },
    options,
    "poll",
  )
  const state = asTrimmedString(payload.state)
  if (state === "pending") return { state: "pending" }
  if (state === "failed") {
    return {
      state: "failed",
      reason:
        asTrimmedString(payload.reason) === "denied" ? "denied" : "unknown",
    }
  }
  if (state !== "ready") {
    throw new StepfunLoginError(
      "StepCode login poll returned an unknown state",
      { retryable: false },
    )
  }
  const credential = asRecord(payload.credential)
  const apiKey = asTrimmedString(credential?.api_key)
  if (!credential || !apiKey) {
    throw new StepfunLoginError(
      "StepCode login did not return a credential/api_key",
      { retryable: false },
    )
  }
  const parsed = parseLoginSession(credential)
  const uid = asTrimmedString(payload.uid)
  return {
    state: "ready",
    bundle: {
      region: init.region,
      apiKey,
      ...(uid ? { uid } : {}),
      ...(parsed.session ? { session: parsed.session } : {}),
      ...(parsed.error ? { loginError: parsed.error } : {}),
    },
  }
}

/** 第 2 步（完整）：按服务端给的间隔轮询到 ready / failed。 */
export async function waitForStepfunLogin(
  init: StepfunLoginInit,
  options: OAuthFetchOptions = {},
): Promise<StepfunOAuthBundle> {
  const remaining = init.expiresAtMs - Date.now()
  if (remaining <= 0) {
    throw new StepfunLoginError(
      "StepCode sign-in expired before it was approved in the browser",
      { retryable: false },
    )
  }
  const intervalMs = Math.min(
    LOGIN_POLL_MAX_INTERVAL_MS,
    Math.max(LOGIN_POLL_MIN_INTERVAL_MS, init.pollIntervalSec * 1000),
  )
  const deadline = Date.now() + remaining
  for (;;) {
    if (options.signal?.aborted) {
      throw new StepfunLoginError("StepCode sign-in was cancelled", {
        retryable: false,
      })
    }
    try {
      const result = await pollStepfunLogin(init, options)
      if (result.state === "ready") return result.bundle
      if (result.state === "failed") {
        throw new StepfunLoginError(
          result.reason === "denied" ?
            "Sign-in was denied in the browser"
          : "StepCode sign-in failed in the browser",
          { retryable: false },
        )
      }
    } catch (error) {
      if (
        !(error instanceof StepfunLoginError)
        || !error.retryable
        || options.signal?.aborted
      ) {
        throw error
      }
    }
    if (Date.now() + intervalMs >= deadline) {
      throw new StepfunLoginError(
        "StepCode sign-in timed out before it was approved in the browser",
        { retryable: false },
      )
    }
    await sleep(intervalMs, options.signal)
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new StepfunLoginError("StepCode sign-in was cancelled", {
          retryable: false,
        }),
      )
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(
        new StepfunLoginError("StepCode sign-in was cancelled", {
          retryable: false,
        }),
      )
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// ── connection 落库 ─────────────────────────────────────────────

/**
 * 把登录 bundle 写到 connection：
 * - credential.value = Step Plan API key（推理请求用）
 * - credential.context.accessToken / refreshToken / deviceId / appId =
 *   网页会话（活动额度、用量、余额用）
 * - credential.context.region = 签发区域
 */
export function applyStepfunOAuthBundle(
  connection: ProviderConnection,
  bundle: StepfunOAuthBundle,
): void {
  const credential = connection.credentials.at(0)
  if (credential) credential.authMode = "bearer"
  applyOAuthBundleToCredential(
    connection,
    {
      accessToken: bundle.apiKey,
      refreshToken: bundle.session?.refreshToken ?? "",
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
    {
      ...(bundle.uid ? { accountId: bundle.uid } : {}),
      ...(bundle.session ? { deviceId: bundle.session.deviceId } : {}),
      apiKey: bundle.apiKey,
    },
  )
  setCredentialContextField(connection, "region", bundle.region)
  setCredentialContextField(connection, "apiKey", bundle.apiKey)
  if (bundle.session) {
    // 通用 bundle 把 context.accessToken 写成了 API key；网页会话单独存，
    // 推理凭据继续走 credential.value / context.accessToken。
    setCredentialContextField(
      connection,
      "sessionAccessToken",
      bundle.session.accessToken,
    )
    setCredentialContextField(
      connection,
      "refreshToken",
      bundle.session.refreshToken,
    )
    setCredentialContextField(connection, "deviceId", bundle.session.deviceId)
    setCredentialContextField(connection, "appId", bundle.session.appId)
    setCredentialContextField(
      connection,
      "sessionExpiresAt",
      bundle.session.sessionExpiresAt,
    )
  } else {
    setCredentialContextField(connection, "sessionAccessToken", undefined)
    setCredentialContextField(connection, "refreshToken", undefined)
    setCredentialContextField(connection, "deviceId", undefined)
    setCredentialContextField(connection, "appId", undefined)
    setCredentialContextField(connection, "sessionExpiresAt", undefined)
  }
  setCredentialContextField(connection, "expiresAt", Number.MAX_SAFE_INTEGER)
  connection.baseUrl = stepfunApiBaseUrl(bundle.region)
  setConnectionSetting(connection, "region", bundle.region)
  setConnectionAuthStatus(connection, "ready")
  const metadata = connection.metadata
  if (metadata) {
    if (bundle.loginError) metadata.stepfunSessionError = bundle.loginError
    else delete metadata.stepfunSessionError
  }
}

// ── 账号会话（Dashboard） ──────────────────────────────────────

const SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000
const DEFAULT_ACCESS_TTL_SEC = 1800
const PASSPORT_REFRESH_PATH =
  "/passport/proto.api.passport.v1.PassportService/RefreshToken"
const SIGN_IN_MODE = 2

export class StepfunSessionError extends Error {
  readonly expired: boolean

  constructor(message: string, expired: boolean) {
    super(message)
    this.name = "StepfunSessionError"
    this.expired = expired
  }
}

export function readStepfunSession(
  connection: ProviderConnection,
): StepfunLoginSession | undefined {
  const accessToken = getCredentialContextString(
    connection,
    "sessionAccessToken",
  )
  const refreshToken = getCredentialContextString(connection, "refreshToken")
  const deviceId = getCredentialContextString(connection, "deviceId")
  const appId = getCredentialContextString(connection, "appId")
  if (!accessToken || !refreshToken || !deviceId || !appId) return undefined
  return {
    accessToken,
    refreshToken,
    deviceId,
    appId,
    sessionExpiresAt: getCredentialContextNumber(
      connection,
      "sessionExpiresAt",
    ),
  }
}

function sessionHeaders(session: StepfunLoginSession): Record<string, string> {
  const token = `${session.accessToken}...${session.refreshToken}`
  return {
    "content-type": "application/json",
    "connect-protocol-version": "1",
    "Oasis-Token": token,
    cookie: `Oasis-Token=${token}`,
    "Oasis-appID": session.appId,
    "Oasis-Platform": "web",
    "Oasis-Webid": session.deviceId,
    "x-step-client": STEPFUN_CLIENT_NAME,
    "x-step-client-version": STEPFUN_CLIENT_VERSION,
    "x-step-device-id": session.deviceId,
  }
}

function isExpiring(session: StepfunLoginSession, now = Date.now()): boolean {
  if (session.sessionExpiresAt === undefined) return true
  return session.sessionExpiresAt - now <= SESSION_REFRESH_MARGIN_MS
}

/** 用刷新令牌续期网页会话；成功后写回 connection。 */
export async function refreshStepfunSession(
  connection: ProviderConnection,
  session: StepfunLoginSession,
  options: OAuthFetchOptions = {},
): Promise<StepfunLoginSession> {
  const platform = stepfunPlatformUrl(resolveStepfunRegion(connection))
  const response = await oauthFetch(
    `${platform}${PASSPORT_REFRESH_PATH}`,
    {
      method: "POST",
      signal: loginTimeout(options.signal),
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        cookie: `Oasis-Token=${session.accessToken}...${session.refreshToken}`,
        "Oasis-appID": session.appId,
        "Oasis-Platform": "web",
        "Oasis-Webid": session.deviceId,
      },
      body: "{}",
    },
    options,
  )
  if (!response.ok) {
    throw new StepfunSessionError(
      response.status === 401 ?
        "StepCode account session expired; sign in again"
      : `StepCode account session refresh failed (HTTP ${response.status})`,
      response.status === 401,
    )
  }
  const payload = asRecord(await response.json().catch(() => undefined))
  const access = asRecord(payload?.accessToken)
  const raw = asTrimmedString(access?.raw)
  const mode = asNumber(access?.mode)
  if (!access || !raw || (mode !== undefined && mode !== SIGN_IN_MODE)) {
    throw new StepfunSessionError(
      "StepCode account session is no longer signed in",
      true,
    )
  }
  const refresh = asRecord(payload?.refreshToken)
  const refreshRaw = asTrimmedString(refresh?.raw) ?? session.refreshToken
  const duration = asNumber(access.duration)
  const next: StepfunLoginSession = {
    accessToken: raw,
    refreshToken: refreshRaw,
    deviceId: session.deviceId,
    appId: session.appId,
    sessionExpiresAt:
      Date.now()
      + (duration !== undefined && duration > 0 ?
        duration
      : DEFAULT_ACCESS_TTL_SEC)
        * 1000,
  }
  setCredentialContextField(connection, "sessionAccessToken", next.accessToken)
  setCredentialContextField(connection, "refreshToken", next.refreshToken)
  setCredentialContextField(connection, "deviceId", next.deviceId)
  setCredentialContextField(connection, "appId", next.appId)
  setCredentialContextField(
    connection,
    "sessionExpiresAt",
    next.sessionExpiresAt,
  )
  setConnectionCredentialExtra(
    connection,
    "sessionAccessToken",
    next.accessToken,
  )
  return next
}

const sessionRefreshes = new Map<string, Promise<boolean>>()

/** 会话快过期时续期；没有网页会话时返回 false。 */
export async function ensureStepfunSession(
  connection: ProviderConnection,
  options: OAuthFetchOptions = {},
): Promise<boolean> {
  const session = readStepfunSession(connection)
  if (!session) return false
  if (!isExpiring(session)) return true
  const existing = sessionRefreshes.get(connection.id)
  if (existing) return existing
  const pending = (async () => {
    try {
      await refreshStepfunSession(connection, session, options)
      return true
    } catch {
      return false
    } finally {
      sessionRefreshes.delete(connection.id)
    }
  })()
  sessionRefreshes.set(connection.id, pending)
  return pending
}

/** 调一次 Dashboard 方法；401 时强制续期后重试一次。 */
export async function stepfunDashboardCall(
  connection: ProviderConnection,
  method: string,
  body: Record<string, unknown> = {},
  options: OAuthFetchOptions = {},
): Promise<Record<string, unknown>> {
  let session = readStepfunSession(connection)
  if (!session) {
    throw new StepfunSessionError(
      "This StepCode account has no account session; sign in again",
      true,
    )
  }
  if (isExpiring(session)) {
    await ensureStepfunSession(connection, options)
    session = readStepfunSession(connection)
    if (!session) {
      throw new StepfunSessionError(
        "The StepCode account session expired; sign in again",
        true,
      )
    }
  }
  const platform = stepfunPlatformUrl(resolveStepfunRegion(connection))
  const request = async (current: StepfunLoginSession) =>
    oauthFetch(
      `${platform}/api/step.openapi.devcenter.Dashboard/${method}`,
      {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal: loginTimeout(options.signal),
        headers: sessionHeaders(current),
        body: JSON.stringify(body),
      },
      options,
    )

  let response = await request(session)
  if (response.status === 401) {
    session = await refreshStepfunSession(connection, session, options)
    response = await request(session)
  }
  if (!response.ok) {
    throw new StepfunSessionError(
      response.status === 401 ?
        "The StepCode account session expired; sign in again"
      : `StepCode dashboard request failed (${method}, HTTP ${response.status})`,
      response.status === 401,
    )
  }
  const payload = asRecord(await response.json().catch(() => undefined))
  if (!payload) {
    throw new StepfunSessionError(
      `StepCode dashboard returned an unreadable body (${method})`,
      false,
    )
  }
  return payload
}

/** Dashboard 代理地址：连接级代理优先。 */
export function stepfunFetchOptions(
  connection: ProviderConnection,
  signal?: AbortSignal,
): OAuthFetchOptions {
  const proxyUrl = getConnectionProxyUrl(connection)
  return {
    ...(signal ? { signal } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
  }
}
