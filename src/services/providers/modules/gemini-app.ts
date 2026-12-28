import { HTTPError } from "~/lib/error"
import {
  getConnectionProxyUrl,
  setCredentialContextField,
  type ModelMapping,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { fetchGeminiAppQuota } from "~/lib/quota/fetchers/gemini-app"
import {
  deriveStoredGrantedScopes,
  exchangeGeminiAppCode,
  fetchGeminiAppIdentity,
  GEMINI_APP_CALLBACK_PORT,
  buildGeminiAppAuthUrl,
  refreshGeminiAppTokens,
  resolveRefreshScopes,
} from "~/services/gemini-app/oauth"
import { GEMINI_APP_MODELS } from "~/services/gemini-app/models"
import { fetchGeminiAppTier } from "~/services/gemini-app/transport"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { generateOAuthState, generatePkceCodes } from "~/services/oauth/pkce"
import {
  applyFlowSettingsToConnection,
  createOAuthConnection,
  flowFetchOptions,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import type { OAuthCallbackConfig } from "~/services/providers/callbacks/types"
import type { ProviderModule } from "~/services/providers/module"
import { geminiAppNativeAdapter } from "~/services/protocols/gemini-app-native"

import { defineOAuthProviderModule } from "./define"

function fallbackModels(): Array<ModelMapping> {
  return GEMINI_APP_MODELS.map((model) => ({
    publicId: model.id,
    upstreamId: model.id,
    name: model.name,
    endpoints: ["chat"],
    enabled: true,
    pickerEnabled: true,
    metadata: {
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
    },
  }))
}

// Confirmed Free and Plus accounts are refused or downgraded on Neon and Carbon;
// confirmed Free accounts are also kept off Helium (they use Auto), as
// gemini-app2api does (GetUserStatus).
const TIER_EXCLUDED: Readonly<Record<string, ReadonlySet<string>>> = {
  "gemini-neon": new Set(["free", "plus"]),
  "gemini-carbon": new Set(["free", "plus"]),
  "gemini-helium": new Set(["free"]),
}

/** The models this account's tier can use; an unknown tier keeps them all. */
export async function discoverGeminiAppModels(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ModelMapping>> {
  const credential = connection.credentials[0]
  const token =
    credential
    && (await ensureOAuthConnectionAccessToken(connection, credential))
  if (!token) throw new Error("Gemini App sign-in has no access token")
  const tier = await fetchGeminiAppTier({
    token,
    proxyUrl: getConnectionProxyUrl(connection),
    signal,
  })
  return fallbackModels().filter(
    (model) => !(tier && TIER_EXCLUDED[model.publicId]?.has(tier)),
  )
}

// Google redirects to the root path of a loopback port.
const geminiAppCallback: OAuthCallbackConfig = {
  port: GEMINI_APP_CALLBACK_PORT,
  hostname: "127.0.0.1",
  callbackPath: "/",
  providerLabel: "Gemini App",
}

const geminiAppStrategy: OAuthProviderStrategy = {
  flowType: "pkce-callback",
  start() {
    const pkce = generatePkceCodes()
    const state = generateOAuthState()
    return Promise.resolve({
      authUrl: buildGeminiAppAuthUrl(state, pkce),
      state,
      pkce,
    })
  },
  async exchange({ flow, code }) {
    if (!flow.pkce || !code) {
      throw new Error("Gemini App sign-in is missing its authorization code")
    }
    const options = flowFetchOptions(flow)
    const tokens = await exchangeGeminiAppCode(code, flow.pkce, options)
    const identity = await fetchGeminiAppIdentity(tokens.accessToken, options)
    const connection = createOAuthConnection("gemini-app", flow.label)
    applyFlowSettingsToConnection(connection, flow)
    applyOAuthBundleToCredential(connection, tokens, {
      accountId: identity.id,
      email: identity.email,
    })
    setCredentialContextField(
      connection,
      "grantedScopes",
      deriveStoredGrantedScopes(tokens.scope),
    )
    return connection
  },
}

const refreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, options) => {
    const grantedScopes = connection.credentials[0]?.context?.grantedScopes
    const resolution = resolveRefreshScopes(grantedScopes)
    if (resolution.incompatible) {
      const message =
        "Gemini App sign-in no longer grants the required scopes; sign in again"
      throw new HTTPError(
        message,
        new Response(message, { status: 502 }),
        message,
      )
    }
    applyOAuthBundleToCredential(
      connection,
      await refreshGeminiAppTokens(refreshToken, options, resolution.scopes),
    )
  },
)

export function getGeminiAppModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "gemini-app",
    quota: { source: "poll" },
    fetchQuota: fetchGeminiAppQuota,
    callback: geminiAppCallback,
    fallbackModels,
    discoverModels: discoverGeminiAppModels,
    adapter: geminiAppNativeAdapter,
    oauth: geminiAppStrategy,
    refreshAuth,
  })
}
