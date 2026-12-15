import {
  getConnectionProxyUrl,
  type ModelMapping,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { fetchGeminiAppQuota } from "~/lib/quota/fetchers/gemini-app"
import {
  exchangeGeminiAppCode,
  fetchGeminiAppIdentity,
  GEMINI_APP_CALLBACK_PORT,
  buildGeminiAppAuthUrl,
  refreshGeminiAppTokens,
} from "~/services/gemini-app/oauth"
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
import {
  GEMINI_APP_MODES,
  geminiAppNativeAdapter,
} from "~/services/protocols/gemini-app-native"

import { defineOAuthProviderModule } from "./define"

const NAMES: Record<string, string> = {
  "gemini-neon": "Gemini Neon",
  "gemini-carbon": "Gemini Carbon",
  "gemini-hydrogen": "Gemini Hydrogen",
  "gemini-flash-lite": "Gemini Flash Lite",
}

function fallbackModels(): Array<ModelMapping> {
  return Object.keys(GEMINI_APP_MODES).map((id) => ({
    publicId: id,
    upstreamId: id,
    name: NAMES[id],
    endpoints: ["chat"],
    enabled: true,
    pickerEnabled: true,
    metadata: {
      contextWindow: id === "gemini-flash-lite" ? 128_000 : 512_000,
      maxTokens: id === "gemini-flash-lite" ? 8192 : 16_384,
      reasoning: true,
    },
  }))
}

// Confirmed Free and Plus accounts are refused or downgraded on these, so
// they are not offered there, as gemini-app2api does (GetUserStatus).
const TIER_EXCLUDED: Readonly<Record<string, ReadonlySet<string>>> = {
  "gemini-neon": new Set(["free", "plus"]),
  "gemini-carbon": new Set(["free", "plus"]),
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
    return connection
  },
}

const refreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, options) => {
    applyOAuthBundleToCredential(
      connection,
      await refreshGeminiAppTokens(refreshToken, options),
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
