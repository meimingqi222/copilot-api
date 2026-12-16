import { randomUUID } from "node:crypto"

import { getProviderDescriptor } from "~/lib/provider-descriptors"
import { HTTPError } from "~/lib/error"
import { fetchOpenKodoQuota } from "~/lib/quota/fetchers/openkodo"
import { refreshProviderQuota } from "~/lib/quota/refresh"
import type {
  ApiCredential,
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { openkodoNativeAdapter } from "~/services/protocols/openkodo-native"
import {
  fetchOpenKodoUsage,
  OPENKODO_KEY_PREFIX,
} from "~/services/openkodo/client"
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

function activeCredential(
  connection: ProviderConnection,
): ApiCredential | undefined {
  return (
    connection.credentials.find((item) => item.enabled)
    ?? connection.credentials[0]
  )
}

function discoverModels(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ModelMapping>> {
  const credential = activeCredential(connection)
  if (!credential) return Promise.resolve([])
  return openkodoNativeAdapter.discoverModels!({
    connection,
    credential,
    signal,
  })
}

export function getOpenKodoModule(): ProviderModule {
  const descriptor = getProviderDescriptor("openkodo")
  const quota = { source: "poll" } as const
  const adapter = openkodoNativeAdapter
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
        if (!apiKey) return { error: "OpenKodo API key is required." }
        if (!apiKey.startsWith(OPENKODO_KEY_PREFIX)) {
          return { error: "OpenKodo API keys start with ok_live_." }
        }
        const proxyUrl = body.settings?.proxyUrl
        try {
          await fetchOpenKodoUsage(apiKey, {
            proxyUrl:
              typeof proxyUrl === "string" ?
                proxyUrl.trim() || undefined
              : undefined,
          })
        } catch (error) {
          if (
            error instanceof HTTPError
            && (error.response.status === 401 || error.response.status === 403)
          ) {
            return {
              error: "OpenKodo rejected this API key (401/403).",
              status: 400,
            }
          }
          return {
            error:
              error instanceof Error ?
                error.message
              : "OpenKodo API key validation failed.",
            status: 502,
          }
        }
        return {
          id: randomUUID(),
          name: label,
          provider: "openkodo",
          credentials: { apiKey },
          settings: body.settings,
        }
      },
    },
    discoverModels,
    fetchQuota: fetchOpenKodoQuota,
    createRuntime: () => ({
      id: descriptor.id,
      descriptor,
      adapter,
      quota,
      supports: (connection, feature) =>
        connection.protocol === adapter.protocol
        && descriptor.features.includes(feature),
      refreshModels: (connection) => discoverModels(connection),
      refreshQuota: (connection, signal, options) =>
        refreshProviderQuota(connection, fetchOpenKodoQuota, signal, options),
    }),
  }
}
