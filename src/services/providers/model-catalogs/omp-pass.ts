import type { ModelMapping } from "~/lib/provider-connections"
import { ompPassEndpointsOf } from "~/services/protocols/omp-pass-native"

/**
 * OMP Pass 的冷启动模型清单。
 *
 * 这是 omp 自己的种子表（`providers/stencil.kdl`），登录前就能用；登录后
 * `GET /v1/models` 的实时清单会替换它。清单里的模型 id 带厂商前缀，
 * **前缀决定协议**：`openai/` 走 Responses，`anthropic/` 走 Messages，
 * 其余走 Chat Completions。
 */
interface Seed {
  id: string
  name: string
  vendor: string
  contextWindow: number
}

const SEED_MODELS: Array<Seed> = [
  {
    id: "google/gemini-4-neon",
    name: "Gemini 4 Neon",
    vendor: "google",
    contextWindow: 1048576,
  },
  {
    id: "google/gemini-4-carbon",
    name: "Gemini 4 Carbon",
    vendor: "google",
    contextWindow: 1048576,
  },
  {
    id: "google/gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    vendor: "google",
    contextWindow: 1048576,
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    vendor: "deepseek",
    contextWindow: 1048576,
  },
  {
    id: "anthropic/claude-opus-5-5",
    name: "Claude Opus 5.5",
    vendor: "anthropic",
    contextWindow: 1000000,
  },
  {
    id: "anthropic/claude-fable-5-2",
    name: "Claude Fable 5.2",
    vendor: "anthropic",
    contextWindow: 1000000,
  },
  {
    id: "anthropic/claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    vendor: "anthropic",
    contextWindow: 1000000,
  },
  {
    id: "anthropic/claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    vendor: "anthropic",
    contextWindow: 1000000,
  },
  {
    id: "openai/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    vendor: "openai",
    contextWindow: 1050000,
  },
  {
    id: "openai/gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    vendor: "openai",
    contextWindow: 1050000,
  },
  {
    id: "openai/gpt-6-astra",
    name: "GPT-6 Astra",
    vendor: "openai",
    contextWindow: 1050000,
  },
  {
    id: "openai/gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    vendor: "openai",
    contextWindow: 1050000,
  },
  {
    id: "openai/gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    vendor: "openai",
    contextWindow: 1050000,
  },
  {
    id: "openai/gpt-6-luna",
    name: "GPT-6 Luna",
    vendor: "openai",
    contextWindow: 1050000,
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
