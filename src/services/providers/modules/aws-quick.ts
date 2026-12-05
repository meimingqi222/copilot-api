import {
  advanceQuickOAuth,
  applyQuickLogin,
  createQuickOAuthStart,
  exchangeQuickCode,
  QUICK_CALLBACK_PORT,
  refreshQuickTokens,
} from "~/services/aws-quick/oauth"
import { getCredentialContextString } from "~/lib/provider-connections"
import { writeCredManTokens } from "~/services/aws-quick/desktop"
import { fetchQuickQuota } from "~/services/aws-quick/quota"
import {
  applyFlowSettingsToConnection,
  createOAuthConnection,
  flowFetchOptions,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import { awsQuickNativeAdapter } from "~/services/protocols/aws-quick-native"
import { awsQuickAccountCreation } from "~/services/providers/account-creation/aws-quick"
import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import { toModelMappings } from "~/services/providers/model-catalogs/mapping"
import type { OAuthCallbackConfig } from "~/services/providers/callbacks/types"
import type { ProviderModule } from "~/services/providers/module"
import { defineOAuthProviderModule } from "~/services/providers/modules/define"

/** Quick's models are its agent modes; the upstream id is the mode name. */
function quickModels() {
  return toModelMappings(
    (
      [
        ["fast", "Quick Fast"],
        ["balanced", "Quick Balanced"],
        ["smart", "Quick Smart"],
        ["advanced", "Quick Advanced"],
      ] as const
    ).map(([mode, name]) => ({
      id: `quick-${mode}`,
      upstreamId: mode,
      name,
      vendor: "aws-quick",
      supportedEndpoints: ["/v1/chat/completions"],
    })),
  )
}

// Hop 2 lands on the loopback root with code/state, like the desktop app.
// Built on first use (oauth.ts may still be initializing in an import cycle)
// and then shared, since hosts compare the config by identity.
let callbackConfig: OAuthCallbackConfig | undefined
function awsQuickCallbackConfig(): OAuthCallbackConfig {
  callbackConfig ??= {
    port: QUICK_CALLBACK_PORT,
    hostname: "127.0.0.1",
    callbackPath: "/",
    providerLabel: "Amazon Quick",
    combineIntoCode: true,
  }
  return callbackConfig
}

const awsQuickStrategy: OAuthProviderStrategy = {
  flowType: "callback",
  start() {
    return Promise.resolve(createQuickOAuthStart())
  },
  advance: ({ flow, callback }) =>
    advanceQuickOAuth(flow, callback, flowFetchOptions(flow)),
  async exchange({ flow, code }) {
    if (!code) throw new Error("Amazon Quick sign-in needs the final address")
    const login = await exchangeQuickCode(flow, code, flowFetchOptions(flow))
    const connection = createOAuthConnection("aws-quick", flow.label)
    applyFlowSettingsToConnection(connection, flow)
    applyQuickLogin(connection, login)
    return connection
  },
}

export function getAwsQuickModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "aws-quick",
    quota: { source: "poll" },
    adapter: awsQuickNativeAdapter,
    oauth: awsQuickStrategy,
    accountCreation: awsQuickAccountCreation,
    refreshAuth: prepareOAuthRefresh(
      async (connection, refreshToken, options) => {
        await refreshQuickTokens(connection, refreshToken, options)
        // Tokens imported from the desktop app rotate there too: write them
        // back so the app keeps working (best effort).
        const target = getCredentialContextString(connection, "desktopTarget")
        const credential = connection.credentials[0]
        const rotated = credential?.context?.refreshToken
        if (target && typeof rotated === "string")
          void writeCredManTokens(target, {
            accessToken:
              getCredentialContextString(connection, "oidcAccessToken")
              ?? credential.value,
            refreshToken: rotated,
            expiresAt:
              typeof credential.context?.expiresAt === "number" ?
                credential.context.expiresAt
              : undefined,
          }).catch(() => undefined)
      },
    ),
    callback: awsQuickCallbackConfig(),
    fallbackModels: quickModels,
    discoverModels: () => Promise.resolve(quickModels()),
    fetchQuota: fetchQuickQuota,
  })
}
