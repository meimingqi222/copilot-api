import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

// An OpenKodo account is a long-lived `ok_live_` API key; there is no OAuth.
export const providerMetadata = defineProviderMetadata({
  protocol: "openkodo-native",
  oauth: false,
  planBased: true,
  credentials: {
    primaryKey: "apiKey",
    exportKeys: ["apiKey"],
    defaultBaseUrl: "https://api.openkodo.dev/v1",
  },
  descriptor: {
    id: "openkodo",
    name: "OpenKodo",
    icon: "key",
    authMode: "direct",
    features: ["quota", "cooldown", "model_discovery", "model_scoped_quota"],
    presentation: {
      category: "popular",
      badgeKey: "accounts.badge.token",
      hintKey: "accounts.provider.openkodo.hint",
    },
    accountFields: [
      {
        key: "apiKey",
        type: "secret",
        labelKey: "accounts.provider.openkodo.apiKey",
        placeholder: "ok_live_…",
      },
      ...OAUTH_ACCOUNT_FIELDS,
    ],
  },
})
