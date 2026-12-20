import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "omp-pass-native",
  oauth: true,
  planBased: true,
  credentials: {
    primaryKey: "accessToken",
    requiredContextKeys: ["refreshToken"],
  },
  descriptor: {
    id: "omp-pass",
    presentation: {
      category: "ide",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.omp-pass.deviceHint",
    },
    name: "OMP Pass",
    icon: "omp",
    authMode: "oauth",
    features: [
      "quota",
      "cooldown",
      "native_messages",
      "native_responses",
      "oauth",
      "model_discovery",
    ],
    accountFields: OAUTH_ACCOUNT_FIELDS,
  },
})
