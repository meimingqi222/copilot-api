import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"
import type { ProviderFieldSchema } from "~/lib/provider-descriptors/types"

const STEPFUN_ACCOUNT_FIELDS: Array<ProviderFieldSchema> = [
  {
    key: "region",
    type: "select",
    labelKey: "accounts.provider.stepfun.fields.region",
    descriptionKey: "accounts.provider.stepfun.fields.regionHint",
    required: true,
    options: [
      { label: "国内版 (platform.stepfun.com)", value: "cn" },
      { label: "国际版 (platform.stepfun.ai)", value: "global" },
    ],
  },
  ...OAUTH_ACCOUNT_FIELDS,
]

export const providerMetadata = defineProviderMetadata({
  protocol: "stepfun-native",
  oauth: true,
  planBased: true,
  credentials: {
    // 主凭据沿用 OAuth 默认的 accessToken（Step Plan 的推理 API key）。
    // 网页会话单独放在 sessionAccessToken，避免与推理凭据互相覆盖。
    primaryKey: "accessToken",
    contextStringKeys: ["region", "sessionAccessToken", "appId"],
    contextValueKeys: ["sessionExpiresAt"],
    defaultBaseUrl: "https://api.stepfun.com/step_plan/v1",
  },
  descriptor: {
    id: "stepfun",
    presentation: {
      category: "ide",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.stepfun.deviceHint",
    },
    name: "StepCode (Step Plan)",
    icon: "stepfun",
    authMode: "oauth",
    features: ["quota", "cooldown", "oauth", "model_discovery", "device_flow"],
    accountFields: STEPFUN_ACCOUNT_FIELDS,
  },
})
