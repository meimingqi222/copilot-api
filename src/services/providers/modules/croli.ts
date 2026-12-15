import type { ModelMapping } from "~/lib/provider-connections"
import {
  getCredentialContextString,
  setCredentialContextField,
} from "~/lib/provider-connections"
import { fetchCroliQuota } from "~/lib/quota/fetchers/croli"
import { checkRateLimit } from "~/lib/rate-limit"
import {
  buildCroliAuthUrl,
  createCroliDevice,
  CROLI_CALLBACK_PATH,
  CROLI_CALLBACK_PORT,
  CROLI_CHAT_BASE,
  ensureCroliDevice,
  exchangeCroliCode,
  fetchCroliProfile,
  loadCroliDevice,
  refreshCroliTokens,
} from "~/services/croli/client"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"
import { findConnectionByOAuthIdentity } from "~/services/oauth/identity"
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
  clearCroliRoutes,
  croliNativeAdapter,
} from "~/services/protocols/croli-native"

import { defineOAuthProviderModule } from "./define"

/** Models Croli's free pool served when the plugins were written. */
const FALLBACK_MODEL_IDS = [
  "gpt-6.1-sol",
  "claude-opus-5.5",
  "gpt-5.6-sol",
  "claude-sonnet-5-5",
  "DeepSeek-V4.1-Flash",
]

function fallbackModels(): Array<ModelMapping> {
  return FALLBACK_MODEL_IDS.map((id) => ({
    publicId: id,
    upstreamId: id,
    endpoints: ["chat"],
    enabled: true,
    pickerEnabled: true,
  }))
}

const croliCallback: OAuthCallbackConfig = {
  port: CROLI_CALLBACK_PORT,
  hostname: "127.0.0.1",
  callbackPath: CROLI_CALLBACK_PATH,
  providerLabel: "Croli",
}

const croliStrategy: OAuthProviderStrategy = {
  flowType: "pkce-callback",
  start() {
    const pkce = generatePkceCodes()
    const state = generateOAuthState()
    return Promise.resolve({
      authUrl: buildCroliAuthUrl(state, pkce),
      state,
      pkce,
    })
  },
  async exchange({ flow, code }) {
    if (!flow.pkce || !code) {
      throw new Error("Croli sign-in is missing its authorization code")
    }
    const options = flowFetchOptions(flow)
    const tokens = await exchangeCroliCode(code, flow.pkce, options)
    if (!tokens.uid) throw new Error("Croli sign-in returned no account id")
    // Re-signing an account reuses its device key, so it keeps one slot.
    const existing = findConnectionByOAuthIdentity("croli", {
      accountId: tokens.uid,
    })
    const savedKey =
      existing && getCredentialContextString(existing, "croliDeviceKey")
    const device = savedKey ? loadCroliDevice(savedKey) : createCroliDevice()
    await ensureCroliDevice(
      tokens.accessToken,
      device,
      Boolean(savedKey),
      options,
    )
    const profile = await fetchCroliProfile(tokens.accessToken, options)

    const connection = createOAuthConnection("croli", flow.label)
    applyFlowSettingsToConnection(connection, flow)
    connection.baseUrl = CROLI_CHAT_BASE
    applyOAuthBundleToCredential(connection, tokens, {
      accountId: tokens.uid,
      deviceId: device.deviceId,
      email: profile.email ?? profile.name,
    })
    setCredentialContextField(connection, "croliDeviceKey", device.pem)
    return connection
  },
}

const refreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, options) => {
    const tokens = await refreshCroliTokens(
      refreshToken,
      connection.credentials[0]?.value,
      options,
    )
    applyOAuthBundleToCredential(connection, tokens)
  },
)

export function getCroliModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "croli",
    quota: { source: "poll" },
    callback: croliCallback,
    fetchQuota: fetchCroliQuota,
    afterAuthentication: (connection) => clearCroliRoutes(connection.id),
    // The free pool bans accounts after ~30 rapid requests: at most 3 at
    // once, then one every 2s (30 a minute).
    admit: (connection, signal) =>
      checkRateLimit(connection.id, signal, { intervalMs: 2000, burst: 3 }),
    fallbackModels,
    adapter: croliNativeAdapter,
    oauth: croliStrategy,
    refreshAuth,
  })
}
