import { asNumber, asRecord } from "~/lib/json-shape"
import type {
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { getKiroFallbackModels } from "~/services/providers/model-catalogs/kiro"

import { markKiroRegionRefused, resolveKiroAuth } from "./account"
import {
  KIRO_BUDGETS,
  KIRO_THINKING_LEVELS,
  kiroIsThinksModel,
} from "./constants"
import { KiroError, kiroControlCall, kiroManagementCall } from "./http"
import type {
  KiroAuthContext,
  KiroFetchOptions,
  KiroModel,
  KiroNativeSettings,
} from "./types"

const CATALOG_TTL = 10 * 60 * 1000
const natives = new Map<string, KiroNativeSettings | undefined>()
const catalogLookups = new Map<
  string,
  {
    until: number
    models: Map<string, KiroNativeSettings | undefined>
    pending?: Promise<void>
  }
>()

export function resetKiroModelCachesForTest(): void {
  natives.clear()
  catalogLookups.clear()
}

function nativeOf(schema: unknown): KiroNativeSettings | undefined {
  const record = asRecord(schema)
  if (!record) return undefined
  const properties = asRecord(record.properties)
  if (!properties) return undefined
  const thinking = asRecord(properties.thinking)
  const thinkingProperties = asRecord(thinking?.properties)
  const type = asRecord(thinkingProperties?.type)
  const types = Array.isArray(type?.enum) ? type.enum : []
  const adaptive = types.includes("adaptive")
  for (const path of ["output_config", "reasoning"] as const) {
    const pathProperties = asRecord(asRecord(properties[path])?.properties)
    const effort = asRecord(pathProperties?.effort)
    const levels =
      Array.isArray(effort?.enum) ?
        effort.enum.filter((item): item is string => typeof item === "string")
      : []
    if (levels.length && (adaptive || path === "reasoning")) {
      return { path, levels, adaptive }
    }
  }
  return undefined
}

export function kiroRateOf(model: Record<string, unknown>): number | undefined {
  const multiplier = model.rateMultiplier
  if (
    typeof multiplier !== "number"
    || !Number.isFinite(multiplier)
    || multiplier <= 0
  )
    return undefined
  return String(model.rateUnit ?? "").toLowerCase() === "credit" ?
      multiplier
    : undefined
}

function parseModels(out: Record<string, unknown>): KiroModel[] {
  const list: KiroModel[] = []
  const defaultModel = asRecord(out.defaultModel)
  const defaultId =
    typeof defaultModel?.modelId === "string" ? defaultModel.modelId : ""
  const rawModels = Array.isArray(out.models) ? out.models : []
  for (const raw of rawModels) {
    const model = asRecord(raw)
    const id = typeof model?.modelId === "string" ? model.modelId : ""
    if (!id) continue
    const name =
      (
        typeof model?.modelName === "string"
        && model.modelName
        && model.modelName !== id
      ) ?
        model.modelName
      : id === "auto" ? "Auto"
      : id
    const limits = asRecord(model?.tokenLimits)
    const inputTypes =
      Array.isArray(model?.supportedInputTypes) ? model.supportedInputTypes : []
    const rate = kiroRateOf(model!)
    const parsed: KiroModel = {
      id,
      name,
      context: asNumber(limits?.maxInputTokens) ?? 0,
      output: asNumber(limits?.maxOutputTokens) ?? 0,
      images: inputTypes.some((item) => String(item).toUpperCase() === "IMAGE"),
      native: nativeOf(model?.additionalModelRequestFieldsSchema),
      ...(rate ? { rate } : {}),
    }
    if (id === defaultId) list.unshift(parsed)
    else list.push(parsed)
  }
  if (list.length === 0) throw new Error("Kiro listed no models")
  for (const model of list) natives.set(model.id, model.native)
  return list
}

async function keyModels(
  auth: KiroAuthContext,
  options?: KiroFetchOptions,
): Promise<Record<string, unknown>> {
  const out: { models: Array<unknown>; defaultModel?: unknown } = { models: [] }
  let next: string | undefined
  for (let page = 0; page < 20; page++) {
    const response = await kiroControlCall(
      auth,
      "KiroControlPlaneBearerService.ListAvailableModels",
      { origin: "KIRO_CLI", ...(next ? { nextToken: next } : {}) },
      { origin: "KIRO_CLI" },
      options,
    )
    const models = Array.isArray(response.models) ? response.models : []
    out.models.push(...models)
    if (out.defaultModel === undefined && response.defaultModel !== undefined) {
      out.defaultModel = response.defaultModel
    }
    next =
      typeof response.nextToken === "string" ? response.nextToken : undefined
    if (!next) break
  }
  return out
}

export async function listKiroModels(
  auth: KiroAuthContext,
  options?: KiroFetchOptions,
): Promise<KiroModel[]> {
  const out =
    auth.tokenType === "API_KEY" ?
      await keyModels(auth, options)
    : await kiroManagementCall(
        auth,
        "List-Available-Models",
        { origin: "KIRO_CLI", profileArn: auth.profile },
        null,
        options,
      )
  return parseModels(out)
}

async function listModelsForConnection(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<KiroModel[]> {
  const credential = connection.credentials[0]
  if (!credential) throw new Error("Kiro connection has no credential")
  let auth = await resolveKiroAuth(connection, credential, { signal })
  try {
    return await listKiroModels(auth, { signal })
  } catch (error) {
    if (!(error instanceof KiroError) || error.status !== 403) throw error
  }
  auth = await resolveKiroAuth(connection, credential, {
    forceRefresh: true,
    failedAccessToken: auth.token,
    signal,
  })
  try {
    return await listKiroModels(auth, { signal })
  } catch (error) {
    if (!(error instanceof KiroError) || error.status !== 403 || !auth.key)
      throw error
    markKiroRegionRefused(auth.key, auth.region)
    const next = await resolveKiroAuth(connection, credential, { signal })
    if (next.region === auth.region) throw error
    return listKiroModels(next, { signal })
  }
}

function modelEfforts(model: KiroModel): Array<string> | undefined {
  if (model.native?.levels.length) return [...model.native.levels]
  if (kiroIsThinksModel(model.id)) return [...KIRO_THINKING_LEVELS]
  return undefined
}

function toMapping(model: KiroModel): ModelMapping {
  const efforts = modelEfforts(model)
  return {
    publicId: model.id,
    upstreamId: model.id,
    name: model.name,
    vendor: "kiro",
    endpoints: ["messages"],
    enabled: true,
    pickerEnabled: true,
    ...(efforts ? { efforts } : {}),
    metadata: {
      ...(model.context > 0 ? { contextWindow: model.context } : {}),
      ...(model.output > 0 ? { outputLimit: model.output } : {}),
      ...(model.images ? { supportsImages: true } : {}),
      ...(efforts ? { reasoning: true } : {}),
      ...(model.native ? { kiroNative: model.native } : {}),
      ...(model.rate ? { kiroRate: model.rate } : {}),
    },
  }
}

export async function discoverKiroModels(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ModelMapping>> {
  try {
    const models = await listModelsForConnection(connection, signal)
    return models.map(toMapping)
  } catch {
    // Keep the account's last list rather than replacing it with Auto alone.
    if (connection.models && connection.models.length > 0) {
      return connection.models
    }
    return getKiroFallbackModels()
  }
}

/** Optional request-time native settings, cached per account and region. */
export async function loadKiroModelCatalog(
  connection: ProviderConnection,
  auth: KiroAuthContext,
  signal?: AbortSignal,
): Promise<Map<string, KiroNativeSettings | undefined>> {
  const key = [connection.id, auth.key ?? "", auth.profile, auth.region].join(
    "|",
  )
  let lookup = catalogLookups.get(key)
  if (!lookup || lookup.until <= Date.now()) {
    const current = {
      until: Date.now() + CATALOG_TTL,
      models:
        lookup?.models ?? new Map<string, KiroNativeSettings | undefined>(),
      pending: undefined as Promise<void> | undefined,
    }
    current.pending = listKiroModels(auth, { signal })
      .then((models) => {
        current.models = new Map(
          models.map((model) => [model.id, model.native]),
        )
      })
      .catch(() => undefined)
      .finally(() => {
        current.pending = undefined
      })
    catalogLookups.set(key, current)
    lookup = current
  }
  if (lookup.pending) await lookup.pending
  return lookup.models
}

/** Request-time native settings fallback from the last listed catalog. */
export function kiroNativeSettingsFor(
  model: string,
  catalog?: Map<string, KiroNativeSettings | undefined>,
): KiroNativeSettings | undefined {
  return catalog ? catalog.get(model) : natives.get(model)
}

export function kiroThinkingBudgetFor(
  request: {
    output_config?: { effort?: string | null }
    thinking?: { type?: string; budget_tokens?: number }
  },
  model: string,
): number {
  const effort = request.output_config?.effort ?? ""
  const on =
    request.thinking?.type === "enabled"
    || request.thinking?.type === "adaptive"
  if (!on || !kiroIsThinksModel(model.toLowerCase())) return 0
  const budget = KIRO_BUDGETS[effort]
  if (budget) return budget
  if (
    !effort
    && typeof request.thinking?.budget_tokens === "number"
    && request.thinking.budget_tokens > 0
  )
    return request.thinking.budget_tokens
  return 20000
}
