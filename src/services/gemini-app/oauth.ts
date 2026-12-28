/**
 * Google OAuth for Gemini App (the consumer subscription), after
 * gemini-app2api (MIT, see GEMINI-APP2API-LICENSE): sign in with the narrow
 * `flexible-api` scope, then every refresh asks for the App's full scope
 * list, whose access token ProcessQuery accepts.
 *
 * Google grants far more than Gemini to this client (Gmail, Drive, Calendar,
 * Contacts…), so the refresh token is as sensitive as the account itself.
 */

import { HTTPError } from "~/lib/error"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"
import { geminiAppUserAgent } from "~/services/gemini-app/transport"
import { oauthFetch, type OAuthFetchOptions } from "~/services/oauth/fetch"
import type { PkceCodes } from "~/services/oauth/pkce"

export const GEMINI_APP_CALLBACK_PORT = 18765
const REDIRECT_URI = `http://localhost:${GEMINI_APP_CALLBACK_PORT}`
const TOKEN_URL = "https://www.googleapis.com/oauth2/v4/token"
const FLEXIBLE_API_SCOPE = "https://www.googleapis.com/auth/flexible-api"
const MAX_SCOPE_STRING_BYTES = 16384
const MAX_SCOPE_COUNT = 128
const SCOPE_TOKEN_RE = /^[\x21-\x7e]{1,512}$/

function clientId(): string {
  return (
    process.env.GEMINI_APP_CLIENT_ID?.trim()
    || ["839509190550", "l232s7lupkp6f57818eshd7u4sl4920h"].join("-")
      + ".apps.googleusercontent.com"
  )
}

// Base64 of the public desktop client secret the App ships.
const CLIENT_SECRET_B64 = "R09DU1BYLWNkZWIwR0NrVE1MWUZURWhLQTMxcGhGQ0JSc24="

function clientSecret(): string {
  return (
    process.env.GEMINI_APP_CLIENT_SECRET?.trim()
    || Buffer.from(CLIENT_SECRET_B64, "base64").toString("utf8")
  )
}

const REFRESH_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/assistant",
  "https://www.googleapis.com/auth/client_channel",
  "https://www.googleapis.com/auth/gemini",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/photos.image.readonly",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  "https://www.googleapis.com/auth/oauth_integrations",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/supportcontent",
  "https://www.googleapis.com/auth/mobile_user_preferences",
  "https://www.googleapis.com/auth/notifications",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/aicode",
]

export function buildGeminiAppAuthUrl(state: string, pkce: PkceCodes): string {
  const query = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: FLEXIBLE_API_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
  })
  return `https://accounts.google.com/o/oauth2/auth?${query.toString()}`
}

interface GeminiAppTokens {
  accessToken: string
  refreshToken?: string
  expiresAt: number
  /** OAuth `scope` returned by the token endpoint, when present. */
  scope?: string
}

/**
 * Keep only the concrete profile scopes Google returned at login. Unknown,
 * invalid, or bare `flexible-api` grants fall back to the full profile; a
 * concrete grant with no overlap is stored as `[]` so refresh fails fast
 * instead of requesting scopes the account did not grant.
 */
export function deriveStoredGrantedScopes(
  rawScope: unknown,
  profileScopes: ReadonlyArray<string> = REFRESH_SCOPES,
): Array<string> | undefined {
  if (typeof rawScope !== "string") return undefined
  const trimmed = rawScope.trim()
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_SCOPE_STRING_BYTES)
    return undefined
  const seen = new Set<string>()
  const parsed: Array<string> = []
  for (const token of trimmed.split(/\s+/)) {
    if (!SCOPE_TOKEN_RE.test(token)) return undefined
    if (seen.has(token)) continue
    seen.add(token)
    parsed.push(token)
    if (parsed.length > MAX_SCOPE_COUNT) return undefined
  }
  if (parsed.length === 0) return undefined
  if (parsed.length === 1 && parsed[0] === FLEXIBLE_API_SCOPE) return undefined
  return profileScopes.filter((scope) => seen.has(scope))
}

/** Refresh scopes for a stored grant; unknown uses the full profile. */
export function resolveRefreshScopes(
  grantedScopes: unknown,
  profileScopes: ReadonlyArray<string> = REFRESH_SCOPES,
): { scopes: Array<string>; incompatible: boolean } {
  if (!Array.isArray(grantedScopes)) {
    return { scopes: [...profileScopes], incompatible: false }
  }
  if (grantedScopes.length === 0) {
    return { scopes: [], incompatible: true }
  }
  const granted = new Set<string>()
  for (const scope of grantedScopes) {
    if (typeof scope === "string" && SCOPE_TOKEN_RE.test(scope)) {
      granted.add(scope)
      if (granted.size > MAX_SCOPE_COUNT) break
    }
  }
  const effective = profileScopes.filter((scope) => granted.has(scope))
  if (effective.length === 0) return { scopes: [], incompatible: true }
  return { scopes: effective, incompatible: false }
}

async function requestTokens(
  form: Record<string, string>,
  options?: OAuthFetchOptions,
): Promise<GeminiAppTokens> {
  const response = await oauthFetch(
    TOKEN_URL,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": geminiAppUserAgent(),
      },
      body: new URLSearchParams({
        client_id: clientId(),
        client_secret: clientSecret(),
        ...form,
      }).toString(),
    },
    options,
  )
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = asRecord(JSON.parse(text)) ?? {}
  } catch {
    body = {}
  }
  const accessToken = asTrimmedString(body.access_token)
  if (!response.ok || !accessToken) {
    // Never echo the body: Google's token responses can carry credentials.
    const reason = asTrimmedString(body.error) ?? `HTTP ${response.status}`
    const message = `Google token request failed: ${reason}`
    throw new HTTPError(
      message,
      new Response(message, { status: response.ok ? 502 : response.status }),
      message,
    )
  }
  const expiresIn = asNumber(body.expires_in) ?? 3600
  return {
    accessToken,
    refreshToken: asTrimmedString(body.refresh_token),
    expiresAt: Date.now() + expiresIn * 1000,
    scope: asTrimmedString(body.scope),
  }
}

/** The App's full-scope access token; the refresh token may rotate. */
export function refreshGeminiAppTokens(
  refreshToken: string,
  options?: OAuthFetchOptions,
  scopes: ReadonlyArray<string> = REFRESH_SCOPES,
): Promise<GeminiAppTokens> {
  return requestTokens(
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    },
    options,
  )
}

/** Exchange the code, then refresh at once for the full-scope access token. */
export async function exchangeGeminiAppCode(
  code: string,
  pkce: PkceCodes,
  options?: OAuthFetchOptions,
): Promise<GeminiAppTokens> {
  const signIn = await requestTokens(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: pkce.codeVerifier,
    },
    options,
  )
  if (!signIn.refreshToken) {
    throw new Error("Google sign-in returned no refresh token; sign in again")
  }
  const tokens = await refreshGeminiAppTokens(signIn.refreshToken, options)
  return {
    ...tokens,
    refreshToken: tokens.refreshToken ?? signIn.refreshToken,
    scope: tokens.scope ?? signIn.scope,
  }
}

export async function fetchGeminiAppIdentity(
  accessToken: string,
  options?: OAuthFetchOptions,
): Promise<{ id?: string; email?: string }> {
  try {
    const response = await oauthFetch(
      "https://www.googleapis.com/oauth2/v2/userinfo?alt=json",
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
          "user-agent": geminiAppUserAgent(),
        },
      },
      options,
    )
    if (!response.ok) return {}
    const body = asRecord(await response.json()) ?? {}
    return { id: asTrimmedString(body.id), email: asTrimmedString(body.email) }
  } catch {
    return {}
  }
}
