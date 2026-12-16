/**
 * OpenKodo（openkodo.dev）：`ok_live_` API key，无 OAuth、无刷新。
 *
 * 对照官方 Magpie 插件 `openkodo`（npm 0.3.6）：
 * - 推理：`{base}/chat/completions`、`/responses`、`/messages` 共用 `/v1` base；
 * - 额度：`GET /api/plugin/usage`（Bearer），401 即 key 失效；
 * - 模型：账号 `GET {base}/models` 给可用 ID 与思考档位，公开目录
 *   `GET /api/public/models` 给上下文、模态与能力，两者按 ID 合并。
 */
import { asRecord } from "~/lib/json-shape"
import type {
  ModelEndpoint,
  ModelMapping,
} from "~/lib/provider-connections/types"
import { HTTPError } from "~/lib/error"
import { oauthFetch, type OAuthFetchOptions } from "~/services/oauth/fetch"

export const OPENKODO_BASE = "https://api.openkodo.dev/v1"
const OPENKODO_USAGE = "https://api.openkodo.dev/api/plugin/usage"
const OPENKODO_PUBLIC_MODELS = "https://api.openkodo.dev/api/public/models"
export const OPENKODO_KEY_PREFIX = "ok_live_"

type Row = Record<string, unknown>

export async function fetchOpenKodoUsage(
  key: string,
  options: OAuthFetchOptions = {},
): Promise<Row> {
  const response = await oauthFetch(
    OPENKODO_USAGE,
    {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(15_000),
    },
    options,
  )
  const text = await response.text()
  if (!response.ok) {
    throw new HTTPError(
      `OpenKodo usage failed (${response.status})`,
      new Response(text, { status: response.status }),
      text,
    )
  }
  const body = asRecord(JSON.parse(text) as unknown)
  if (!body) throw new Error("OpenKodo usage response was not valid")
  return body
}

async function fetchModelRows(
  url: string,
  headers: Record<string, string>,
  options: OAuthFetchOptions,
): Promise<Array<Row>> {
  const response = await oauthFetch(url, { headers }, options)
  if (!response.ok) {
    throw new Error(`OpenKodo model list failed (${response.status})`)
  }
  const body = asRecord(await response.json())
  const rows = body?.data ?? body?.models
  if (!Array.isArray(rows)) throw new Error("OpenKodo model list was not valid")
  return rows.filter((row): row is Row => Boolean(modelId(asRecord(row))))
}

function modelId(row: Row | undefined): string | undefined {
  for (const key of ["code", "id"] as const) {
    const value = row?.[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

function hasCapability(row: Row, name: string): boolean {
  const caps = row.capabilities
  if (Array.isArray(caps)) return caps.map(String).includes(name)
  return asRecord(caps)?.[name] === true
}

/** Account fields win, except null or blank ones (the plugin's mergeModel). */
function mergeRow(catalog: Row | undefined, account: Row): Row {
  const out: Row = { ...catalog }
  for (const [key, value] of Object.entries(account)) {
    if (value === null || value === undefined) continue
    if (typeof value === "string" && !value.trim()) continue
    out[key] = value
  }
  return out
}

function isUsable(row: Row): boolean {
  const kind = typeof row.kind === "string" ? row.kind.trim() : ""
  return (
    (!kind || kind === "chat")
    && row.is_active !== false
    && row.coming_soon !== true
  )
}

function positive(...values: Array<unknown>): number | undefined {
  for (const value of values) {
    const n = Number(value)
    if (value !== null && value !== "" && Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function inputModalities(row: Row): Array<string> {
  const declared = asRecord(row.architecture)?.input_modalities
  const input =
    Array.isArray(declared) ? declared.map(String).filter(Boolean) : []
  if (
    (hasCapability(row, "vision") || hasCapability(row, "image"))
    && !input.includes("image")
  )
    input.push("image")
  if (!input.includes("text")) input.unshift("text")
  return input
}

function openKodoModelMapping(row: Row): ModelMapping | undefined {
  const id = modelId(row)
  if (!id || !isUsable(row)) return undefined
  const declared = asRecord(row.reasoning)?.efforts ?? row.reasoning_efforts
  const efforts =
    Array.isArray(declared) ?
      [
        ...new Set(
          declared.filter(
            (e): e is string => typeof e === "string" && Boolean(e.trim()),
          ),
        ),
      ]
    : []
  const endpoints: Array<ModelEndpoint> = ["chat"]
  if (hasCapability(row, "responses")) endpoints.push("responses")
  if (hasCapability(row, "anthropic")) endpoints.push("messages")
  const modalities = inputModalities(row)
  const limit = asRecord(row.limit)
  return {
    publicId: id,
    upstreamId: id,
    name: typeof row.name === "string" && row.name.trim() ? row.name : id,
    vendor: "openkodo",
    endpoints,
    enabled: true,
    pickerEnabled: true,
    ...(efforts.length ? { efforts } : {}),
    metadata: {
      contextWindow:
        positive(row.context_length, limit?.context, row.context_window)
        ?? 1_000_000,
      maxOutputTokens:
        positive(
          row.max_completion_tokens,
          row.max_output_tokens,
          limit?.output,
          row.max_output,
        ) ?? 131_072,
      inputModalities: modalities,
      supportsVision: modalities.includes("image"),
    },
  }
}

/** The account list decides which IDs exist; the public catalog fills details. */
export async function discoverOpenKodoModels(
  key: string,
  baseUrl: string,
  options: OAuthFetchOptions = {},
): Promise<Array<ModelMapping>> {
  const accept = { accept: "application/json" }
  const requestOptions: OAuthFetchOptions = {
    ...options,
    signal: options.signal ?? AbortSignal.timeout(15_000),
  }
  const [account, catalog] = await Promise.allSettled([
    fetchModelRows(
      `${baseUrl.replace(/\/+$/, "")}/models`,
      { ...accept, authorization: `Bearer ${key}` },
      requestOptions,
    ),
    fetchModelRows(OPENKODO_PUBLIC_MODELS, accept, requestOptions),
  ])
  const accountRows = account.status === "fulfilled" ? account.value : []
  const catalogRows = catalog.status === "fulfilled" ? catalog.value : []
  const byId = new Map(catalogRows.map((row) => [modelId(row), row]))
  const rows = accountRows.length ? accountRows : catalogRows
  if (!rows.length) {
    throw new Error("OpenKodo model list was empty or unavailable")
  }
  return rows
    .map((row) => openKodoModelMapping(mergeRow(byId.get(modelId(row)), row)))
    .filter((mapping): mapping is ModelMapping => mapping !== undefined)
}
