import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import { riverCallbackConfig } from "~/services/providers/callbacks/river"
import { riverAccountCreation } from "~/services/providers/account-creation/river"
import { getRiverFallbackModels } from "~/services/providers/model-catalogs/river"
import { fetchRiverQuota } from "~/lib/quota/fetchers/river"
import { getCredentialContextString } from "~/lib/provider-connections"
import type { ProviderModule } from "~/services/providers/module"
import { riverNativeAdapter } from "~/services/protocols/river-native"
import {
  createOAuthConnection,
  applyFlowSettingsToConnection,
  flowFetchOptions,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import {
  applyRiverOAuthBundle,
  createRiverOAuthStart,
  exchangeRiverCodeForTokens,
  refreshRiverTokens,
  riverBuildOf,
} from "~/services/oauth/river"
import {
  readRiverAppBuildId,
  riverAppRefreshTokenIfRotated,
  writeRiverAppCredentials,
} from "~/services/river/app-auth"
import { RIVER_REFRESH_LEAD_MS } from "~/services/river/constants"

import { defineOAuthProviderModule } from "./define"

const riverStrategy: OAuthProviderStrategy = {
  flowType: "pkce-callback",
  start() {
    const s = createRiverOAuthStart()
    return Promise.resolve({ authUrl: s.authUrl, state: s.state, pkce: s.pkce })
  },
  async exchange({ flow, code }) {
    if (!flow.pkce) {
      throw new Error("River OAuth flow is missing PKCE codes")
    }
    if (!code) {
      throw new Error("River OAuth exchange requires an authorization code")
    }
    const conn = createOAuthConnection("river", flow.label)
    applyFlowSettingsToConnection(conn, flow)
    const build = await readRiverAppBuildId()
    const bundle = await exchangeRiverCodeForTokens(
      code,
      flow.pkce,
      flowFetchOptions(flow),
      build,
    )
    applyRiverOAuthBundle(conn, bundle, { build })
    return conn
  },
}

const refreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, fetchOptions) => {
    const signInId = getCredentialContextString(connection, "riverSignInId")
    const build = riverBuildOf(connection) ?? (await readRiverAppBuildId())
    // 本机 River Pilot 若已轮换过 refresh token，先采纳它的后继，避免
    // 用掉官方应用已消费的 token；轮换后写回本机文件保持同步。
    const adopted =
      (await riverAppRefreshTokenIfRotated(signInId, refreshToken))
      ?? refreshToken
    const bundle = await refreshRiverTokens(adopted, fetchOptions, build)
    applyRiverOAuthBundle(connection, bundle, { signInId, build })
    if (signInId) {
      await writeRiverAppCredentials({
        accessToken: bundle.accessToken,
        refreshToken: bundle.refreshToken,
        expiresAt: bundle.expiresAt,
        signInId,
      })
    }
  },
)

export function getRiverModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "river",
    quota: { source: "poll" },
    callback: riverCallbackConfig,
    fetchQuota: fetchRiverQuota,
    fallbackModels: getRiverFallbackModels,
    adapter: riverNativeAdapter,
    oauth: riverStrategy,
    accountCreation: riverAccountCreation,
    refreshAuth,
    refreshLeadMs: RIVER_REFRESH_LEAD_MS,
  })
}
