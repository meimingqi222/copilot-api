import type { ModelMapping } from "~/lib/provider-connections"
import { fetchGeminiAppQuota } from "~/lib/quota/fetchers/gemini-app"
import {
  exchangeGeminiAppCode,
  fetchGeminiAppIdentity,
  GEMINI_APP_CALLBACK_PORT,
  buildGeminiAppAuthUrl,
  refreshGeminiAppTokens,
} from "~/services/gemini-app/oauth"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"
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
    adapter: geminiAppNativeAdapter,
    oauth: geminiAppStrategy,
    refreshAuth,
  })
}
