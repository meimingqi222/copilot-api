/**
 * River（River Pilot 托管账号）OAuth：授权码 + PKCE S256。
 *
 * 与官方客户端逐项对齐（crates/core/src/oauth.rs、presets/river.toml）：
 * - authorize：response_type=code、client_id=river-pilot、redirect_uri、
 *   code_challenge(S256)、state；无 scope（preset 未声明），不带 prompt 等多余参数。
 * - token（exchange 与 refresh 同形）：grant_type、client_id、code/refresh_token、
 *   redirect_uri（仅 exchange）、code_verifier（仅 exchange）；
 *   服务端声明支持 token-exchange，故 exchange 与 refresh 都附带
 *   device_name=本机名（oauth.rs：config.device(metadata.exchanges() …)）。
 * - 所有请求带守护进程同款 User-Agent（river-pilot/<build>）。
 * - token 响应无 id_token：账号标识取 access token 的 JWT `sub`（仅作展示与判重）。
 */

import {
  getCredentialContextString,
  setCredentialContextField,
} from "~/lib/provider-connections"
import type { ProviderConnection } from "~/lib/provider-connections"

import {
  RIVER_API_BASE_URL,
  RIVER_AUTHORIZE_URL,
  RIVER_CLIENT_ID,
  RIVER_REDIRECT_URI,
  RIVER_TOKEN_URL,
  riverUserAgent,
} from "~/services/river/constants"
import { riverDeviceName } from "~/services/river/app-auth"

import {
  applyOAuthBundleToCredential,
  applyOAuthConnectionSettings,
} from "./apply-bundle"
import type { OAuthFetchOptions } from "./fetch"
import { extractEmailFromIdToken } from "./jwt"
import { generateOAuthState, generatePkceCodes, type PkceCodes } from "./pkce"
import {
  oauthTokenBundle,
  postOAuthTokenForm,
  readSettingString,
} from "./token-response"

const RIVER_REFRESH_TIMEOUT_MS = 15_000

interface RiverTokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  id_token?: string
}

interface RiverOAuthBundle {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  accountId?: string
  email?: string
}

function riverHeaders(build?: string): Record<string, string> {
  return { "User-Agent": riverUserAgent(build) }
}

export function buildRiverAuthUrl(state: string, pkce: PkceCodes): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: RIVER_CLIENT_ID,
    redirect_uri: RIVER_REDIRECT_URI,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
    state,
  })
  return `${RIVER_AUTHORIZE_URL}?${params.toString()}`
}

export function createRiverOAuthStart(pkce = generatePkceCodes()): {
  state: string
  pkce: PkceCodes
  authUrl: string
} {
  const state = generateOAuthState()
  return { state, pkce, authUrl: buildRiverAuthUrl(state, pkce) }
}

function accountIdFromAccessToken(accessToken: string): string | undefined {
  const parts = accessToken.split(".")
  if (parts.length !== 3) return undefined
  try {
    const payload = JSON.parse(
      Buffer.from(
        parts[1].replaceAll("-", "+").replaceAll("_", "/"),
        "base64",
      ).toString("utf8"),
    ) as { sub?: unknown }
    return typeof payload.sub === "string" && payload.sub ?
        payload.sub
      : undefined
  } catch {
    return undefined
  }
}

function mapTokenResponse(token: RiverTokenResponse): RiverOAuthBundle {
  const bundle = oauthTokenBundle(
    token,
    "River token response missing access_token",
    (payload) => ({
      accountId: accountIdFromAccessToken(payload.access_token ?? ""),
      email: extractEmailFromIdToken(payload.id_token),
    }),
  )
  return bundle
}

export async function exchangeRiverCodeForTokens(
  code: string,
  pkce: PkceCodes,
  options?: OAuthFetchOptions,
  build?: string,
): Promise<RiverOAuthBundle> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: RIVER_REDIRECT_URI,
    client_id: RIVER_CLIENT_ID,
    code_verifier: pkce.codeVerifier,
    device_name: riverDeviceName(),
  })
  return mapTokenResponse(
    await postOAuthTokenForm<RiverTokenResponse>({
      url: RIVER_TOKEN_URL,
      form,
      options,
      headers: riverHeaders(build),
      errorMessage: (status, text) =>
        `River token exchange failed (${status}): ${text.slice(0, 1000)}`,
    }),
  )
}

export async function refreshRiverTokens(
  refreshToken: string,
  options?: OAuthFetchOptions,
  build?: string,
): Promise<RiverOAuthBundle> {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: RIVER_CLIENT_ID,
    device_name: riverDeviceName(),
  })
  const bundle = mapTokenResponse(
    await postOAuthTokenForm<RiverTokenResponse>({
      url: RIVER_TOKEN_URL,
      form,
      options: {
        ...options,
        signal: AbortSignal.timeout(RIVER_REFRESH_TIMEOUT_MS),
      },
      headers: riverHeaders(build),
      errorMessage: (status, text) =>
        `River token refresh failed (${status}): ${text.slice(0, 1000)}`,
    }),
  )
  return {
    ...bundle,
    refreshToken: bundle.refreshToken ?? refreshToken,
  }
}

export function applyRiverOAuthBundle(
  connection: ProviderConnection,
  bundle: RiverOAuthBundle,
  extras?: { signInId?: string; build?: string },
): void {
  applyOAuthBundleToCredential(connection, bundle, {
    accountId: bundle.accountId,
    email: bundle.email,
  })
  applyOAuthConnectionSettings(connection, {
    baseUrl: readSettingString(connection, "baseUrl") ?? RIVER_API_BASE_URL,
  })
  if (extras?.signInId) {
    setCredentialContextField(connection, "riverSignInId", extras.signInId)
  }
  if (extras?.build) {
    setCredentialContextField(connection, "riverBuild", extras.build)
  }
}

/** 从凭据上下文取守护进程构建号（UA 用），无则回落常量层默认。 */
export function riverBuildOf(
  connection: ProviderConnection,
): string | undefined {
  return getCredentialContextString(connection, "riverBuild")
}
