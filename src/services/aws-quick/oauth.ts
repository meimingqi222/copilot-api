// Amazon Quick sign-in, ported from magpie-aws-quick (MIT, see
// MAGPIE-AWS-QUICK-LICENSE in this directory).
//
// The desktop app's own OIDC dance has two loopback hops:
//
//   quick.aws.com/sn?qwSurface=desktop:<nonce>:<port>:<appVersion>
//     → browser login (Amazon resolves the account's identity center)
//     → 127.0.0.1:<port>/callback?nonce&issuerUrl&tenantUrl&idcRegion…  (hop 1)
//     → POST oidc.<idcRegion>.amazonaws.com/client/register  (dynamic client)
//     → oidc.<idcRegion>.amazonaws.com/authorize (PKCE)
//     → 127.0.0.1:<port>/?code&state                                     (hop 2)
//     → POST oidc.<idcRegion>.amazonaws.com/token
//     → POST <tenant>/integration/quick-work/user-info
//
// Nothing listens on the loopback port here: the admin pastes each address
// back. Hop 1 is `advanceQuickOAuth` (it returns the authorize URL), hop 2 is
// the ordinary code exchange.
import { randomBytes, randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"
import {
  getCredentialContextString,
  setCredentialContextField,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"
import { callbackParams } from "~/services/oauth/callback-input"
import { oauthFetch, type OAuthFetchOptions } from "~/services/oauth/fetch"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import { extractJwtExpiryMs } from "~/services/oauth/jwt"
import { generatePkceCodes, type PkceCodes } from "~/services/oauth/pkce"

export const QUICK_APP_VERSION = "1.2.4660"
export const QUICK_CALLBACK_PORT = 53_692
const DISCOVERY_URL = "https://quick.aws.com/sn"
const DEFAULT_DATA_PLANE =
  "https://cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev"
const SCOPE = "quicksight:read_write"

interface QuickDiscovery {
  issuerUrl: string
  tenantUrl: string
  idcRegion: string
}

interface QuickPendingLogin {
  discovery: QuickDiscovery
  clientId: string
  clientSecret: string
}

interface QuickTokenBundle {
  idToken: string
  accessToken: string
  refreshToken: string
  expiresAt?: number
}

interface QuickAccount {
  email: string
  actorArn: string
  awsAccountId: string
}

const random = (): string => randomBytes(32).toString("base64url")

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

async function postJson(
  url: string,
  body: unknown,
  options: OAuthFetchOptions | undefined,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const response = await oauthFetch(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    options,
  )
  const raw = await response.text()
  const host = new URL(url).host
  if (!response.ok) {
    // Keep the body: the refresh scheduler reads invalid_grant out of it.
    throw new HTTPError(
      `Amazon Quick: HTTP ${response.status} from ${host}`,
      new Response(null, { status: response.status }),
      raw.slice(0, 1000),
    )
  }
  try {
    return record(JSON.parse(raw))
  } catch {
    throw new Error(`Amazon Quick: invalid JSON from ${host}`)
  }
}

export function createQuickOAuthStart(): {
  authUrl: string
  state: string
  nonce: string
  pkce: PkceCodes
  redirectUri: string
} {
  const nonce = random()
  const surface = `desktop:${nonce}:${QUICK_CALLBACK_PORT}:${QUICK_APP_VERSION}`
  return {
    authUrl: `${DISCOVERY_URL}?qwSurface=${encodeURIComponent(surface)}`,
    state: random(),
    nonce,
    pkce: generatePkceCodes(),
    // AWS OIDC public clients only accept loopback redirects with an empty path.
    redirectUri: `http://127.0.0.1:${QUICK_CALLBACK_PORT}`,
  }
}

function idcRegion(discovery: Pick<QuickDiscovery, "idcRegion">): string {
  return /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(discovery.idcRegion) ?
      discovery.idcRegion
    : "us-east-1"
}

/**
 * Hop 1: the pasted `/callback?nonce…` address. Registers the dynamic OIDC
 * client for the account's identity center and returns the authorize URL the
 * browser goes to next. Any other input returns undefined.
 */
export async function advanceQuickOAuth(
  flow: OAuthPendingFlow,
  callback: string,
  options?: OAuthFetchOptions,
): Promise<{ authUrl: string; deviceCode: string } | undefined> {
  const query = callbackParams(callback)
  if (!query?.has("nonce")) return undefined
  if (!flow.nonce || query.get("nonce") !== flow.nonce)
    throw new Error(
      "This Amazon Quick address belongs to another sign-in attempt; start again.",
    )
  const error = query.get("error")
  if (error)
    throw new Error(
      `Amazon Quick sign-in failed: ${error} ${query.get("error_description") ?? ""}`.trim(),
    )
  if (!flow.pkce || !flow.state || !flow.redirectUri)
    throw new Error("Amazon Quick sign-in is missing its PKCE state")
  const discovery: QuickDiscovery = {
    issuerUrl: query.get("issuerUrl") ?? query.get("issuer_url") ?? "",
    tenantUrl: query.get("tenantUrl") ?? query.get("tenant_url") ?? "",
    idcRegion: query.get("idcRegion") ?? query.get("idc_region") ?? "",
  }
  if (!discovery.issuerUrl)
    throw new Error("Amazon Quick discovery callback has no issuerUrl")
  const region = idcRegion(discovery)
  const client = await postJson(
    `https://oidc.${region}.amazonaws.com/client/register`,
    {
      clientName: "AmazonQuick-Desktop",
      clientType: "public",
      scopes: [SCOPE],
      grantTypes: ["authorization_code", "refresh_token"],
      redirectUris: [flow.redirectUri],
      issuerUrl: discovery.issuerUrl,
    },
    options,
  )
  const clientId = text(client.clientId)
  if (!clientId)
    throw new Error("Amazon Quick client registration returned no clientId")
  const url = new URL(`https://oidc.${region}.amazonaws.com/authorize`)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: flow.redirectUri,
    scope: SCOPE,
    state: flow.state,
    code_challenge: flow.pkce.codeChallenge,
    code_challenge_method: "S256",
  }).toString()
  const pending: QuickPendingLogin = {
    discovery: { ...discovery, idcRegion: region },
    clientId,
    clientSecret: text(client.clientSecret),
  }
  return { authUrl: url.toString(), deviceCode: JSON.stringify(pending) }
}

function pendingLogin(flow: OAuthPendingFlow): QuickPendingLogin {
  let parsed: Record<string, unknown> = {}
  try {
    parsed = record(JSON.parse(flow.deviceCode ?? ""))
  } catch {
    // reported below
  }
  const discovery = record(parsed.discovery)
  const clientId = text(parsed.clientId)
  if (!clientId)
    throw new Error(
      "Paste the first Amazon Quick address (the one ending in /callback?nonce=…) before the final one.",
    )
  return {
    clientId,
    clientSecret: text(parsed.clientSecret),
    discovery: {
      issuerUrl: text(discovery.issuerUrl),
      tenantUrl: text(discovery.tenantUrl),
      idcRegion: idcRegion({ idcRegion: text(discovery.idcRegion) }),
    },
  }
}

function tokenBundle(
  tokens: Record<string, unknown>,
  previousRefresh?: string,
): QuickTokenBundle {
  const accessToken = text(tokens.accessToken ?? tokens.access_token)
  const idToken = text(tokens.idToken ?? tokens.id_token)
  if (!accessToken && !idToken)
    throw new Error("Amazon Quick token response has no token")
  const expiresIn = Number(tokens.expiresIn ?? tokens.expires_in)
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0 ?
      Date.now() + expiresIn * 1000
    : extractJwtExpiryMs(idToken)
  return {
    idToken,
    accessToken,
    refreshToken:
      text(tokens.refreshToken ?? tokens.refresh_token)
      || previousRefresh
      || "",
    ...(expiresAt ? { expiresAt } : {}),
  }
}

function tenantBase(tenantUrl: string): string {
  let base = tenantUrl.trim().replace(/\/+$/, "")
  if (base && !/^https?:\/\//.test(base)) base = `https://${base}`
  return base || DEFAULT_DATA_PLANE
}

async function readAccount(
  tenantUrl: string,
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<QuickAccount> {
  const base = tenantBase(tenantUrl)
  // A social sign-in's discovery may name the console host; user-info lives
  // on the data plane.
  const infoBase =
    base.includes("dp.appintegrations") ? base : DEFAULT_DATA_PLANE
  const raw = await postJson(
    `${infoBase}/integration/quick-work/user-info`,
    {},
    options,
    { Authorization: `Bearer ${accessToken}` },
  )
  const info = record(raw.userInfo ?? raw)
  return {
    email: text(info.email ?? info.emailAddress),
    actorArn: text(info.userArn ?? info.user_arn),
    awsAccountId: text(info.awsAccountId ?? info.aws_account_id),
  }
}

/** Hop 2: `<state>\u0000<code>` from the pasted `/?code&state` address. */
export async function exchangeQuickCode(
  flow: OAuthPendingFlow,
  combined: string,
  options?: OAuthFetchOptions,
): Promise<{
  tokens: QuickTokenBundle
  account: QuickAccount
  login: QuickPendingLogin
}> {
  const split = combined.indexOf("\u0000")
  const state = split >= 0 ? combined.slice(0, split) : ""
  const code = split >= 0 ? combined.slice(split + 1) : combined
  if (!flow.state || state !== flow.state)
    throw new Error(
      "Amazon Quick sign-in state mismatch: paste the address the browser showed after this sign-in.",
    )
  if (!flow.pkce || !flow.redirectUri)
    throw new Error("Amazon Quick sign-in is missing its PKCE state")
  const login = pendingLogin(flow)
  const tokens = tokenBundle(
    await postJson(
      `https://oidc.${login.discovery.idcRegion}.amazonaws.com/token`,
      {
        clientId: login.clientId,
        clientSecret: login.clientSecret,
        grantType: "authorization_code",
        code,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.pkce.codeVerifier,
      },
      options,
    ),
  )
  const account = await readAccount(
    login.discovery.tenantUrl,
    tokens.accessToken || tokens.idToken,
    options,
  )
  return { tokens, account, login }
}

function setContext(
  connection: ProviderConnection,
  values: Record<string, string>,
): void {
  for (const [key, value] of Object.entries(values))
    if (value) setCredentialContextField(connection, key, value)
}

export function applyQuickLogin(
  connection: ProviderConnection,
  { tokens, account, login }: Awaited<ReturnType<typeof exchangeQuickCode>>,
): void {
  const tenantUrl = tenantBase(login.discovery.tenantUrl)
  applyOAuthBundleToCredential(
    connection,
    {
      // The chat socket's `token` is the id_token; the access token is kept
      // for user-info.
      accessToken: tokens.idToken || tokens.accessToken,
      refreshToken: tokens.refreshToken || undefined,
      expiresAt: tokens.expiresAt,
    },
    {
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
      ...(account.email ? { email: account.email } : {}),
      ...(account.actorArn ? { accountId: account.actorArn } : {}),
      // Quick's desktop always sends a stable per-profile device id as outpostId.
      deviceId: randomUUID(),
    },
  )
  setContext(connection, {
    oidcAccessToken: tokens.accessToken,
    clientId: login.clientId,
    clientSecret: login.clientSecret,
    issuerUrl: login.discovery.issuerUrl,
    idcRegion: login.discovery.idcRegion,
    tenantUrl,
    wsHost: new URL(tenantUrl).host,
    actorArn: account.actorArn,
    awsAccountId: account.awsAccountId,
  })
}

/** OIDC refresh on the account's identity-center token endpoint. */
export async function refreshQuickTokens(
  connection: ProviderConnection,
  refreshToken: string,
  options: OAuthFetchOptions,
): Promise<void> {
  const clientId = getCredentialContextString(connection, "clientId")
  if (!clientId)
    throw new Error("Amazon Quick account has no OIDC client; sign in again")
  const region = idcRegion({
    idcRegion: getCredentialContextString(connection, "idcRegion") ?? "",
  })
  const tokens = tokenBundle(
    await postJson(
      `https://oidc.${region}.amazonaws.com/token`,
      {
        clientId,
        clientSecret:
          getCredentialContextString(connection, "clientSecret") ?? "",
        grantType: "refresh_token",
        refreshToken,
      },
      options,
    ),
    refreshToken,
  )
  applyOAuthBundleToCredential(
    connection,
    {
      accessToken: tokens.idToken || tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
    },
    tokens.idToken ? { idToken: tokens.idToken } : undefined,
  )
  setContext(connection, { oidcAccessToken: tokens.accessToken })
}
