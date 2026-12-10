import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "croli-native",
  oauth: true,
  credentials: {
    primaryKey: "accessToken",
    // The device key signs every chat request; without it the account
    // must register another of its three device slots.
    requiredContextKeys: ["croliDeviceKey", "deviceId"],
    defaultBaseUrl: "https://ds.croli.net/v1",
  },
  descriptor: {
    id: "croli",
    name: "Croli",
    icon: "bot",
    authMode: "oauth",
    presentation: {
      category: "domestic",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.croli.deviceHint",
      manualOAuthCallback: true,
    },
    features: ["quota", "cooldown", "oauth", "model_discovery"],
    accountFields: OAUTH_ACCOUNT_FIELDS,
  },
})
