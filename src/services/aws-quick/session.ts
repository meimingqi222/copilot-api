// Where a Quick account's chat session comes from: its own OIDC tokens
// (browser sign-in, or tokens imported from the Windows desktop app), or the
// desktop app's local backend on this server, which mints sessions itself.
import {
  getConnectionProxyUrl,
  getCredentialContextString,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { quickOutpost } from "~/services/aws-quick/desktop"
import { QuickError } from "~/services/aws-quick/socket"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"

/** Placeholder credential value of an account served by the desktop backend. */
export const OUTPOST_TOKEN = "desktop-outpost"

export interface QuickSession {
  token: string
  wsHost: string
  tenantUrl?: string
  actorArn: string
  outpostId: string
  proxyUrl?: string
}

const usesOutpost = (connection: ProviderConnection): boolean =>
  getCredentialContextString(connection, "desktop") === "outpost"

export async function quickSession(
  connection: ProviderConnection,
  credential: ApiCredential,
): Promise<QuickSession> {
  const proxyUrl = getConnectionProxyUrl(connection)
  if (usesOutpost(connection)) {
    const outpost = quickOutpost()
    const session = await outpost.session()
    return {
      token: session.id_token,
      wsHost: session.ws_host,
      tenantUrl: session.tenant_url,
      actorArn: session.actor_arn ?? "",
      outpostId: await outpost.outpostId(),
      proxyUrl,
    }
  }
  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  const wsHost = getCredentialContextString(connection, "wsHost")
  if (!token || !wsHost)
    throw new QuickError(401, "Amazon Quick account needs to sign in again")
  return {
    token,
    wsHost,
    tenantUrl: getCredentialContextString(connection, "tenantUrl"),
    actorArn: getCredentialContextString(connection, "actorArn") ?? "",
    outpostId: getCredentialContextString(connection, "deviceId") ?? "",
    proxyUrl,
  }
}
