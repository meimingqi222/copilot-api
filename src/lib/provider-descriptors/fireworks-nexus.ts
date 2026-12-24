import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

// Fireworks Nexus: an `fw_` API key (from `nexus login` or
// nexus.fireworks.ai/settings/api-keys). The plan's remaining usage is read
// from `/v1/accounts/{a}/users/{u}/nexusPlanUsage` (5-hour rolling window and
// monthly limit, as used percentages).
export const providerMetadata = defineProviderMetadata({
  protocol: "fireworks-nexus-native",
  oauth: false,
  planBased: true,
  credentials: {
    primaryKey: "apiKey",
    exportKeys: ["apiKey", "nexusUser"],
    contextStringKeys: ["nexusUser"],
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
  },
  descriptor: {
    id: "fireworks-nexus",
    name: "Fireworks Nexus",
    icon: "fireworks",
    authMode: "direct",
    features: ["quota", "cooldown", "native_messages", "native_responses"],
    presentation: {
      category: "popular",
      badgeKey: "accounts.badge.token",
      hintKey: "accounts.provider.fireworks-nexus.hint",
    },
    accountFields: [
      {
        key: "apiKey",
        type: "secret",
        labelKey: "accounts.provider.fireworks-nexus.apiKey",
        placeholder: "fw_...",
      },
      ...OAUTH_ACCOUNT_FIELDS,
    ],
  },
})
