import type { ModelMapping } from "~/lib/provider-connections"
import type { CatalogEntry } from "~/services/providers/model-catalogs/types"
import { toModelMappings } from "~/services/providers/model-catalogs/mapping"

import type { StepfunRegion } from "~/services/oauth/stepfun"

/**
 * Step Plan 的离线模型表，包含官方文档中的正式版 Step 5。
 *
 * 在线发现是权威来源；这张表只在上游 `/models` 不可用时兜底。两个区域的
 * 套餐模型略有差异：国内版多一个 `step-router-v1`。
 */
const STEPFUN_CN_MODELS: Array<CatalogEntry> = [
  {
    id: "step-5",
    name: "Step 5",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
  {
    id: "step-5-preview",
    name: "Step 5 Preview",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
  {
    id: "step-3.7-flash",
    name: "Step 3.7 Flash",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
  {
    id: "step-router-v1",
    name: "Step Router v1",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
  {
    id: "step-3.5-flash-2603",
    name: "Step 3.5 Flash 2603",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
  {
    id: "step-3.5-flash",
    name: "Step 3.5 Flash",
    vendor: "stepfun",
    supportedEndpoints: ["/v1/chat/completions"],
  },
]

const STEPFUN_GLOBAL_MODELS: Array<CatalogEntry> = STEPFUN_CN_MODELS.filter(
  (model) => model.id !== "step-router-v1",
)

export function getStepfunFallbackModels(
  region: StepfunRegion,
): Array<ModelMapping> {
  return toModelMappings(
    region === "global" ? STEPFUN_GLOBAL_MODELS : STEPFUN_CN_MODELS,
  )
}
