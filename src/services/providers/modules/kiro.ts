import { fetchKiroQuota } from "~/lib/quota/fetchers/kiro"
import { kiroAccountCreation } from "~/services/providers/account-creation/kiro"
import { kiroCallbackConfig } from "~/services/providers/callbacks/kiro"
import { getKiroFallbackModels } from "~/services/providers/model-catalogs/kiro"
import type { ProviderModule } from "~/services/providers/module"
import { kiroOAuthStrategy, kiroRefreshAuth } from "~/services/kiro/auth"
import { KIRO_LEAD_MS } from "~/services/kiro/constants"
import { discoverKiroModels } from "~/services/kiro/models"
import { kiroNativeAdapter } from "~/services/protocols/kiro-native"

import { defineOAuthProviderModule } from "./define"

export function getKiroModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "kiro",
    quota: { source: "poll" },
    adapter: kiroNativeAdapter,
    oauth: kiroOAuthStrategy,
    callback: kiroCallbackConfig,
    accountCreation: kiroAccountCreation,
    refreshAuth: kiroRefreshAuth,
    refreshLeadMs: KIRO_LEAD_MS,
    fallbackModels: getKiroFallbackModels,
    discoverModels: discoverKiroModels,
    fetchQuota: fetchKiroQuota,
  })
}
