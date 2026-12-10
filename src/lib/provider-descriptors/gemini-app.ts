import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "gemini-app-native",
  oauth: true,
  descriptor: {
    id: "gemini-app",
    name: "Gemini App",
    icon: "gemini",
    authMode: "oauth",
    presentation: {
      category: "popular",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.gemini-app.deviceHint",
      manualOAuthCallback: true,
    },
    features: ["quota", "cooldown", "oauth"],
    accountFields: OAUTH_ACCOUNT_FIELDS,
  },
})
