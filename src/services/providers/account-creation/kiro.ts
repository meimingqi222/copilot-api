import { randomUUID } from "node:crypto"

import { credentialString } from "~/services/providers/account-creation/helpers"
import type { ProviderAccountCreation } from "~/services/providers/account-creation/types"
import {
  importKiroSignIn,
  importLocalKiroSignIn,
  kiroCredentialsInput,
  parseKiroImportTexts,
  whoIsKiro,
} from "~/services/kiro/auth"
import { kiroKeyProfile } from "~/services/kiro/http"
import type {
  KiroFetchOptions,
  KiroStoredCredential,
} from "~/services/kiro/types"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const kiroAccountCreation: ProviderAccountCreation = {
  async prepare({ body, label }) {
    const settings = { ...body.settings }
    delete settings.importCli
    const proxyUrl =
      typeof settings.proxyUrl === "string" && settings.proxyUrl.trim() ?
        settings.proxyUrl.trim()
      : undefined
    const options: KiroFetchOptions | undefined =
      proxyUrl ? { proxyUrl } : undefined
    const importCli =
      body.credentials?.importCli === true || body.settings?.importCli === true

    if (importCli) {
      try {
        const imported = await importLocalKiroSignIn(options)
        return {
          id: randomUUID(),
          name: body.label?.trim() || imported.accountName || label,
          provider: "kiro",
          credentials: kiroCredentialsInput(imported.stored, {
            email: imported.who.email,
            accountName: imported.accountName,
            plan: imported.who.plan,
          }),
          settings,
        }
      } catch (error) {
        return { error: errorMessage(error) }
      }
    }

    const rawPat =
      credentialString(body, "pat")
      ?? credentialString(body, "apiKey")
      ?? credentialString(body, "accessToken")
    const nestedRefresh = credentialString(body, "refreshToken")
    const trimmed = rawPat?.trim() ?? ""
    const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[")

    if (looksJson || (!trimmed && nestedRefresh)) {
      const text =
        looksJson ? trimmed : (
          JSON.stringify({
            ...body.credentials,
            ...(body.credentials?.provider || body.credentials?.loginProvider ?
              {}
            : { provider: body.credentials?.authMethod }),
          })
        )
      const entries = parseKiroImportTexts([text])
      const first = entries[0]
      if (!first || first.error || !first.c) {
        return {
          error: first?.error ?? "No Kiro sign-in was found in that JSON.",
        }
      }
      const valid = entries.filter((entry) => entry.c && !entry.error)
      if (valid.length > 1) {
        return {
          error: `Import one Kiro sign-in at a time (found ${valid.length}); export/import the rest separately.`,
        }
      }
      try {
        const imported = await importKiroSignIn(first, options)
        return {
          id: randomUUID(),
          name: body.label?.trim() || imported.accountName || label,
          provider: "kiro",
          credentials: kiroCredentialsInput(imported.stored, {
            email: imported.who.email,
            accountName: imported.accountName,
            plan: imported.who.plan,
          }),
          settings,
        }
      } catch (error) {
        return { error: errorMessage(error) }
      }
    }

    if (!trimmed) {
      return {
        error:
          "Paste a Kiro API key (ksk_…) or a Kiro sign-in JSON, or import the Kiro CLI / Kiro IDE sign-in.",
      }
    }

    const profile = await kiroKeyProfile({ access: trimmed }, options).catch(
      () => "",
    )
    const stored: KiroStoredCredential = {
      access: trimmed,
      refresh: "",
      expires: 0,
      method: "apikey",
      loginProvider: "",
      region: "us-east-1",
      profile,
      clientId: "",
      clientSecret: "",
      tokenURL: "",
      scope: "",
      builderID: false,
    }
    const who = await whoIsKiro(stored, options)
    return {
      id: randomUUID(),
      name: body.label?.trim() || who.email || label,
      provider: "kiro",
      credentials: kiroCredentialsInput(stored, {
        email: who.email,
        accountName: who.email || undefined,
        plan: who.plan,
      }),
      settings,
    }
  },
}
