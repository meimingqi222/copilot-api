/**
 * Fireworks Nexus Native Protocol Adapter。
 *
 * Nexus 的 Chat、Responses 与 Anthropic Messages 共用
 * `https://api.fireworks.ai/inference/v1`（`joinUrl` 对 `/messages` 等路径
 * 不再重复注入 `/v1`），鉴权 `Authorization: Bearer fw_…`。不重新实现 wire：
 * 改写 baseUrl 与鉴权后委托给既有 compatible adapter。
 *
 * 模型目录来自上游 `GET /models`。目录里混着当前 key 无权调用的条目
 * （spot router 一律 403、下架的 base model 404），所以发现时对每个 chat
 * 模型发一个 `max_tokens: 1` 的探针请求，只剔除明确被拒（401/403/404）的
 * 条目；限流/5xx/超时这类临时状态不当作模型不可用。
 */

import { asNumber, asRecord } from "~/lib/json-shape"
import type {
  ApiCredential,
  ModelEndpoint,
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { performanceFetch as fetch } from "~/lib/upstream-performance"
import { FIREWORKS_NEXUS_BASE } from "~/services/fireworks-nexus/client"
import { anthropicCompatibleAdapter } from "./anthropic-compatible"
import { openAICompatibleAdapter } from "./openai-compatible"
import { openAIResponsesCompatibleAdapter } from "./openai-responses"
import { createRewrittenAdapter } from "./rewritten-adapter"
import {
  buildBaseHeaders,
  connectionFetchInit,
  handleUpstreamFailure,
  joinUrl,
} from "./shared"

const NEXUS_RESOURCE_PREFIXES = [
  "accounts/fireworks/models/",
  "accounts/fireworks/routers/",
]
const PROBE_CONCURRENCY = 16
const PROBE_TIMEOUT_MS = 8_000
const DEFAULT_CONTEXT_WINDOW = 1_048_575
const NEXUS_ENDPOINTS: Array<ModelEndpoint> = ["chat", "responses", "messages"]

/** A saved base (e.g. us.api.fireworks.ai for US residency) wins. */
function fireworksNexusBaseUrl(connection: ProviderConnection): string {
  return connection.baseUrl.trim() || FIREWORKS_NEXUS_BASE
}

function withFireworksNexus(
  connection: ProviderConnection,
  credential: ApiCredential,
): { connection: ProviderConnection; credential: ApiCredential } {
  return {
    connection: { ...connection, baseUrl: fireworksNexusBaseUrl(connection) },
    credential: { ...credential, authMode: "bearer" },
  }
}

function nexusAutoMapping(): ModelMapping {
  return {
    publicId: "auto",
    upstreamId: "auto",
    name: "Nexus Auto",
    vendor: "fireworks-nexus",
    endpoints: [...NEXUS_ENDPOINTS],
    enabled: true,
    pickerEnabled: true,
    metadata: {
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: 131_072,
      inputModalities: ["text", "image"],
      supportsVision: true,
    },
  }
}

/** Fallback when upstream discovery fails: Nexus's default router. */
export function fireworksNexusModels(): Array<ModelMapping> {
  return [nexusAutoMapping()]
}

interface NexusCatalogModel {
  upstreamId: string
  publicId: string
  contextWindow?: number
  supportsVision: boolean
}

function shortNexusModelId(upstreamId: string): string {
  for (const prefix of NEXUS_RESOURCE_PREFIXES) {
    if (upstreamId.startsWith(prefix)) return upstreamId.slice(prefix.length)
  }
  return upstreamId
}

function parseNexusCatalog(body: unknown): Array<NexusCatalogModel> {
  const rows = asRecord(body)?.data
  if (!Array.isArray(rows)) return []
  const entries = rows.flatMap((raw) => {
    const row = asRecord(raw)
    const upstreamId = typeof row?.id === "string" ? row.id.trim() : ""
    if (!upstreamId) return []
    // EMBEDDING_MODEL 条目也声明 supports_chat=true，但它们不在本 adapter
    // 的 chat/responses/messages 三条 wire 上，别放进模型列表。
    if (row?.kind === "EMBEDDING_MODEL") return []
    if (row?.supports_chat === false) return []
    const contextWindow = asNumber(row?.context_length)
    return [
      {
        upstreamId,
        shortId: shortNexusModelId(upstreamId),
        ...(contextWindow !== undefined && contextWindow > 0 ?
          { contextWindow }
        : {}),
        supportsVision: row?.supports_image_input === true,
      },
    ]
  })
  // 短名撞车时退回完整上游 id，避免两个模型共用一个 publicId。
  const shortCounts = new Map<string, number>()
  for (const entry of entries) {
    shortCounts.set(entry.shortId, (shortCounts.get(entry.shortId) ?? 0) + 1)
  }
  return entries.map(({ shortId, ...entry }) => ({
    ...entry,
    publicId: (shortCounts.get(shortId) ?? 0) > 1 ? entry.upstreamId : shortId,
  }))
}

type ProbeVerdict = "usable" | "unusable" | "unknown"

async function probeNexusModel(input: {
  connection: ProviderConnection
  credential: ApiCredential
  signal?: AbortSignal
  upstreamId: string
}): Promise<ProbeVerdict> {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const signal =
    input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  const credential: ApiCredential = { ...input.credential, authMode: "bearer" }
  try {
    const response = await fetch(
      joinUrl(fireworksNexusBaseUrl(input.connection), "/chat/completions"),
      connectionFetchInit(input.connection, {
        method: "POST",
        headers: buildBaseHeaders(input.connection, credential),
        body: JSON.stringify({
          model: input.upstreamId,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 1,
          stream: false,
        }),
        signal,
      }),
    )
    await response.body?.cancel().catch(() => {})
    if (response.ok) return "usable"
    if (
      response.status === 401
      || response.status === 403
      || response.status === 404
    ) {
      return "unusable"
    }
    return "unknown"
  } catch (error) {
    if (input.signal?.aborted) throw error
    return "unknown"
  }
}

async function filterUsableNexusModels(input: {
  connection: ProviderConnection
  credential: ApiCredential
  signal?: AbortSignal
  models: Array<NexusCatalogModel>
}): Promise<Array<NexusCatalogModel>> {
  const usable = new Set<string>()
  let next = 0
  const worker = async () => {
    while (next < input.models.length) {
      const model = input.models[next++]
      if (!model) continue
      const verdict = await probeNexusModel({
        connection: input.connection,
        credential: input.credential,
        signal: input.signal,
        upstreamId: model.upstreamId,
      })
      if (verdict !== "unusable") usable.add(model.upstreamId)
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(PROBE_CONCURRENCY, input.models.length) },
      () => worker(),
    ),
  )
  return input.models.filter((model) => usable.has(model.upstreamId))
}

function nexusModelMapping(model: NexusCatalogModel): ModelMapping {
  const inputModalities = model.supportsVision ? ["text", "image"] : ["text"]
  return {
    publicId: model.publicId,
    upstreamId: model.upstreamId,
    name: model.upstreamId === "auto" ? "Nexus Auto" : model.publicId,
    vendor: "fireworks-nexus",
    endpoints: [...NEXUS_ENDPOINTS],
    enabled: true,
    pickerEnabled: true,
    metadata: {
      contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      inputModalities,
      supportsVision: model.supportsVision,
    },
  }
}

async function discoverFireworksNexusModels({
  connection,
  credential,
  signal,
}: {
  connection: ProviderConnection
  credential: ApiCredential
  signal?: AbortSignal
}): Promise<Array<ModelMapping>> {
  const bearer: ApiCredential = { ...credential, authMode: "bearer" }
  const response = await fetch(
    joinUrl(fireworksNexusBaseUrl(connection), "/models"),
    connectionFetchInit(connection, {
      headers: buildBaseHeaders(connection, bearer),
      signal,
    }),
  )
  if (!response.ok) {
    await handleUpstreamFailure(
      response,
      credential,
      "Failed to discover models",
      "fireworks-nexus",
    )
  }
  const catalog = parseNexusCatalog(await response.json())
  if (catalog.length === 0) return fireworksNexusModels()
  const usable = await filterUsableNexusModels({
    connection,
    credential,
    signal,
    models: catalog,
  })
  if (usable.length === 0) return fireworksNexusModels()
  return usable.map(nexusModelMapping)
}

export const fireworksNexusNativeAdapter = createRewrittenAdapter({
  protocol: "fireworks-nexus-native",

  rewrite: (_wire, { connection, credential }) =>
    withFireworksNexus(connection, credential),

  wires: ["chat", "responses", "messages"],
  adapters: () => ({
    chat: openAICompatibleAdapter,
    responses: openAIResponsesCompatibleAdapter,
    messages: anthropicCompatibleAdapter,
  }),

  discoverModels: discoverFireworksNexusModels,
})
