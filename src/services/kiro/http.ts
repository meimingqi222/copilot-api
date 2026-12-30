import { asRecord } from "~/lib/json-shape"

import {
  KIRO_BUILDER_ID_PROFILE,
  KIRO_CREDIT_REGIONS,
  KIRO_KEY_REGIONS,
  KIRO_STATUS_TEXT,
  kiroManagementUrl,
  kiroRegionOf,
  kiroTokenType,
  kiroArnOf,
} from "./constants"
import { oauthFetch } from "~/services/oauth/fetch"
import type { KiroAuthContext, KiroFetchOptions } from "./types"

export class KiroError extends Error {
  status: number
  body: string

  constructor(status: number, body: string) {
    let message = ""
    try {
      const parsed = asRecord(JSON.parse(body))
      if (typeof parsed?.message === "string") message = parsed.message
    } catch {
      // not JSON
    }
    super(
      message ?
        `Kiro: ${message} (${status})`
      : `Kiro: ${KIRO_STATUS_TEXT[status] ?? ""}`,
    )
    this.status = status
    this.body = String(body ?? "")
  }
}

/**
 * The timeout covers only the wait for response headers. Once Kiro opens a
 * stream it may keep producing for minutes (compaction summaries, high
 * reasoning); the caller's own signal still cancels the body.
 */
export async function kiroFetch(
  url: string,
  init: RequestInit,
  options?: KiroFetchOptions,
  timeoutMs = 30_000,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException("The operation timed out.", "TimeoutError"),
    )
  }, timeoutMs)
  const signal =
    options?.signal ?
      AbortSignal.any([options.signal, controller.signal])
    : controller.signal
  try {
    return await oauthFetch(
      url,
      { ...init, signal },
      { proxyUrl: options?.proxyUrl },
    )
  } finally {
    clearTimeout(timer)
  }
}

export function kiroAuthHeaders(auth: KiroAuthContext): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
  }
  if (auth.tokenType) headers.tokentype = auth.tokenType
  return headers
}

export async function kiroManagementCall(
  auth: KiroAuthContext,
  method: string,
  query: Record<string, string> | null,
  body: unknown,
  options?: KiroFetchOptions,
): Promise<Record<string, unknown>> {
  let url = `${kiroManagementUrl(auth.region)}/${method}`
  if (!body && query) url += `?${new URLSearchParams(query)}`
  const response = await kiroFetch(
    url,
    {
      method: body ? "POST" : "GET",
      headers: {
        ...kiroAuthHeaders(auth),
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    options,
    20_000,
  )
  const text = await response.text()
  if (!response.ok) throw new KiroError(response.status, text)
  const parsed = asRecord(JSON.parse(text))
  return parsed ?? {}
}

export async function kiroControlCall(
  auth: KiroAuthContext,
  target: string,
  body: unknown,
  query: Record<string, string> | null,
  options?: KiroFetchOptions,
): Promise<Record<string, unknown>> {
  const response = await kiroFetch(
    `${kiroManagementUrl(auth.region)}/${query ? `?${new URLSearchParams(query)}` : ""}`,
    {
      method: "POST",
      headers: {
        ...kiroAuthHeaders(auth),
        "Content-Type": "application/x-amz-json-1.0",
        "X-Amz-Target": target,
        "x-amzn-codewhisperer-optout": "false",
      },
      body: JSON.stringify(body),
    },
    options,
    20_000,
  )
  const text = await response.text()
  if (!response.ok) throw new KiroError(response.status, text)
  const parsed = asRecord(JSON.parse(text))
  return parsed ?? {}
}

/** GetProfile for an API key: us-east-1 then eu-central-1; "" when none. */
export async function kiroKeyProfile(
  credential: { access: string },
  options?: KiroFetchOptions,
): Promise<string> {
  for (const region of KIRO_KEY_REGIONS) {
    try {
      const out = await kiroControlCall(
        {
          token: credential.access,
          tokenType: "API_KEY",
          idc: false,
          profile: "",
          region,
        },
        "AmazonCodeWhispererService.GetProfile",
        {},
        null,
        options,
      )
      const profile = asRecord(out.profile)
      const arn = kiroArnOf(profile?.arn)
      if (arn) return arn
    } catch {
      // try the next region
    }
  }
  return ""
}

export async function kiroUsageLimits(
  auth: KiroAuthContext,
  email: boolean,
  options?: KiroFetchOptions,
): Promise<Record<string, unknown>> {
  if (auth.tokenType === "API_KEY") {
    return kiroControlCall(
      auth,
      "AmazonCodeWhispererService.GetUsageLimits",
      { origin: "KIRO_CLI" },
      { origin: "KIRO_CLI" },
      options,
    )
  }
  return kiroManagementCall(
    auth,
    "Get-Usage-Limits",
    {
      origin: "KIRO_CLI",
      profileArn: auth.profile,
      resourceType: "CREDIT",
      isEmailRequired: String(email),
    },
    null,
    options,
  )
}

export async function kiroProfileOf(
  credential: {
    access: string
    method: string
    region: string
    builderID: boolean
  },
  options?: KiroFetchOptions,
): Promise<string> {
  if (credential.builderID) return KIRO_BUILDER_ID_PROFILE
  let last: unknown
  for (const region of KIRO_CREDIT_REGIONS) {
    try {
      const out = await kiroManagementCall(
        {
          token: credential.access,
          tokenType: kiroTokenType(credential.method),
          idc: credential.method === "idc",
          profile: "",
          region,
        },
        "List-Available-Profiles",
        null,
        {},
        options,
      )
      const profiles = Array.isArray(out.profiles) ? out.profiles : []
      for (const item of profiles) {
        const arn = kiroArnOf(asRecord(item)?.arn)
        if (arn) return arn
      }
    } catch (error) {
      if (
        credential.method === "idc"
        && error instanceof KiroError
        && error.status === 403
        && error.body.includes("Builder ID")
      )
        return KIRO_BUILDER_ID_PROFILE
      last = error
    }
  }
  throw last ?? new Error("Kiro has no profile for this sign-in")
}

export async function kiroProfilesOf(
  credential: {
    access: string
    method: string
    region: string
    builderID: boolean
  },
  options?: KiroFetchOptions,
): Promise<Record<string, string>> {
  if (credential.builderID) {
    return {
      [kiroRegionOf(KIRO_BUILDER_ID_PROFILE, credential.region)]:
        KIRO_BUILDER_ID_PROFILE,
    }
  }
  const found: Record<string, string> = {}
  let last: unknown
  for (const region of KIRO_CREDIT_REGIONS) {
    try {
      const out = await kiroManagementCall(
        {
          token: credential.access,
          tokenType: kiroTokenType(credential.method),
          idc: credential.method === "idc",
          profile: "",
          region,
        },
        "List-Available-Profiles",
        null,
        {},
        options,
      )
      const profiles = Array.isArray(out.profiles) ? out.profiles : []
      for (const item of profiles) {
        const arn = kiroArnOf(asRecord(item)?.arn)
        if (!arn) continue
        const profileRegion = kiroRegionOf(arn, region)
        if (!found[profileRegion]) found[profileRegion] = arn
      }
    } catch (error) {
      if (
        credential.method === "idc"
        && error instanceof KiroError
        && error.status === 403
        && error.body.includes("Builder ID")
      ) {
        return {
          [kiroRegionOf(KIRO_BUILDER_ID_PROFILE, credential.region)]:
            KIRO_BUILDER_ID_PROFILE,
        }
      }
      last = error
    }
  }
  if (Object.keys(found).length === 0) {
    throw last ?? new Error("Kiro has no profile for this sign-in")
  }
  return found
}
