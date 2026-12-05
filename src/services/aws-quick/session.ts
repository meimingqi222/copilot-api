// Where a Quick account's chat session comes from: its own OIDC tokens.
import {
  getConnectionProxyUrl,
  getCredentialContextString,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { QuickError } from "~/services/aws-quick/socket"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"

export interface QuickSession {
  token: string
  wsHost: string
  tenantUrl?: string
  actorArn: string
  outpostId: string
  proxyUrl?: string
}

export async function quickSession(
  connection: ProviderConnection,
  credential: ApiCredential,
): Promise<QuickSession> {
  const proxyUrl = getConnectionProxyUrl(connection)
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
