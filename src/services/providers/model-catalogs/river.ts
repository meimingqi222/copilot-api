import type { ModelMapping } from "~/lib/provider-connections"
import type { CatalogEntry } from "~/services/providers/model-catalogs/types"
import { toModelMappings } from "~/services/providers/model-catalogs/mapping"

/**
 * River 托管账号的回落目录：拉不到模型列表时的最小可用集。
 * 这两项是服务端公开 offer（GET /river-pilot/v1/offer）列出的免费模型，
 * id 即上游原生 id（Responses 线）。
 */
const RIVER_CATALOG: Array<CatalogEntry> = [
  {
    id: "moonshotai/Kimi-K3.1-Pro",
    name: "Kimi 3.1 Pro",
    // 服务端模型清单里两个免费模型的 owned_by 都是 "river"（决定官方
    // ownerDialects.river：档位 low/high/max 等）。
    vendor: "river",
    supportedEndpoints: ["/v1/responses"],
    efforts: ["low", "high", "max"],
  },
  {
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    vendor: "river",
    supportedEndpoints: ["/v1/responses"],
    efforts: ["low", "high", "max"],
  },
]

export function getRiverFallbackModels(): Array<ModelMapping> {
  return toModelMappings(RIVER_CATALOG)
}
