/**
 * Fireworks Nexus（nexus.fireworks.ai）：`fw_...` API key，无 OAuth。
 *
 * - 推理：`/inference/v1` 同时提供 Chat Completions、Responses，Messages 的完整
 *   路径是 `/inference/v1/messages`（`joinUrl` 已按 base `/inference/v1` 拼出）。
 * - 额度：`GET /verifyApiKey` 的响应头给出账号与开发者邮箱，
 *   `GET /v1/accounts/{a}/users?filter=email=...` 找到用户资源
 *   `accounts/{a}/users/{u}`，`GET /v1/{user}/nexusPlanUsage` 返回 5 小时滚动
 *   窗口与月度套餐的 `usedPercent`（0–100，可略超 100）。
 */
import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"
import { oauthFetch, type OAuthFetchOptions } from "~/services/oauth/fetch"

const FIREWORKS_NEXUS_GATEWAY = "https://api.fireworks.ai"
export const FIREWORKS_NEXUS_BASE = `${FIREWORKS_NEXUS_GATEWAY}/inference/v1`
export const FIREWORKS_NEXUS_KEY_PREFIX = "fw_"

const USER_RESOURCE_RE = /^accounts\/[^/\s]+\/users\/[^/\s]+$/
const REQUEST_TIMEOUT_MS = 15_000

type Row = Record<string, unknown>

interface FireworksNexusIdentity {
  /** Account id without the `accounts/` prefix; may be empty. */
  accountId: string
  /** Developer email from the key; may be empty for service-account keys. */
  email: string
}

export interface FireworksNexusPlanUsage {
  rollingWindow?: Row
  monthly?: Row
  overageStatus?: string
}

async function readBody(response: Response, label: string): Promise<string> {
  const text = await response.text()
  if (!response.ok) {
    throw new HTTPError(
      `${label} failed (${response.status})`,
      new Response(text, { status: response.status }),
      text,
    )
  }
  return text
}

function parseJson(text: string, label: string): Row {
  const body = asRecord(JSON.parse(text) as unknown)
  if (!body) throw new Error(`${label} response was not valid JSON`)
  return body
}

/** Validate an `fw_` key and read the account id / email from its headers. */
export async function verifyFireworksNexusKey(
  key: string,
  options: OAuthFetchOptions = {},
): Promise<FireworksNexusIdentity> {
  const response = await oauthFetch(
    `${FIREWORKS_NEXUS_GATEWAY}/verifyApiKey`,
    {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    options,
  )
  await readBody(response, "Fireworks Nexus key verification")
  const accountId = (response.headers.get("x-fireworks-account-id") ?? "")
    .trim()
    .replace(/^accounts\//, "")
  const email = (
    response.headers.get("x-fireworks-developer-email") ?? ""
  ).trim()
  return { accountId, email }
}

/**
 * Resolve the user resource `accounts/{a}/users/{u}` a key belongs to.
 * Returns undefined when the key carries no developer email (service-account
 * keys) or the lookup is ambiguous; quota reads then report unknown instead
 * of guessing.
 */
export async function resolveFireworksNexusUser(
  key: string,
  identity: FireworksNexusIdentity,
  options: OAuthFetchOptions = {},
): Promise<string | undefined> {
  if (!identity.accountId || !identity.email) return undefined
  const query = new URLSearchParams({
    filter: `email="${identity.email}"`,
    pageSize: "2",
  })
  const response = await oauthFetch(
    `${FIREWORKS_NEXUS_GATEWAY}/v1/accounts/${encodeURIComponent(identity.accountId)}/users?${query}`,
    {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    options,
  )
  if (!response.ok) return undefined
  const body = parseJson(await response.text(), "Fireworks Nexus user lookup")
  const users = Array.isArray(body.users) ? body.users : []
  const names = users
    .map((user) => {
      const name = asRecord(user)?.name
      return typeof name === "string" ? name.trim() : ""
    })
    .filter((name) => USER_RESOURCE_RE.test(name))
  return names.length === 1 ? names[0] : undefined
}

/** `GET /v1/{user}/nexusPlanUsage` — the seat's plan usage percentages. */
export async function fetchFireworksNexusPlanUsage(
  key: string,
  userResource: string,
  options: OAuthFetchOptions = {},
): Promise<FireworksNexusPlanUsage> {
  if (!USER_RESOURCE_RE.test(userResource)) {
    throw new Error("Fireworks Nexus user resource is invalid")
  }
  const path = userResource
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
  const response = await oauthFetch(
    `${FIREWORKS_NEXUS_GATEWAY}/v1/${path}/nexusPlanUsage`,
    {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    options,
  )
  const body = parseJson(
    await readBody(response, "Fireworks Nexus plan usage"),
    "Fireworks Nexus plan usage",
  )
  return {
    ...(asRecord(body.rollingWindow) && {
      rollingWindow: asRecord(body.rollingWindow),
    }),
    ...(asRecord(body.monthly) && { monthly: asRecord(body.monthly) }),
    ...(typeof body.overageStatus === "string" && {
      overageStatus: body.overageStatus,
    }),
  }
}
