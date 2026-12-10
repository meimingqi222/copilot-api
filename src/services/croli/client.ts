/**
 * Croli（croli.net）上游协议，参照 Magpie 的 Croli 插件。
 *
 *   登录   Clerk OAuth（授权码 + PKCE，loopback 回调），access token 是 JWT，
 *          `sub` 即账号 uid；refresh token 单次有效、每次轮换。
 *   设备   每个账号一把 P-256 设备钥匙：challenge → 签名 → register。
 *          一个账号最多绑 3 台设备，所以同一账号重新登录复用旧钥匙。
 *   聊天   `relay/search` 用 JWT 换出聊天 Key（csk_…）和地址；之后每个请求
 *          对 `METHOD\nPATH\nTS\nNONCE\nsha256(body)\nsha256(csk)` 做 ECDSA
 *          签名，放在 `x-croli-*` 头里。上游只认桌面端那几个头。
 *   额度   `credits/v1/account/balance`：积分余额 + 每日免费额度。
 *
 * 签到、首次对话奖励与邀请不在这里实现。
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto"
import os from "node:os"

import { HTTPError } from "~/lib/error"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"
import { oauthFetch, type OAuthFetchOptions } from "~/services/oauth/fetch"
import { parseJwtPayload } from "~/services/oauth/jwt"
import type { PkceCodes } from "~/services/oauth/pkce"

const CLERK_BASE = "https://clerk.croli.net/oauth"
const API_BASE = "https://api.croli.net/relay/api"
export const CROLI_CHAT_BASE = "https://ds.croli.net/v1"
const CROLI_BALANCE_URL = "https://ds.croli.net/credits/v1/account/balance"
const CROLI_CLIENT_ID = "znV4SkcUsY1AektQ"
export const CROLI_CALLBACK_PORT = 15177
export const CROLI_CALLBACK_PATH = "/callback"
const REDIRECT_URI = `http://127.0.0.1:${CROLI_CALLBACK_PORT}${CROLI_CALLBACK_PATH}`

/** Croli 桌面端 0.0.21（Electron）的 UA；Clerk 与积分接口看到的就是它。 */
const CROLI_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Croli/0.0.21 Chrome/152.0.7977.54 Electron/44.0.0 Safari/537.36"

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = asRecord(JSON.parse(text)) ?? {}
  } catch {
    body = {}
  }
  if (!response.ok) {
    const reason =
      asTrimmedString(body.error_description)
      ?? asTrimmedString(body.error)
      ?? `HTTP ${response.status}`
    throw new HTTPError(
      `Croli request failed: ${reason.replaceAll(/csk_[\w-]+/g, "csk_***")}`,
      new Response(text, { status: response.status }),
      text,
    )
  }
  return body
}

// ---------------------------------------------------------------- OAuth

export function buildCroliAuthUrl(state: string, pkce: PkceCodes): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CROLI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "profile email offline_access",
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
  })
  return `${CLERK_BASE}/authorize?${query.toString()}`
}

interface CroliTokens {
  accessToken: string
  refreshToken?: string
  expiresAt: number
  /** JWT `sub`: the Croli account uid. */
  uid?: string
}

async function requestTokens(
  form: Record<string, string>,
  options?: OAuthFetchOptions,
): Promise<CroliTokens> {
  const body = await readJson(
    await oauthFetch(
      `${CLERK_BASE}/token`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": CROLI_USER_AGENT,
        },
        body: new URLSearchParams(form).toString(),
      },
      options,
    ),
  )
  const accessToken = asTrimmedString(body.access_token)
  if (!accessToken) throw new Error("Croli sign-in returned no access token")
  const claims = parseJwtPayload(accessToken) ?? {}
  const expiresIn = asNumber(body.expires_in)
  const exp = asNumber(claims.exp)
  return {
    accessToken,
    refreshToken: asTrimmedString(body.refresh_token),
    expiresAt:
      expiresIn && expiresIn > 0 ? Date.now() + expiresIn * 1000
      : exp ? exp * 1000
      : Date.now() + 60 * 60 * 1000,
    uid: asTrimmedString(claims.sub),
  }
}

export function exchangeCroliCode(
  code: string,
  pkce: PkceCodes,
  options?: OAuthFetchOptions,
): Promise<CroliTokens> {
  return requestTokens(
    {
      grant_type: "authorization_code",
      client_id: CROLI_CLIENT_ID,
      code,
      code_verifier: pkce.codeVerifier,
      redirect_uri: REDIRECT_URI,
    },
    options,
  )
}

/** Refresh tokens are single-use: the caller must store the rotated one. */
export function refreshCroliTokens(
  refreshToken: string,
  accessToken: string | undefined,
  options?: OAuthFetchOptions,
): Promise<CroliTokens> {
  const clientId =
    asTrimmedString(parseJwtPayload(accessToken ?? "")?.client_id)
    ?? CROLI_CLIENT_ID
  return requestTokens(
    {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    },
    options,
  )
}

function bearerHeaders(accessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
    "user-agent": CROLI_USER_AGENT,
  }
}

/** Email and display name for the account label; failures are not fatal. */
export async function fetchCroliProfile(
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<{ email?: string; name?: string }> {
  try {
    const body = await readJson(
      await oauthFetch(
        `${CLERK_BASE}/userinfo`,
        { headers: bearerHeaders(accessToken) },
        options,
      ),
    )
    return {
      email: asTrimmedString(body.email),
      name:
        asTrimmedString(body.name) ?? asTrimmedString(body.preferred_username),
    }
  } catch {
    return {}
  }
}

export async function fetchCroliBalance(
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<Record<string, unknown>> {
  return readJson(
    await oauthFetch(
      CROLI_BALANCE_URL,
      { headers: bearerHeaders(accessToken) },
      options,
    ),
  )
}

// ---------------------------------------------------------------- device

export interface CroliDevice {
  key: KeyObject
  /** PKCS#8 PEM, stored in the credential context. */
  pem: string
  /** hex sha256 of the uncompressed public point. */
  deviceId: string
  /** base64url of the uncompressed public point (0x04‖x‖y). */
  publicKey: string
}

export function loadCroliDevice(pem: string): CroliDevice {
  const key = createPrivateKey(pem)
  const jwk = createPublicKey(key).export({ format: "jwk" })
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
    throw new Error("Croli device key is not a P-256 key")
  }
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  return {
    key,
    pem,
    deviceId: sha256Hex(point),
    publicKey: point.toString("base64url"),
  }
}

export function createCroliDevice(): CroliDevice {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return loadCroliDevice(
    privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  )
}

function signText(device: CroliDevice, text: string): string {
  return sign("sha256", Buffer.from(text, "utf8"), {
    key: device.key,
    dsaEncoding: "der",
  }).toString("base64url")
}

const DEVICE_ERRORS: Record<string, string> = {
  account_device_limit:
    "This Croli account already has 3 devices; remove one in Croli's settings and sign in again.",
  device_account_limit:
    "This device is bound to too many Croli accounts; remove an old account in Croli's settings.",
}

async function registerCroliDevice(
  accessToken: string,
  device: CroliDevice,
  options?: OAuthFetchOptions,
): Promise<void> {
  const post = (path: string, body: unknown) =>
    oauthFetch(
      `${API_BASE}/device/${path}`,
      {
        method: "POST",
        headers: {
          ...bearerHeaders(accessToken),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
      options,
    )
  const challenge = asTrimmedString(
    (await readJson(await post("challenge", {}))).challenge,
  )
  if (!challenge) throw new Error("Croli device challenge returned no value")
  const host = os.hostname() || "copilot-api"
  const machineHash = sha256Hex(`copilot-api|${host}|${device.publicKey}`)
  const response = await post("register", {
    deviceId: device.deviceId,
    publicKey: device.publicKey,
    challenge,
    signature: signText(
      device,
      `croli-device-register\n${challenge}\n${machineHash}`,
    ),
    keyStorage: "keychain",
    machineHash,
    deviceName: `${host} · copilot-api`,
    deviceModel: `copilot-api (${os.type()} ${os.release()}; ${os.arch()})`,
  })
  const text = await response.text()
  const body = asRecord(safeParse(text)) ?? {}
  if (!response.ok || body.success !== true) {
    const code = asTrimmedString(body.error) ?? `http_${response.status}`
    throw new HTTPError(
      DEVICE_ERRORS[code] ?? `Croli device registration failed: ${code}`,
      new Response(text, { status: response.ok ? 400 : response.status }),
      text,
    )
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- chat route

export interface CroliRoute {
  baseUrl: string
  apiKey: string
}

/** The account's chat key (csk_…) and endpoint. */
export async function searchCroliRoute(
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<CroliRoute> {
  const body = await readJson(
    await oauthFetch(
      `${API_BASE}/relay/search`,
      {
        headers: {
          ...bearerHeaders(accessToken),
          "accept-encoding": "gzip, deflate, br",
        },
      },
      options,
    ),
  )
  const rows =
    Array.isArray(body.resources) ? body.resources
    : Array.isArray(body.data) ? body.data
    : []
  for (const row of rows) {
    const record = asRecord(row)
    const apiKey = asTrimmedString(record?.sk)
    if (apiKey && (apiKey.startsWith("csk_") || apiKey.length >= 16)) {
      const url = asTrimmedString(record?.url) ?? CROLI_CHAT_BASE
      return { baseUrl: url.replace(/\/+$/, ""), apiKey }
    }
  }
  throw new Error("This Croli account has no chat key in its free pool.")
}

/**
 * The only headers Croli's chat endpoint receives: the desktop client's set
 * plus the device signature over method, path, body and key.
 */
export function croliSignedHeaders(input: {
  device: CroliDevice
  apiKey: string
  method: string
  url: string
  body: string
}): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(16).toString("hex")
  const message = [
    input.method.toUpperCase(),
    new URL(input.url).pathname,
    timestamp,
    nonce,
    sha256Hex(Buffer.from(input.body, "utf8")),
    sha256Hex(Buffer.from(input.apiKey, "utf8")),
  ].join("\n")
  return {
    authorization: `Bearer ${input.apiKey}`,
    ...(input.body ? { "content-type": "application/json" } : {}),
    "accept-encoding": "gzip, deflate, br",
    "user-agent": CROLI_USER_AGENT,
    "x-croli-device-id": input.device.deviceId,
    "x-croli-timestamp": timestamp,
    "x-croli-nonce": nonce,
    "x-croli-signature": signText(input.device, message),
  }
}

/** Signed `GET /models`; 403 means the device is not accepted. */
export function fetchCroliModels(
  route: CroliRoute,
  device: CroliDevice,
  options?: OAuthFetchOptions,
): Promise<Response> {
  const url = `${route.baseUrl}/models`
  return oauthFetch(
    url,
    {
      headers: croliSignedHeaders({
        device,
        apiKey: route.apiKey,
        method: "GET",
        url,
        body: "",
      }),
    },
    options,
  )
}

/**
 * Make `device` usable for this account. A reused key is probed first, so a
 * re-login does not take another of the account's three device slots.
 */
export async function ensureCroliDevice(
  accessToken: string,
  device: CroliDevice,
  reused: boolean,
  options?: OAuthFetchOptions,
): Promise<void> {
  if (reused) {
    const route = await searchCroliRoute(accessToken, options).catch(
      () => undefined,
    )
    if (route) {
      const probe = await fetchCroliModels(route, device, options)
      await probe.body?.cancel()
      if (probe.status !== 401 && probe.status !== 403) return
    }
  }
  await registerCroliDevice(accessToken, device, options)
  const route = await searchCroliRoute(accessToken, options)
  const probe = await fetchCroliModels(route, device, options)
  await probe.body?.cancel()
  if (probe.status === 401 || probe.status === 403) {
    throw new Error(
      `Croli registered the device but still refuses its signature (${probe.headers.get("x-croli-device-auth") ?? probe.status}).`,
    )
  }
}
