import type { ModelMapping } from "~/lib/provider-connections"
import { ompPassEndpointsOf } from "~/services/protocols/omp-pass-native"

/**
 * OMP Pass 的冷启动模型清单。
 *
 * 这里**只有默认模型**。这是 omp 自己的做法（`providers/stencil.kdl` 的
 * `default-model "deepseek/deepseek-v4.1-flash"`）：登录前只有一个能用的
 * 模型，登录后上游的 `GET /v1/models` 才给出这个账号真正能用的清单。
 *
 * 不在这里铺开全部模型，是因为上游按账号给清单：没买 pass 的账号只拿到
 * 免费池那一部分。铺开全部会让页面列出付费模型，而那些模型对没充值的
 * 账号一请求就被拒（`403 grant_client_restricted`）。清单的真实来源是
 * 上游，种子只是开箱可用的那一个。
 */
interface Seed {
  id: string
  name: string
  vendor: string
  contextWindow: number
}

const SEED_MODELS: Array<Seed> = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    vendor: "deepseek",
    contextWindow: 1048576,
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
    metadata: { contextWindow: seed.contextWindow },
  }))
}
