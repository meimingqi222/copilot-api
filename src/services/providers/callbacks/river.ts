import type { OAuthCallbackConfig } from "~/services/providers/callbacks/types"
import { RIVER_CALLBACK_PORT } from "~/services/river/constants"

export const riverCallbackConfig: OAuthCallbackConfig = {
  port: RIVER_CALLBACK_PORT,
  callbackPath: "/auth/callback",
  providerLabel: "River",
}
