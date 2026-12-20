/**
 * OMP Pass (Stencil Cloud) 的 OAuth。
 *
 * OMP Pass 是 Stencil Labs 的订阅计划，oh-my-pi (omp) 用的就是它。登录走
 * auth.stencil.so 的 OAuth：公共客户端（`client_id=omp`，无 client secret），
 * PKCE S256，scope 与 omp 一致。刷新用 omp 的 refresh grant：不带 scope，
 * 上游不轮换 refresh token 时保留旧的。
 *
 * 端点全部来自 OIDC discovery，不写死：上游换地址时 discovery 先变。
 */

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  applyOAuthBundleToCredential,
  applyOAuthConnectionSettings,
} from "./apply-bundle"
import { oauthFetch, type OAuthFetchOptions } from "./fetch"
import { OMP_PASS_CALLBACK_PORT } from "~/services/providers/callbacks/omp-pass"
import { generateOAuthState, generatePkceCodes, type PkceCodes } from "./pkce"
import {
  oauthTokenBundle,
  postOAuthTokenForm,
  readSettingString,
} from "./token-response"

const OMP_PASS_AUTH_URL = "https://auth.stencil.so"
const OMP_PASS_CLOUD_URL = "https://cloud.stencil.so"
export const OMP_PASS_API_BASE_URL = `${OMP_PASS_CLOUD_URL}/v1`
export const OMP_PASS_CLIENT_ID = "omp"
export const OMP_PASS_SCOPE = "openid profile email offline_access"
const OMP_PASS_REDIRECT_HOST = "127.0.0.1"
const OMP_PASS_REDIRECT_PATH = "/callback"
export const OMP_PASS_REDIRECT_URI = `http://${OMP_PASS_REDIRECT_HOST}:${OMP_PASS_CALLBACK_PORT}${OMP_PASS_REDIRECT_PATH}`

/**
 * 上游版本标识。
 *
 * Cloud 用它决定这个客户端能看到哪些模型（`grant_client_restricted` 就是
 * 「这个客户端不能访问这个模型」）。跟着 omp 的版本走，不用自己编一个。
 */
const OMP_PASS_CLIENT_VERSION = "19.8.2"

/** omp 的 `CLIENT_IDENTITY`：`omp/<version> (<os>-<arch>)`。 */
export function ompPassClientIdentity(): string {
  const os = process.platform === "win32" ? "windows" : process.platform
  return `omp/${OMP_PASS_CLIENT_VERSION} (${os}-${process.arch})`
}

interface OmpPassDiscovery {
  authorization_endpoint: string
  token_endpoint: string
}

interface OmpPassTokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
}

interface OmpPassOAuthBundle {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresAt?: number
  email?: string
  tokenEndpoint: string
  redirectUri: string
}

export async function discoverOmpPassOAuthEndpoints(
  options?: OAuthFetchOptions,
): Promise<OmpPassDiscovery> {
  const response = await oauthFetch(
    `${OMP_PASS_AUTH_URL}/.well-known/openid-configuration`,
    { headers: { Accept: "application/json" } },
    options,
  )
  if (!response.ok) {
    const text = await response.text()
    throw new Error(
      `OMP Pass OAuth discovery failed (${response.status}): ${text.slice(0, 200)}`,
    )
  }
  const payload = (await response.json()) as Partial<OmpPassDiscovery>
  if (!payload.authorization_endpoint || !payload.token_endpoint) {
    throw new Error("OMP Pass OAuth discovery returned incomplete endpoints")
  }
  return payload as OmpPassDiscovery
}

export function createOmpPassOAuthStart(
  discovery: OmpPassDiscovery,
  pkce = generatePkceCodes(),
): {
  state: string
  pkce: PkceCodes
  authUrl: string
  tokenEndpoint: string
  redirectUri: string
} {
  const state = generateOAuthState()
  const params = new URLSearchParams({
    response_type: "code",
    client_id: OMP_PASS_CLIENT_ID,
    redirect_uri: OMP_PASS_REDIRECT_URI,
    scope: OMP_PASS_SCOPE,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
    state,
  })
  return {
    state,
    pkce,
    tokenEndpoint: discovery.token_endpoint,
    redirectUri: OMP_PASS_REDIRECT_URI,
    authUrl: `${discovery.authorization_endpoint}?${params.toString()}`,
  }
}

function mapTokenResponse(
  token: OmpPassTokenResponse,
): Omit<OmpPassOAuthBundle, "tokenEndpoint" | "redirectUri"> {
  return oauthTokenBundle(
    token,
    "OMP Pass token response missing access_token",
    (payload) => ({ idToken: payload.id_token }),
  ) as Omit<OmpPassOAuthBundle, "tokenEndpoint" | "redirectUri">
}

function postOmpPassTokenForm(
  tokenEndpoint: string,
  form: URLSearchParams,
  options?: OAuthFetchOptions,
): Promise<OmpPassTokenResponse> {
  return postOAuthTokenForm<OmpPassTokenResponse>({
    url: tokenEndpoint,
    form,
    options,
    errorMessage: (status, text) =>
      `OMP Pass token request failed (${status}): ${text.slice(0, 200)}`,
  })
}

export async function exchangeOmpPassCodeForTokens(
  code: string,
  pkce: PkceCodes,
  tokenEndpoint: string,
  options?: OAuthFetchOptions,
): Promise<OmpPassOAuthBundle> {
  const token = await postOmpPassTokenForm(
    tokenEndpoint,
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: OMP_PASS_REDIRECT_URI,
      client_id: OMP_PASS_CLIENT_ID,
      code_verifier: pkce.codeVerifier,
    }),
    options,
  )
  return {
    ...mapTokenResponse(token),
    tokenEndpoint,
    redirectUri: OMP_PASS_REDIRECT_URI,
  }
}

/**
 * 刷新。
 *
 * omp 的 refresh 不带 scope。上游没有轮换 refresh token 时响应里就没有新的
 * 一个，这时旧的必须留着——否则下一次刷新就没有凭据可用了。
 */
export async function refreshOmpPassTokens(
  refreshToken: string,
  tokenEndpoint: string,
  options?: OAuthFetchOptions,
): Promise<OmpPassOAuthBundle> {
  const endpoint =
    tokenEndpoint.trim()
    || (await discoverOmpPassOAuthEndpoints(options)).token_endpoint
  const token = await postOmpPassTokenForm(
    endpoint,
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: OMP_PASS_CLIENT_ID,
    }),
    options,
  )
  const bundle = mapTokenResponse(token)
  return {
    ...bundle,
    refreshToken: bundle.refreshToken ?? refreshToken,
    tokenEndpoint: endpoint,
    redirectUri: OMP_PASS_REDIRECT_URI,
  }
}

/** 用户信息（邮箱），只用于给账号起名，失败不影响登录。 */
export async function fetchOmpPassUserInfo(
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<{ email?: string; sub?: string }> {
  try {
    const response = await oauthFetch(
      `${OMP_PASS_AUTH_URL}/oauth/userinfo`,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
      },
      options,
    )
    if (!response.ok) return {}
    const body = (await response.json()) as { email?: string; sub?: string }
    return {
      ...(typeof body.email === "string" ? { email: body.email } : {}),
      ...(typeof body.sub === "string" ? { sub: body.sub } : {}),
    }
  } catch {
    return {}
  }
}

export function applyOmpPassOAuthBundle(
  connection: ProviderConnection,
  bundle: OmpPassOAuthBundle,
): void {
  applyOAuthBundleToCredential(connection, bundle, {
    idToken: bundle.idToken,
    email: bundle.email,
  })
  applyOAuthConnectionSettings(connection, {
    baseUrl: readSettingString(connection, "baseUrl") ?? OMP_PASS_API_BASE_URL,
    tokenEndpoint: bundle.tokenEndpoint,
    redirectUri: bundle.redirectUri,
  })
}

export function getOmpPassTokenEndpoint(
  connection: ProviderConnection,
): string | undefined {
  return readSettingString(connection, "tokenEndpoint")
}
