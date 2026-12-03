/**
 * Step Plan 走 OpenAI Chat Completions 协议（`/step_plan/v1/chat/completions`）。
 *
 * 在通用 `openai-compatible` 转发上做三件 StepFun 专属的事：
 *
 * - 请求前把 baseUrl 归一到凭证签发区域的域名（导入的旧连接可能还带着
 *   默认的国内版地址，而 context.region 是国际版）；
 * - 模型发现只保留 Chat 可用的语言/路由模型，跳过语音模型；
 * - chat 请求按 StepCode 桌面端的方式出站：客户端身份头
 *   （`x-step-client: stepcode-desktop` 等）+ `x-stepcode-queue-id`
 *   排队准入。活动赠额只认桌面端计费域，缺了这组头会 402。
 */

import type {
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"

import type { ChatCompletionResponse } from "~/services/protocols/chat/types"

import { discoverJsonModels } from "./discover-models"
import { createOpenAICompatibleChatCompletion } from "./openai-compatible-chat"
import { buildBaseHeaders } from "./shared"
import type { ProtocolAdapter } from "./types"

import {
  resolveStepfunRegion,
  stepfunEffectiveBaseUrl,
} from "~/services/oauth/stepfun"
import { getStepfunFallbackModels } from "~/services/providers/model-catalogs/stepfun"
import {
  createStepfunModelSend,
  stepfunModelHeaders,
} from "~/services/stepfun/model-request"

const USABLE_MODEL_TYPES = new Set([
  "\u5927\u8BED\u8A00\u6A21\u578B",
  "\u8DEF\u7531\u6A21\u578B",
])

interface StepfunModelEntry {
  id?: unknown
  model_type?: unknown
  supported_protocols?: unknown
  max_input_tokens?: unknown
  max_output_tokens?: unknown
  enable_vision_input?: unknown
  enable_reason?: unknown
  reasoning_effort_support_list?: unknown
}

function stepfunModelMapping(
  entry: StepfunModelEntry,
): ModelMapping | undefined {
  const id = asTrimmedString(entry.id)
  if (!id) return undefined
  const modelType = asTrimmedString(entry.model_type)
  if (modelType && !USABLE_MODEL_TYPES.has(modelType)) return undefined
  if (
    Array.isArray(entry.supported_protocols)
    && !entry.supported_protocols.includes("chat")
  ) {
    return undefined
  }
  const contextWindow = asNumber(entry.max_input_tokens)
  const maxTokens = asNumber(entry.max_output_tokens)
  const efforts =
    Array.isArray(entry.reasoning_effort_support_list) ?
      entry.reasoning_effort_support_list.filter(
        (value): value is string =>
          typeof value === "string" && value.trim() !== "",
      )
    : []
  return {
    publicId: id,
    upstreamId: id,
    name: id,
    vendor: "stepfun",
    endpoints: ["chat"],
    enabled: true,
    pickerEnabled: true,
    ...(efforts.length > 0 ? { efforts } : {}),
    metadata: {
      ...(contextWindow !== undefined && contextWindow > 0 ?
        { contextWindow }
      : {}),
      ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
      ...(entry.enable_vision_input === true ? { vision: true } : {}),
      ...(entry.enable_reason === true ? { reasoning: true } : {}),
    },
  }
}

export async function discoverStepfunModels(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ModelMapping>> {
  const region = resolveStepfunRegion(connection)
  const fallback = getStepfunFallbackModels(region)
  const credential = connection.credentials.at(0)
  if (!credential) return fallback
  const effective: ProviderConnection = {
    ...connection,
    baseUrl: stepfunEffectiveBaseUrl(connection),
  }
  try {
    const body = (await discoverJsonModels<{ data?: Array<StepfunModelEntry> }>(
      {
        connection: effective,
        credential,
        signal,
        headers: buildBaseHeaders(effective, credential),
        providerLabel: "stepfun",
      },
    )) as { data?: Array<StepfunModelEntry> }
    const models = (Array.isArray(body.data) ? body.data : []).flatMap(
      (entry) => {
        const model = stepfunModelMapping(asRecord(entry) ?? {})
        return model ? [model] : []
      },
    )
    return models.length > 0 ? models : fallback
  } catch {
    return fallback
  }
}

export const stepfunNativeAdapter: ProtocolAdapter = {
  protocol: "stepfun-native",

  discoverModels({ connection, signal }) {
    return discoverStepfunModels(connection, signal)
  },

  async createChatCompletions(params) {
    const effective: ProviderConnection = {
      ...params.connection,
      baseUrl: stepfunEffectiveBaseUrl(params.connection),
      headers: stepfunModelHeaders(params.connection),
    }
    return createOpenAICompatibleChatCompletion(
      { ...params, connection: effective },
      {
        providerLabel: "stepfun-native",
        parseNonStream: (raw) => raw as unknown as ChatCompletionResponse,
        send: createStepfunModelSend(effective),
      },
    )
  },
}
