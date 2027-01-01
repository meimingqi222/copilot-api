import type { ProviderConnection } from "~/lib/provider-connections"

import snapshot from "~/lib/models-dev/snapshot.json"
import type { ModelsDevCatalog } from "~/lib/models-dev/types"
import { getModelsDevCatalog } from "~/lib/models-dev/client"
import { BUILTIN_PROVIDER_PRESETS } from "~/lib/provider-presets"
import {
  connectionProvider,
  isAccountManagedConnection,
} from "~/lib/provider-connections"
import { statsStore } from "~/lib/stats-store"

interface CatalogEndpoint {
  id: string
  api: URL
}

const endpointsCache = new WeakMap<ModelsDevCatalog, Array<CatalogEndpoint>>()

/**
 * Every catalog provider's billing endpoint. models.dev leaves `api` empty for
 * a few official providers (Vercel AI Gateway, Groq, OpenAI…); a built-in
 * preset whose id is that provider names the same vendor endpoint, so it
 * identifies the channel just as well as an `api` field would.
 */
function catalogEndpoints(catalog: ModelsDevCatalog): Array<CatalogEndpoint> {
  const cached = endpointsCache.get(catalog)
  if (cached) return cached
  const presetBases = new Map<string, string>()
  for (const preset of BUILTIN_PROVIDER_PRESETS) {
    if (preset.baseUrl && Object.hasOwn(catalog, preset.id)) {
      presetBases.set(preset.id, preset.baseUrl)
    }
  }
  const endpoints: Array<CatalogEndpoint> = []
  for (const [id, provider] of Object.entries(catalog)) {
    const api = provider.api ?? presetBases.get(id)
    if (!api) continue
    try {
      endpoints.push({ id, api: new URL(api) })
    } catch {
      // A malformed catalog URL cannot identify any billing channel.
    }
  }
  endpointsCache.set(catalog, endpoints)
  return endpoints
}

/** Match the billing endpoint, not the compatible wire protocol or model author. */
export function connectionPricingProvider(
  connection: ProviderConnection,
): string {
  if (isAccountManagedConnection(connection))
    return connectionProvider(connection)
  const catalog = getModelsDevCatalog() ?? snapshot.catalog
  let base: URL
  try {
    base = new URL(connection.baseUrl)
  } catch {
    return "unmatched-channel"
  }
  const matches: Array<{ id: string; length: number }> = []
  const path = base.pathname.replace(/\/$/, "")
  for (const { id, api } of catalogEndpoints(catalog)) {
    const prefix = api.pathname.replace(/\/$/, "")
    if (
      api.origin === base.origin
      && (path === prefix || path.startsWith(`${prefix}/`))
    ) {
      matches.push({ id, length: prefix.length })
    }
  }
  matches.sort((a, b) => b.length - a.length)
  const best = matches[0]
  if (!best || matches.filter((m) => m.length === best.length).length !== 1)
    return "unmatched-channel"
  return best.id
}

export function resolveConnectionModelPricing(
  connection: ProviderConnection,
  publicModel: string,
  upstreamModel?: string,
) {
  // A deliberate public override (including free) wins. Automatic lookup uses
  // the model actually sent upstream, so renamed public IDs cannot misprice it.
  const manual = statsStore.getManualModelPricing(publicModel)
  if (manual) return { ...manual, source: "manual" as const }
  const mapping = connection.models?.find((m) => m.publicId === publicModel)
  const native = mapping?.upstreamId ?? upstreamModel ?? publicModel
  return statsStore.resolveModelPricing(
    native,
    connectionPricingProvider(connection),
  )
}
