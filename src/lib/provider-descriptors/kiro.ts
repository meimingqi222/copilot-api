import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "kiro-native",
  oauth: true,
  credentials: {
    primaryKey: "accessToken",
    contextStringKeys: [
      "method",
      "loginProvider",
      "uid",
      "region",
      "profileArn",
      "profileArnUsEast1",
      "profileArnEuCentral1",
      "clientId",
      "clientSecret",
      "tokenURL",
      "scope",
      "source",
      "dbKey",
      "idePath",
      "email",
      "plan",
    ],
  },
  descriptor: {
    id: "kiro",
    name: "Kiro",
    icon: "kiro",
    authMode: "oauth",
    presentation: {
      category: "ide",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.kiro.hint",
      manualOAuthCallback: true,
      hasManualMode: true,
      importMethod: "pat",
    },
    features: [
      "quota",
      "cooldown",
      "native_messages",
      "oauth",
      "model_discovery",
    ],
    accountFields: [
      {
        key: "importCli",
        type: "checkbox",
        labelKey: "accounts.provider.kiro.importCli",
        descriptionKey: "accounts.provider.kiro.importCliHint",
      },
      ...OAUTH_ACCOUNT_FIELDS,
    ],
  },
})
