import { fetchOmpPassQuota } from "~/lib/quota/fetchers/omp-pass"
import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import { ompPassCallbackConfig } from "~/services/providers/callbacks/omp-pass"
import { getOmpPassFallbackModels } from "~/services/providers/model-catalogs/omp-pass"
import type { ProviderModule } from "~/services/providers/module"
import { ompPassNativeAdapter } from "~/services/protocols/omp-pass-native"
import {
  applyFlowSettingsToConnection,
  createOAuthConnection,
  flowFetchOptions,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import {
  applyOmpPassOAuthBundle,
  createOmpPassOAuthStart,
  discoverOmpPassOAuthEndpoints,
  exchangeOmpPassCodeForTokens,
  fetchOmpPassUserInfo,
  getOmpPassTokenEndpoint,
  OMP_PASS_API_BASE_URL,
  refreshOmpPassTokens,
} from "~/services/oauth/omp-pass"
import { defineOAuthProviderModule } from "./define"

const ompPassStrategy: OAuthProviderStrategy = {
  flowType: "pkce-callback",
  async start({ proxyUrl }) {
    const options = proxyUrl ? { proxyUrl } : undefined
    const discovery = await discoverOmpPassOAuthEndpoints(options)
    const started = createOmpPassOAuthStart(discovery)
    return {
      authUrl: started.authUrl,
      state: started.state,
      pkce: started.pkce,
      tokenEndpoint: started.tokenEndpoint,
      redirectUri: started.redirectUri,
    }
  },
  async exchange({ flow, code }) {
    if (!flow.pkce) {
      throw new Error("OMP Pass OAuth flow is missing PKCE codes")
    }
    if (!flow.tokenEndpoint) {
      throw new Error("OMP Pass OAuth flow is missing token endpoint")
    }
    if (!code) {
      throw new Error("OMP Pass OAuth exchange requires an authorization code")
    }
    const conn = createOAuthConnection("omp-pass", flow.label)
    applyFlowSettingsToConnection(conn, flow)
    const bundle = await exchangeOmpPassCodeForTokens(
      code,
      flow.pkce,
      flow.tokenEndpoint,
      flowFetchOptions(flow),
    )
    // 邮箱只用来给账号起名，失败不影响登录。
    const who = await fetchOmpPassUserInfo(
      bundle.accessToken,
      flowFetchOptions(flow),
    )
    applyOmpPassOAuthBundle(conn, {
      ...bundle,
      ...(who.email ? { email: who.email } : {}),
    })
    if (!conn.baseUrl) conn.baseUrl = OMP_PASS_API_BASE_URL
    return conn
  },
}

const refreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, fetchOptions) => {
    const tokenEndpoint = getOmpPassTokenEndpoint(connection) ?? ""
    const bundle = await refreshOmpPassTokens(
      refreshToken,
      tokenEndpoint,
      fetchOptions,
    )
    applyOmpPassOAuthBundle(connection, bundle)
  },
)

export function getOmpPassModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "omp-pass",
    quota: { source: "poll" },
    callback: ompPassCallbackConfig,
    fetchQuota: fetchOmpPassQuota,
    fallbackModels: getOmpPassFallbackModels,
    // The roster is the upstream's, and it is account-specific: it holds the
    // free slice for an account without a pass and the paid rows for one with
    // it. Without this the discovery falls back to the seed catalog, which
    // knows no pool and cannot tell the two apart.
    async discoverModels(connection, signal) {
      const credential = connection.credentials.at(0)
      if (!credential) return []
      return ompPassNativeAdapter.discoverModels!({
        connection,
        credential,
        signal,
      })
    },
    adapter: ompPassNativeAdapter,
    oauth: ompPassStrategy,
    refreshAuth,
  })
}
