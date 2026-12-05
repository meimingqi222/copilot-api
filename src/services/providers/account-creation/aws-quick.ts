import { randomUUID } from "node:crypto"

import {
  profileDeviceId,
  quickOutpost,
  readCredManSession,
} from "~/services/aws-quick/desktop"
import { OUTPOST_TOKEN } from "~/services/aws-quick/session"
import type { ProviderAccountCreation } from "~/services/providers/account-creation/types"

const REGION =
  /(?:us|eu|ap|sa|ca|me|af|il)-(?:east|west|north|south|central|northeast|southeast|southwest|northwest)-\d/

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

/**
 * Import the Amazon Quick desktop app's sign-in on this server. Windows
 * keeps the app's OIDC session in Credential Manager; it is imported and
 * refreshed like a browser sign-in, and rotated tokens are written back.
 * Elsewhere the app's own backend serves sessions for as long as the app
 * stays signed in. Without the checkbox, accounts sign in through OAuth.
 */
export const awsQuickAccountCreation: ProviderAccountCreation = {
  async prepare({ body, label }) {
    if (
      body.credentials?.importCli !== true
      && body.settings?.importCli !== true
    )
      return { error: "Amazon Quick accounts sign in through the browser." }
    const settings = { ...body.settings }
    delete settings.importCli
    const name = body.label?.trim() || label

    const stored = await readCredManSession().catch(() => undefined)
    if (stored) {
      const blob = stored.data
      const tenantUrl = text(blob.tenant_url).replace(/\/+$/, "")
      const expiry = Number(blob.access_token_expiry)
      if (!tenantUrl || !text(blob.client_id))
        return {
          error:
            "The Amazon Quick desktop sign-in on this server has no tenant or OIDC client; sign in to the desktop app again.",
        }
      const region =
        REGION.exec(text(blob.issuer_url))?.[0]
        ?? REGION.exec(tenantUrl)?.[0]
        ?? "us-east-1"
      return {
        id: randomUUID(),
        name: text(blob.email) || name,
        provider: "aws-quick",
        credentials: {
          accessToken: text(blob.access_token),
          refreshToken: text(blob.refresh_token),
          ...(expiry > 0 && { expiresAt: expiry * 1000 }),
          email: text(blob.email),
          deviceId: profileDeviceId(stored.target) || randomUUID(),
          clientId: text(blob.client_id),
          clientSecret: text(blob.client_secret),
          issuerUrl: text(blob.issuer_url),
          idcRegion: region,
          tenantUrl,
          wsHost: new URL(tenantUrl).host,
          awsAccountId: text(blob.aws_account_id),
          desktop: "credman",
          desktopTarget: stored.target,
        },
        settings,
      }
    }

    let session
    try {
      session = await quickOutpost().session(true)
    } catch (error) {
      return {
        error: `Could not read the Amazon Quick desktop sign-in on this server: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const tenantUrl =
      text(session.tenant_url).replace(/\/+$/, "")
      || `https://${session.ws_host.replace(/^wss?:\/\//, "")}`
    return {
      id: randomUUID(),
      name,
      provider: "aws-quick",
      credentials: {
        // The desktop backend mints every session; nothing is stored here.
        accessToken: OUTPOST_TOKEN,
        clientId: OUTPOST_TOKEN,
        tenantUrl,
        wsHost: session.ws_host,
        actorArn: text(session.actor_arn),
        awsAccountId: text(session.aws_account_id),
        desktop: "outpost",
      },
      settings,
    }
  },
}
