import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"
import { getProviderDescriptor } from "~/lib/provider-descriptors"
import { fetchFireworksNexusQuota } from "~/lib/quota/fetchers/fireworks-nexus"
import { refreshProviderQuota } from "~/lib/quota/refresh"
import type {
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import {
  FIREWORKS_NEXUS_KEY_PREFIX,
  resolveFireworksNexusUser,
  verifyFireworksNexusKey,
} from "~/services/fireworks-nexus/client"
import {
  fireworksNexusModels,
  fireworksNexusNativeAdapter,
} from "~/services/protocols/fireworks-nexus-native"
import { credentialString } from "~/services/providers/account-creation/helpers"
import type { ProviderModule } from "~/services/providers/module"

function normalizeKey(input: string): string {
  return input
    .trim()
    .replace(/^["'`]|["'`]$/g, "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim()
}

function discoverModels(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ModelMapping>> {
  const credential = connection.credentials.find((cred) => cred.enabled)
  if (!credential || !fireworksNexusNativeAdapter.discoverModels) {
    return Promise.resolve(fireworksNexusModels())
  }
  return fireworksNexusNativeAdapter.discoverModels({
    connection,
    credential,
    signal,
  })
}

export function getFireworksNexusModule(): ProviderModule {
  const descriptor = getProviderDescriptor("fireworks-nexus")
  const quota = { source: "poll" } as const
  const adapter = fireworksNexusNativeAdapter
  return {
    id: descriptor.id,
    descriptor,
    adapter,
    quota,
    accountCreation: {
      async prepare({ body, label }) {
        const apiKey = normalizeKey(
          credentialString(body, "apiKey", body.apiKey) ?? "",
        )
        if (!apiKey) {
          return { error: "Fireworks Nexus API key is required." }
        }
        if (!apiKey.startsWith(FIREWORKS_NEXUS_KEY_PREFIX)) {
          return { error: "Fireworks Nexus API keys start with fw_." }
        }
        const proxyUrl = body.settings?.proxyUrl
        const options = {
          proxyUrl:
            typeof proxyUrl === "string" ?
              proxyUrl.trim() || undefined
            : undefined,
        }
        let nexusUser: string | undefined
        try {
          const identity = await verifyFireworksNexusKey(apiKey, options)
          nexusUser = await resolveFireworksNexusUser(apiKey, identity, options)
        } catch (error) {
          if (
            error instanceof HTTPError
            && (error.response.status === 401 || error.response.status === 403)
          ) {
            return {
              error: "Fireworks Nexus rejected this API key (401/403).",
              status: 400,
            }
          }
          return {
            error:
              error instanceof Error ?
                error.message
              : "Fireworks Nexus API key validation failed.",
            status: 502,
          }
        }
        return {
          id: randomUUID(),
          name: label,
          provider: "fireworks-nexus",
          credentials: {
            apiKey,
            ...(nexusUser ? { nexusUser } : {}),
          },
          settings: body.settings,
        }
      },
    },
    discoverModels,
    fallbackModels: fireworksNexusModels,
    fetchQuota: fetchFireworksNexusQuota,
    createRuntime: () => ({
      id: descriptor.id,
      descriptor,
      adapter,
      quota,
      supports: (connection, feature) =>
        connection.protocol === adapter.protocol
        && descriptor.features.includes(feature),
      refreshModels: discoverModels,
      getFallbackModels: fireworksNexusModels,
      refreshQuota: (connection, signal, options) =>
        refreshProviderQuota(
          connection,
          fetchFireworksNexusQuota,
          signal,
          options,
        ),
    }),
  }
}
