import { defineProviderMetadata } from "~/lib/provider-descriptors/metadata"
import { OAUTH_ACCOUNT_FIELDS } from "~/lib/provider-descriptors/shared"

export const providerMetadata = defineProviderMetadata({
  protocol: "aws-quick-native",
  oauth: true,
  credentials: {
    // credential.value is the OIDC id_token the chat WebSocket takes as
    // `token`; the dynamic OIDC client and tenant cell are needed to refresh
    // it and to reach the account's own data plane.
    primaryKey: "accessToken",
    requiredContextKeys: ["clientId", "tenantUrl"],
    contextStringKeys: [
      "clientSecret",
      "issuerUrl",
      "idcRegion",
      "wsHost",
      "actorArn",
      "awsAccountId",
      "email",
      "oidcAccessToken",
    ],
  },
  descriptor: {
    id: "aws-quick",
    presentation: {
      category: "popular",
      badgeKey: "accounts.badge.oauth",
      hintKey: "accounts.provider.aws-quick.hint",
      manualOAuthCallback: true,
    },
    name: "Amazon Quick",
    icon: "cloud",
    authMode: "oauth",
    features: ["quota", "cooldown", "oauth"],
    accountFields: OAUTH_ACCOUNT_FIELDS,
  },
})
