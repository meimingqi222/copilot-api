import type { ModelMapping } from "~/lib/provider-connections"
import { ompPassEndpointsOf } from "~/services/protocols/omp-pass-native"

/**
 * OMP Pass 的冷启动模型清单。
 *
 * 这里**只有免费池的默认模型**。这是 omp 自己的做法（`providers/stencil.kdl`
 * 的 `models "meta/muse-glimmer-1.5" { pricing-status "free" }`）：登录前
 * 只有一个能用的模型，登录后上游的 `GET /v1/models` 才给出这个账号真正
 * 能用的清单。
 *
 * 不在这里铺开全部模型，是因为上游按账号给清单：没有买 pass 的账号只拿到
 * 免费池那一部分（实测：未充值账号的清单里只有这一个模型）。铺开全部会让
 * 页面列出付费模型，而那些模型对没充值的账号一请求就被拒
 * （`403 grant_client_restricted`）。清单的真实来源是上游，种子只是开箱
 * 可用的那一个。
 */
interface Seed {
  id: string
  name: string
  vendor: string
  contextWindow: number
  /** 该模型支持的思考档位（弱到强）。 */
  efforts: Array<string>
}

const SEED_MODELS: Array<Seed> = [
  {
    id: "meta/muse-glimmer-1.5",
    name: "Muse Glimmer 1.5",
    vendor: "meta",
    contextWindow: 131072,
    // omp 的 `thinking-efforts`：省略 effort 时上游默认 xhigh，所以这里
    // 不写 minimal——上游模板只认这四档。
    efforts: ["low", "medium", "high", "xhigh"],
  },
]

export function getOmpPassFallbackModels(): Array<ModelMapping> {
  return SEED_MODELS.map((seed) => ({
    publicId: seed.id,
    upstreamId: seed.id,
    name: seed.name,
    vendor: seed.vendor,
    enabled: true,
    pickerEnabled: true,
    endpoints: ompPassEndpointsOf(seed.id),
    efforts: seed.efforts,
    metadata: { contextWindow: seed.contextWindow },
  }))
}
