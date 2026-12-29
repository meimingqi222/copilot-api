import type { ModelMapping } from "~/lib/provider-connections"
import { KIRO_THINKING_LEVELS } from "~/services/kiro/constants"

/**
 * Offline fallback: Auto is what Kiro offers before sign-in; once signed in,
 * List-Available-Models replaces it with the account's own list.
 */
export function getKiroFallbackModels(): Array<ModelMapping> {
  return [
    {
      publicId: "auto",
      upstreamId: "auto",
      name: "Auto",
      vendor: "kiro",
      endpoints: ["messages"],
      enabled: true,
      pickerEnabled: true,
      efforts: [...KIRO_THINKING_LEVELS],
      metadata: { reasoning: true },
    },
  ]
}
