import type { OAuthCallbackConfig } from "~/services/providers/callbacks/types"
import { KIRO_CALLBACK_PORT } from "~/services/kiro/constants"

export const kiroCallbackConfig: OAuthCallbackConfig = {
  port: KIRO_CALLBACK_PORT,
  hostname: "127.0.0.1",
  callbackPath: "/oauth/callback",
  providerLabel: "Kiro",
  // The pasted callback carries more than code/state: login_option names the
  // sign-in way, and Builder ID / Identity Center add the AWS issuer + region.
  parseQuery: (params) => {
    const code = params.get("code") ?? ""
    const state = params.get("state") ?? ""
    const loginOption = params.get("login_option") ?? ""
    const error = params.get("error") ?? ""
    if (!code && !state && !loginOption && !error) return undefined
    return {
      code: JSON.stringify({
        code,
        state,
        loginOption,
        issuerUrl: params.get("issuer_url") ?? "",
        idcRegion: params.get("idc_region") ?? "",
        error,
        errorDescription: params.get("error_description") ?? "",
      }),
      state,
    }
  },
}
