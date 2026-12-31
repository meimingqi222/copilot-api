import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "river-native",
  oauth: true,
  credentials: {
    primaryKey: "accessToken",
    contextStringKeys: [
      "refreshToken",
      "expiresAt",
      "oauthAccountId",
      "email",
      "riverSignInId",
      "riverBuild",
    ],
  },
  descriptor: {
    id: "river",
    name: "River",
    icon: "wind",
    authMode: "oauth",
    presentation: {
      category: "popular",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.river.hint",
      manualOAuthCallback: true,
      hasManualMode: true,
      importMethod: "pat",
    },
    features: [
      "quota",
      "cooldown",
      "native_responses",
      "native_messages",
      "oauth",
      "model_discovery",
    ],
    accountFields: [
      {
        key: "importCli",
        type: "checkbox",
        labelKey: "accounts.provider.river.importCli",
        descriptionKey: "accounts.provider.river.importCliHint",
      },
      ...OAUTH_ACCOUNT_FIELDS,
    ],
  },
})
