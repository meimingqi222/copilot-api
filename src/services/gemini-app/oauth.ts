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
    scope: "https://www.googleapis.com/auth/flexible-api",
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
  }
}

/** The App's full-scope access token; the refresh token may rotate. */
export function refreshGeminiAppTokens(
  refreshToken: string,
  options?: OAuthFetchOptions,
): Promise<GeminiAppTokens> {
  return requestTokens(
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: REFRESH_SCOPES.join(" "),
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
  return { ...tokens, refreshToken: tokens.refreshToken ?? signIn.refreshToken }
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
