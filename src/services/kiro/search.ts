import { asRecord } from "~/lib/json-shape"
import {
  getConnectionProxyUrl,
  type ProviderConnection,
} from "~/lib/provider-connections"

import { kiroRuntimeUrl } from "./constants"
import { kiroFetch } from "./http"
import {
  KIRO_SEARCH_BODY,
  KIRO_SEARCH_NAME,
  KIRO_SEARCH_RESULTS,
  KIRO_SEARCH_TIMEOUT,
  inKiroDomain,
  kiroSecretless,
  type KiroHostedSearch,
} from "./search-spec"
import { kiroSdkHeaders, kiroWaitTurn } from "./transport"
import type { KiroAuthContext } from "./types"

export interface KiroSearchResult {
  results: Array<Record<string, unknown>>
  text: string
}

export interface KiroSearchFailure {
  code?: string
  why?: string
  status?: number
}

export type KiroSearchAnswer = KiroSearchResult | KiroSearchFailure

const MCP_TARGET = "AmazonCodeWhispererStreamingService.InvokeMCP"

async function boundedRead(
  response: Response,
  limit: number,
): Promise<string | null> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const parts: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.length
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    parts.push(value)
  }
  return Buffer.concat(parts).toString("utf8")
}

export function kiroSearchAnswer(
  text: string,
  hosted: KiroHostedSearch,
): KiroSearchAnswer {
  let parsedMessage: unknown
  try {
    parsedMessage = JSON.parse(text)
  } catch {
    // not JSON
  }
  const bad = (why: string): KiroSearchFailure => ({ code: "unavailable", why })
  if (!parsedMessage || typeof parsedMessage !== "object") {
    return bad("the search's answer wasn't JSON")
  }
  const message = parsedMessage as Record<string, unknown>
  if (message.error) {
    const error = asRecord(message.error)
    return bad(
      "the search failed: " + kiroSecretless(error?.message ?? error?.code),
    )
  }
  let result: unknown = message.result
  if (typeof result === "string") {
    try {
      result = JSON.parse(result)
    } catch {
      // keep string; reported below
    }
  }
  const resultRecord = asRecord(result)
  const content =
    Array.isArray(resultRecord?.content) ? resultRecord.content : []
  const textBlock = content.find((item) => {
    const block = asRecord(item)
    return block?.type === "text" && typeof block.text === "string"
  })
  const textBlockRecord = asRecord(textBlock)
  if (resultRecord?.isError) {
    return bad("the search failed: " + kiroSecretless(textBlockRecord?.text))
  }
  let parsed: Record<string, unknown>
  try {
    parsed = asRecord(JSON.parse(String(textBlockRecord?.text ?? ""))) ?? {}
  } catch {
    return bad("the search's answer wasn't one it reads")
  }
  if (!Array.isArray(parsed.results)) {
    return bad("the search's answer had no results list")
  }
  if (parsed.error) {
    const error = parsed.error
    return bad(
      "the search failed: "
        + kiroSecretless(
          typeof error === "string" ? error : asRecord(error)?.message,
        ),
    )
  }
  const results: Array<Record<string, unknown>> = []
  const lines: Array<string> = []
  for (const raw of parsed.results) {
    const hit = asRecord(raw)
    if (!hit) continue
    let url: URL
    try {
      url = new URL(String(hit.url ?? ""))
    } catch {
      continue
    }
    if (!/^https?:$/.test(url.protocol)) continue
    if (
      hosted.allowed.length
      && !hosted.allowed.some((domain) => inKiroDomain(url, domain))
    )
      continue
    if (hosted.blocked.some((domain) => inKiroDomain(url, domain))) continue
    const title =
      typeof hit.title === "string" && hit.title.trim() ?
        hit.title.trim()
      : url.href
    const age =
      typeof hit.publishedDate === "string" && hit.publishedDate ?
        hit.publishedDate.slice(0, 64)
      : null
    results.push({
      type: "web_search_result",
      title,
      url: url.href,
      encrypted_content: "",
      page_age: age,
    })
    const snippet =
      typeof hit.snippet === "string" ? hit.snippet.trim().slice(0, 2000) : ""
    lines.push(
      `[${results.length}] ${title}\nURL: ${url.href}`
        + (age ? `\nPublished: ${age}` : "")
        + (snippet ? `\n${snippet}` : ""),
    )
    if (results.length >= KIRO_SEARCH_RESULTS) break
  }
  return {
    results,
    text: lines.length ? lines.join("\n\n") : "No results.",
  }
}

/** Search with Kiro's own web_search through InvokeMCP. */
export async function kiroWebSearch(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  query: string,
  hosted: KiroHostedSearch,
  signal?: AbortSignal,
): Promise<KiroSearchAnswer> {
  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    id: "1",
    method: "tools/call",
    ...(auth.profile ? { profileArn: auth.profile } : {}),
    params: { name: KIRO_SEARCH_NAME, arguments: { query } },
  }
  let response: Response
  try {
    await kiroWaitTurn(connection.id, signal)
    response = await kiroFetch(
      `${kiroRuntimeUrl(auth.region)}/`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          ...kiroSdkHeaders(auth),
          "amz-sdk-request": "attempt=1; max=3",
          "Content-Type": "application/x-amz-json-1.0",
          "x-amz-target": MCP_TARGET,
          ...(auth.profile ? { "x-amzn-kiro-profile-arn": auth.profile } : {}),
        },
      },
      { signal, proxyUrl: getConnectionProxyUrl(connection) },
      KIRO_SEARCH_TIMEOUT,
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      code: "unavailable",
      why:
        "the search service couldn't be reached: "
        + kiroSecretless(
          error instanceof Error ? error.message : String(error),
        ),
    }
  }
  if (response.status === 403) {
    await response.body?.cancel().catch(() => undefined)
    return { status: 403 }
  }
  let text: string | null
  try {
    text = await boundedRead(response, KIRO_SEARCH_BODY)
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      code: "unavailable",
      why:
        "the search service couldn't be reached: "
        + kiroSecretless(
          error instanceof Error ? error.message : String(error),
        ),
    }
  }
  if (!response.ok) {
    return {
      code: response.status === 429 ? "too_many_requests" : "unavailable",
      why: `the search service answered ${response.status}`,
    }
  }
  if (text === null) {
    return { code: "unavailable", why: "the search's answer was too long" }
  }
  return kiroSearchAnswer(text, hosted)
}
