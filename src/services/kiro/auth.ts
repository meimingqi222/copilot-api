import { createHash, randomBytes } from "node:crypto"
import { statSync } from "node:fs"
import { readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { Database } from "bun:sqlite"

import { HTTPError } from "~/lib/error"
import { asNumber, asRecord } from "~/lib/json-shape"
import {
  setCredentialContextField,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"
import { callbackParams } from "~/services/oauth/callback-input"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import { generatePkceCodes, type PkceCodes } from "~/services/oauth/pkce"
import {
  createOAuthConnection,
  applyFlowSettingsToConnection,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import { prepareOAuthRefresh } from "~/services/providers/auth-update"

import {
  KIRO_AUTH_SERVICE,
  KIRO_AWS_REGION,
  KIRO_BUILDER_ID_PROFILE,
  KIRO_BUILDER_ID_START,
  KIRO_CALLBACK_PORT,
  KIRO_EARLY_MS,
  KIRO_IDE_UA,
  KIRO_PORTAL,
  KIRO_SCOPES,
  KIRO_STATUS_TEXT,
  KIRO_UA_DESKTOP,
  kiroArnOf,
  kiroFirstProfile,
  kiroIsBuilderId,
  kiroNameOf,
  kiroOidcUrl,
  kiroPlanName,
  kiroRefreshUrl,
  kiroRegionOf,
  kiroTokenType,
  kiroUidOf,
} from "./constants"
import {
  kiroFetch,
  kiroKeyProfile,
  kiroProfileOf,
  kiroProfilesOf,
  kiroUsageLimits,
} from "./http"
import type {
  KiroAuthContext,
  KiroFetchOptions,
  KiroMethod,
  KiroStoredCredential,
  KiroWho,
} from "./types"

export const KIRO_EXPIRED = "Kiro's sign-in has expired; sign in again"
export const KIRO_EXPIRED_CLI =
  KIRO_EXPIRED + " with `kiro-cli login` or the Kiro IDE"

const KIRO_IMPORT_WAYS: Record<string, string> = {
  google: "Google",
  github: "Github",
  builderid: "BuilderId",
  awsbuilderid: "BuilderId",
  enterprise: "Enterprise",
  idc: "Enterprise",
  awsidc: "Enterprise",
  identitycenter: "Enterprise",
  iamidentitycenter: "Enterprise",
  internal: "Internal",
}

const EXTERNAL_IDP_ERROR =
  "A company's own identity provider can't be signed in to here; sign in with `kiro-cli login` or the Kiro IDE and import that sign-in"
const NO_CLIENT_ERROR =
  "an AWS Builder ID or IAM Identity Center sign-in is renewed with the client it was registered with: add its clientId and clientSecret, or choose the Kiro IDE's registration file (~/.aws/sso/cache/<clientIdHash>.json) with it"
const REFUSED_ERROR =
  "Kiro refused its refresh token: it has expired, been revoked, or been replaced by a newer one where it came from; sign in there again and export it once more"
const REFUSED_IDC_ERROR =
  "AWS refused its refresh token or its client: one has expired or been revoked; sign in again where it came from and export it once more"

function envHome(): string {
  return process.env.HOME || homedir()
}

function cliDbPath(): string {
  if (process.platform === "win32") {
    return join(
      process.env.APPDATA || join(envHome(), "AppData", "Roaming"),
      "kiro-cli",
      "data.sqlite3",
    )
  }
  if (process.platform === "darwin") {
    return join(
      envHome(),
      "Library",
      "Application Support",
      "kiro-cli",
      "data.sqlite3",
    )
  }
  return join(envHome(), ".local", "share", "kiro-cli", "data.sqlite3")
}

function ideDir(): string {
  return join(envHome(), ".aws", "sso", "cache")
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function kiroExecutable(): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(
      dir,
      process.platform === "win32" ? "kiro-cli.exe" : "kiro-cli",
    )
    if (dir && isFile(path)) return path
  }
  for (const path of [
    join(envHome(), ".local", "bin", "kiro-cli"),
    "/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli",
    "/usr/local/bin/kiro-cli",
    "/opt/homebrew/bin/kiro-cli",
  ]) {
    if (isFile(path)) return path
  }
  return ""
}

function timeOf(value: unknown): number {
  const parsed = Date.parse(typeof value === "string" ? value : "")
  return Number.isFinite(parsed) ? parsed : 0
}

const scopeOf = (value: unknown): string =>
  Array.isArray(value) ?
    value
      .filter((item): item is string => typeof item === "string" && !!item)
      .join(" ")
  : typeof value === "string" ? value.trim()
  : ""

function recordValue(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {}
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : ""
}

export async function readKiroCliAuth(): Promise<KiroStoredCredential | null> {
  const path = cliDbPath()
  let db: Database | undefined
  try {
    if (!statSync(path).isFile()) return null
    db = new Database(path, { readonly: true })
    const database = db
    const get = (key: string): Record<string, unknown> | null => {
      const stmt = database.prepare("SELECT value FROM auth_kv WHERE key = ?")
      let row: { value?: string } | null | undefined
      try {
        row = stmt.get(key) as { value?: string } | null | undefined
      } finally {
        ;(stmt as { finalize?: () => void }).finalize?.()
      }
      if (!row?.value) return null
      try {
        return asRecord(JSON.parse(row.value)) ?? null
      } catch {
        return null
      }
    }
    for (const kind of ["social", "odic", "external-idp"]) {
      const key = `kirocli:${kind}:token`
      const token = get(key)
      if (!token?.access_token) continue
      const credential: KiroStoredCredential = {
        access: stringOf(token.access_token),
        refresh: stringOf(token.refresh_token),
        expires: timeOf(token.expires_at),
        method: "social",
        loginProvider: "",
        region: stringOf(token.region) || "us-east-1",
        profile: kiroArnOf(token.profile_arn),
        clientId: "",
        clientSecret: "",
        tokenURL: "",
        scope: "",
        builderID: false,
        source: "kiro-cli",
        dbKey: key,
      }
      if (kind === "odic") {
        credential.method = "idc"
        credential.builderID =
          !token.start_url || token.start_url === KIRO_BUILDER_ID_START
        const reg = get("kirocli:odic:device-registration")
        if (reg) {
          credential.clientId = stringOf(reg.client_id)
          credential.clientSecret = stringOf(reg.client_secret)
        }
      } else if (kind === "external-idp") {
        credential.method = "external-idp"
        credential.clientId = stringOf(token.client_id)
        const issuer = stringOf(token.issuer_url).replace(/\/$/, "")
        credential.tokenURL =
          stringOf(token.token_endpoint) || (issuer ? `${issuer}/v1/token` : "")
        credential.scope = scopeOf(token.scopes ?? token.scope)
      }
      return credential
    }
  } catch {
    // unreadable database
  } finally {
    db?.close()
  }
  return null
}

export async function readKiroIdeAuth(): Promise<KiroStoredCredential | null> {
  const path = join(ideDir(), "kiro-auth-token.json")
  let parsed: Record<string, unknown>
  try {
    parsed = recordValue(JSON.parse(await readFile(path, "utf8")))
  } catch {
    return null
  }
  if (!parsed.accessToken) return null
  const authMethod = String(parsed.authMethod ?? parsed.provider ?? "")
    .toLowerCase()
    .replaceAll(/[^a-z]/g, "")
  const credential: KiroStoredCredential = {
    access: stringOf(parsed.accessToken),
    refresh: stringOf(parsed.refreshToken),
    expires: timeOf(parsed.expiresAt),
    method: "idc",
    loginProvider: "",
    region: stringOf(parsed.region) || "us-east-1",
    profile: kiroArnOf(parsed.profileArn),
    clientId: "",
    clientSecret: "",
    tokenURL: "",
    scope: "",
    builderID: kiroIsBuilderId(parsed.provider),
    source: "kiro-ide",
    idePath: path,
  }
  if (typeof parsed.clientIdHash === "string" && parsed.clientIdHash) {
    try {
      const reg = recordValue(
        JSON.parse(
          await readFile(join(ideDir(), `${parsed.clientIdHash}.json`), "utf8"),
        ),
      )
      credential.clientId = stringOf(reg.clientId)
      credential.clientSecret = stringOf(reg.clientSecret)
    } catch {
      // missing registration file
    }
  }
  if (authMethod === "externalidp") {
    credential.method = "external-idp"
    credential.clientId =
      typeof parsed.clientId === "string" ?
        parsed.clientId
      : credential.clientId
    credential.tokenURL = stringOf(parsed.tokenEndpoint)
    credential.scope = scopeOf(parsed.scopes ?? parsed.scope)
  } else if (authMethod === "machinetoken") {
    credential.method = "machine-token"
  } else if (authMethod === "social" || !credential.clientId) {
    credential.method = "social"
  }
  return credential
}

/** Write a refreshed token back where it was read, so kiro-cli/IDE keep working. */
export async function saveBackKiroCredential(
  credential: KiroStoredCredential,
): Promise<void> {
  const expires = new Date(credential.expires).toISOString()
  if (credential.dbKey) {
    let db: Database | undefined
    try {
      db = new Database(cliDbPath(), { readwrite: true })
      db.exec("PRAGMA busy_timeout = 3000")
      const select = db.prepare("SELECT value FROM auth_kv WHERE key = ?")
      let row: { value?: string } | null | undefined
      try {
        row = select.get(credential.dbKey) as
          | { value?: string }
          | null
          | undefined
      } finally {
        ;(select as { finalize?: () => void }).finalize?.()
      }
      if (!row?.value) return
      const stored = recordValue(JSON.parse(row.value))
      Object.assign(stored, {
        access_token: credential.access,
        refresh_token: credential.refresh,
        expires_at: expires,
      })
      if (credential.profile && credential.method === "social") {
        stored.profile_arn = credential.profile
      }
      const update = db.prepare("UPDATE auth_kv SET value = ? WHERE key = ?")
      try {
        update.run(JSON.stringify(stored), credential.dbKey)
      } finally {
        ;(update as { finalize?: () => void }).finalize?.()
      }
    } catch {
      // best effort
    } finally {
      db?.close()
    }
    return
  }
  if (credential.idePath) {
    try {
      const stored = recordValue(
        JSON.parse(await readFile(credential.idePath, "utf8")),
      )
      Object.assign(stored, {
        accessToken: credential.access,
        refreshToken: credential.refresh,
        expiresAt: expires,
      })
      const tmp = `${credential.idePath}.copilot-api-tmp`
      await writeFile(tmp, JSON.stringify(stored, null, 2), { mode: 0o600 })
      await rename(tmp, credential.idePath)
    } catch {
      // best effort
    }
  }
}

export function kiroStoredFromConnection(
  connection: ProviderConnection,
): KiroStoredCredential {
  const credential = connection.credentials[0]
  const context = credential?.context ?? {}
  const read = (key: string): string =>
    typeof context[key] === "string" ? (context[key] as string) : ""
  const method = read("method") as KiroMethod
  const loginProvider = read("loginProvider")
  const region = read("region") || "us-east-1"
  const profile = kiroArnOf(read("profileArn"))
  const profiles: Record<string, string> = {}
  const us = kiroArnOf(read("profileArnUsEast1"))
  const eu = kiroArnOf(read("profileArnEuCentral1"))
  if (us) profiles["us-east-1"] = us
  if (eu) profiles["eu-central-1"] = eu
  if (profile) profiles[kiroRegionOf(profile, region)] ??= profile
  return {
    access: credential?.value ?? "",
    refresh: read("refreshToken"),
    expires: typeof context.expiresAt === "number" ? context.expiresAt : 0,
    method: method || (read("refreshToken") ? "social" : "apikey"),
    loginProvider,
    region,
    profile,
    clientId: read("clientId"),
    clientSecret: read("clientSecret"),
    tokenURL: read("tokenURL"),
    scope: read("scope"),
    builderID: kiroIsBuilderId(loginProvider),
    ...(Object.keys(profiles).length ? { profiles } : {}),
    ...(read("source") === "kiro-cli" || read("source") === "kiro-ide" ?
      { source: read("source") as "kiro-cli" | "kiro-ide" }
    : {}),
    ...(read("dbKey") ? { dbKey: read("dbKey") } : {}),
    ...(read("idePath") ? { idePath: read("idePath") } : {}),
  }
}

export interface KiroIdentityFields {
  /** Raw Kiro email, when known. */
  email?: string
  /** Display identity: `email (Google)` etc. */
  accountName?: string
  plan?: string
}

export function kiroIdentityFromConnection(
  connection: ProviderConnection,
): KiroIdentityFields {
  const context = connection.credentials[0]?.context ?? {}
  const read = (key: string): string | undefined => {
    const value = context[key]
    return typeof value === "string" && value ? value : undefined
  }
  return {
    email: read("email"),
    accountName: read("oauthAccountId") ?? read("email"),
    plan: read("plan"),
  }
}

/** Write a stored Kiro credential onto a connection (fresh or draft). */
export function applyKiroStoredCredential(
  connection: ProviderConnection,
  stored: KiroStoredCredential,
  identity: KiroIdentityFields = {},
): void {
  const displayName =
    identity.accountName
    ?? (identity.email ?
      kiroNameOf(identity.email, stored.loginProvider)
    : undefined)
  applyOAuthBundleToCredential(
    connection,
    {
      accessToken: stored.access,
      refreshToken: stored.refresh || undefined,
      expiresAt: stored.expires || undefined,
    },
    displayName ? { email: displayName, accountId: displayName } : undefined,
  )
  const set = (key: string, value: string | undefined): void => {
    setCredentialContextField(connection, key, value ?? "")
  }
  set("method", stored.method)
  set("loginProvider", stored.loginProvider)
  set("uid", kiroUidOf(stored.loginProvider))
  set("region", stored.region)
  set("profileArn", stored.profile)
  set("profileArnUsEast1", stored.profiles?.["us-east-1"] ?? "")
  set("profileArnEuCentral1", stored.profiles?.["eu-central-1"] ?? "")
  set("clientId", stored.clientId)
  set("clientSecret", stored.clientSecret)
  set("tokenURL", stored.tokenURL)
  set("scope", stored.scope)
  set("source", stored.source ?? "")
  set("dbKey", stored.dbKey ?? "")
  set("idePath", stored.idePath ?? "")
  if (identity.email && !displayName) set("email", identity.email)
  if (identity.plan) set("plan", identity.plan)
  if (displayName) {
    set("email", displayName)
    set("oauthAccountId", displayName)
  }
}

export function kiroCredentialsInput(
  stored: KiroStoredCredential,
  identity: KiroIdentityFields,
): Record<string, unknown> {
  const displayName =
    identity.accountName
    ?? (identity.email ?
      kiroNameOf(identity.email, stored.loginProvider)
    : undefined)
  return {
    accessToken: stored.access,
    refreshToken: stored.refresh,
    expiresAt: stored.expires || undefined,
    method: stored.method,
    loginProvider: stored.loginProvider,
    uid: kiroUidOf(stored.loginProvider),
    region: stored.region,
    profileArn: stored.profile,
    profileArnUsEast1: stored.profiles?.["us-east-1"],
    profileArnEuCentral1: stored.profiles?.["eu-central-1"],
    clientId: stored.clientId,
    clientSecret: stored.clientSecret,
    tokenURL: stored.tokenURL,
    scope: stored.scope,
    source: stored.source,
    dbKey: stored.dbKey,
    idePath: stored.idePath,
    email: displayName ?? identity.email,
    accountId: displayName ?? identity.email,
    plan: identity.plan,
  }
}

function expirySeconds(seconds: unknown): number {
  const n = asNumber(seconds) ?? 0
  return Date.now() + (n > 0 ? n : 3600) * 1000
}

interface KiroTokenResponse {
  access: string
  refresh?: string
  expires: number
  profileArn?: string
}

async function postToken(
  url: string,
  contentType: string,
  body: string,
  headers: Record<string, string>,
  options?: KiroFetchOptions,
): Promise<KiroTokenResponse> {
  let response: Response
  try {
    response = await kiroFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": contentType,
          Accept: "application/json",
          ...headers,
        },
        body,
      },
      options,
    )
  } catch (error) {
    throw new Error(
      `refreshing Kiro's sign-in: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  if (!response.ok) {
    if ([400, 401, 403].includes(response.status)) {
      throw new HTTPError(
        KIRO_EXPIRED_CLI,
        new Response(text, { status: 401 }),
        text,
      )
    }
    const statusText = KIRO_STATUS_TEXT[response.status] ?? ""
    const message =
      `refreshing Kiro's sign-in: ${response.status} ${statusText}`.trimEnd()
    throw new HTTPError(
      message,
      new Response(text, { status: response.status }),
      text,
    )
  }
  let parsed: Record<string, unknown>
  try {
    parsed = recordValue(JSON.parse(text))
  } catch {
    throw new Error("refreshing Kiro's sign-in: invalid JSON")
  }
  return {
    access: stringOf(parsed.accessToken ?? parsed.access_token),
    refresh: stringOf(parsed.refreshToken ?? parsed.refresh_token) || undefined,
    expires: expirySeconds(parsed.expiresIn ?? parsed.expires_in),
    profileArn:
      typeof parsed.profileArn === "string" ? parsed.profileArn : undefined,
  }
}

/** Refresh a stored sign-in the way its owner would. */
export async function refreshKiroStoredCredential(
  stored: KiroStoredCredential,
  refreshToken: string,
  options?: KiroFetchOptions,
): Promise<KiroStoredCredential> {
  if (!refreshToken) {
    throw new HTTPError(
      KIRO_EXPIRED_CLI,
      new Response(null, { status: 401 }),
      KIRO_EXPIRED_CLI,
    )
  }
  let out: KiroTokenResponse
  switch (stored.method) {
    case "social": {
      out = await postToken(
        kiroRefreshUrl(stored.region),
        "application/json",
        JSON.stringify({ refreshToken }),
        { "User-Agent": KIRO_UA_DESKTOP },
        options,
      )
      break
    }
    case "idc": {
      out = await postToken(
        `${kiroOidcUrl(stored.region)}/token`,
        "application/json",
        JSON.stringify({
          clientId: stored.clientId,
          clientSecret: stored.clientSecret,
          refreshToken,
          grantType: "refresh_token",
        }),
        {},
        options,
      )
      break
    }
    case "external-idp": {
      if (!stored.tokenURL) {
        throw new HTTPError(
          KIRO_EXPIRED + " with `kiro-cli login`",
          new Response(null, { status: 401 }),
          KIRO_EXPIRED,
        )
      }
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: stored.clientId,
        refresh_token: refreshToken,
      })
      if (stored.scope) form.set("scope", stored.scope)
      out = await postToken(
        stored.tokenURL,
        "application/x-www-form-urlencoded",
        form.toString(),
        {},
        options,
      )
      break
    }
    default:
      throw new HTTPError(
        KIRO_EXPIRED,
        new Response(null, { status: 401 }),
        KIRO_EXPIRED,
      )
  }
  if (!out.access) {
    throw new HTTPError(
      KIRO_EXPIRED_CLI,
      new Response(null, { status: 401 }),
      KIRO_EXPIRED_CLI,
    )
  }
  const next: KiroStoredCredential = {
    ...stored,
    access: out.access,
    expires: out.expires,
    ...(out.refresh ? { refresh: out.refresh } : {}),
    ...(out.profileArn && stored.method === "social" ?
      { profile: kiroArnOf(out.profileArn) || stored.profile }
    : {}),
  }
  return next
}

export const kiroRefreshAuth = prepareOAuthRefresh(
  async (connection, refreshToken, options) => {
    const stored = kiroStoredFromConnection(connection)
    if (stored.method === "apikey") return
    const identity = kiroIdentityFromConnection(connection)
    const next = await refreshKiroStoredCredential(
      stored,
      refreshToken,
      options,
    )
    applyKiroStoredCredential(connection, next, identity)
    await saveBackKiroCredential(next)
  },
)

export async function whoIsKiro(
  stored: KiroStoredCredential,
  options?: KiroFetchOptions,
): Promise<KiroWho> {
  try {
    const profile =
      stored.profile
      || (stored.method === "apikey" ?
        await kiroKeyProfile(stored, options)
      : await kiroProfileOf(stored, options))
    const auth: KiroAuthContext = {
      token: stored.access,
      tokenType: kiroTokenType(stored.method),
      idc: stored.method === "idc",
      profile: stored.method === "apikey" ? "" : profile,
      region: kiroRegionOf(profile, stored.region),
    }
    const limits = await kiroUsageLimits(auth, true, options)
    const userInfo = recordValue(limits.userInfo)
    const subscription = recordValue(limits.subscriptionInfo)
    return {
      profile,
      email: stringOf(userInfo.email),
      plan:
        typeof subscription.subscriptionTitle === "string" ?
          kiroPlanName(subscription.subscriptionTitle)
        : "",
    }
  } catch {
    return { profile: stored.profile, email: "", plan: "" }
  }
}

export interface KiroOAuthStart {
  authUrl: string
  state: string
  pkce: PkceCodes
  redirectUri: string
}

export function createKiroOAuthStart(): KiroOAuthStart {
  const state = randomBytes(24).toString("base64url")
  const pkce = generatePkceCodes()
  const redirectUri = `http://localhost:${KIRO_CALLBACK_PORT}`
  const query = new URLSearchParams({
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    redirect_from: "KiroIDE",
  })
  return {
    authUrl: `${KIRO_PORTAL}/signin?${query}`,
    state,
    pkce,
    redirectUri,
  }
}

interface KiroAwsPending {
  option: string
  region: string
  issuerUrl: string
  clientId: string
  clientSecret: string
  provider: string
  state: string
  verifier: string
  redirectUri: string
  authUrl: string
}

function readAwsPending(flow: OAuthPendingFlow): KiroAwsPending | undefined {
  if (!flow.deviceCode) return undefined
  try {
    const parsed = recordValue(JSON.parse(flow.deviceCode))
    if (typeof parsed.authUrl !== "string" || !parsed.authUrl) return undefined
    return parsed as unknown as KiroAwsPending
  } catch {
    return undefined
  }
}

async function registerAwsClient(
  issuer: string,
  region: string,
  options?: KiroFetchOptions,
): Promise<{ clientId: string; clientSecret: string }> {
  const response = await kiroFetch(
    `${kiroOidcUrl(region)}/client/register`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": KIRO_IDE_UA,
      },
      body: JSON.stringify({
        clientName: "Kiro IDE",
        clientType: "public",
        scopes: [...KIRO_SCOPES],
        grantTypes: ["authorization_code", "refresh_token"],
        redirectUris: ["http://127.0.0.1/oauth/callback"],
        issuerUrl: issuer,
      }),
    },
    options,
  )
  const text = await response.text()
  if (!response.ok) {
    let detail = ""
    try {
      const parsed = recordValue(JSON.parse(text))
      detail = stringOf(
        parsed.error_description ?? parsed.message ?? parsed.error,
      )
    } catch {
      // not JSON
    }
    throw new Error(
      `the sign-in was refused (${response.status}): ${detail || response.statusText}`,
    )
  }
  const parsed = recordValue(JSON.parse(text))
  const clientId = stringOf(parsed.clientId)
  const clientSecret = stringOf(parsed.clientSecret)
  if (!clientId) throw new Error("AWS registered no client")
  return { clientId, clientSecret }
}

const httpsUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password
  } catch {
    return false
  }
}

/** Hop 1: Kiro's page sends Builder ID / Identity Center on to AWS. */
export async function advanceKiroOAuth(
  flow: OAuthPendingFlow,
  callback: string,
  options?: KiroFetchOptions,
): Promise<{ authUrl: string; deviceCode?: string } | undefined> {
  const params = callbackParams(callback)
  if (!params) return undefined
  const error = params.get("error")
  if (error) {
    throw new Error(
      `Kiro sign-in failed: ${params.get("error_description") ?? error}`,
    )
  }
  const loginOption = params.get("login_option") ?? ""
  if (!loginOption) return undefined
  if (loginOption === "google" || loginOption === "github") return undefined
  if (loginOption === "external_idp") {
    throw new Error(EXTERNAL_IDP_ERROR)
  }
  const providers: Record<string, string> = {
    builderid: "BuilderId",
    awsidc: "Enterprise",
    internal: "Internal",
  }
  const provider = providers[loginOption]
  if (!provider) {
    throw new Error(
      `Kiro's page came back with a sign-in this integration doesn't know (${JSON.stringify(loginOption)})`,
    )
  }
  const state = params.get("state") ?? ""
  if (!state || state !== flow.state) {
    throw new Error(
      "This Kiro address belongs to another sign-in attempt; start again.",
    )
  }
  if (!flow.redirectUri) {
    throw new Error("Kiro sign-in is missing its redirect URI; start again.")
  }
  const issuer = params.get("issuer_url") ?? ""
  const region = params.get("idc_region") ?? ""
  if (!issuer || !region) {
    throw new Error("Kiro's page didn't say where to sign in at AWS")
  }
  if (!KIRO_AWS_REGION.test(region)) {
    throw new Error("Kiro's page named a region AWS doesn't have")
  }
  if (!httpsUrl(issuer)) {
    throw new Error(
      "Kiro's page named an AWS sign-in that isn't an https address",
    )
  }
  const existing = readAwsPending(flow)
  if (
    existing
    && existing.option === loginOption
    && existing.issuerUrl === issuer
    && existing.region === region
  ) {
    return { authUrl: existing.authUrl, deviceCode: flow.deviceCode }
  }
  const client = await registerAwsClient(issuer, region, options)
  const verifier = randomBytes(48).toString("base64url")
  const awsState = randomBytes(24).toString("base64url")
  const port = new URL(flow.redirectUri).port || String(KIRO_CALLBACK_PORT)
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    scopes: KIRO_SCOPES.join(","),
    state: awsState,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const pending: KiroAwsPending = {
    option: loginOption,
    region,
    issuerUrl: issuer,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    provider,
    state: awsState,
    verifier,
    redirectUri,
    authUrl: `${kiroOidcUrl(region)}/authorize?${query}`,
  }
  return {
    authUrl: pending.authUrl,
    deviceCode: JSON.stringify(pending),
  }
}

interface KiroPackedCallback {
  code: string
  state: string
  loginOption: string
  issuerUrl: string
  idcRegion: string
  error: string
  errorDescription: string
}

function parsePackedCallback(code: string): KiroPackedCallback | undefined {
  try {
    const parsed = recordValue(JSON.parse(code))
    if (typeof parsed.code !== "string") return undefined
    return {
      code: parsed.code,
      state: stringOf(parsed.state),
      loginOption: stringOf(parsed.loginOption),
      issuerUrl: stringOf(parsed.issuerUrl),
      idcRegion: stringOf(parsed.idcRegion),
      error: stringOf(parsed.error),
      errorDescription: stringOf(parsed.errorDescription),
    }
  } catch {
    return undefined
  }
}

async function resolveKiroIdentity(
  stored: KiroStoredCredential,
  options?: KiroFetchOptions,
): Promise<KiroWho> {
  const who = await whoIsKiro(stored, options)
  if (stored.method === "idc" && !stored.builderID) {
    try {
      const profiles = await kiroProfilesOf(stored, options)
      stored.profiles = profiles
      stored.profile =
        kiroFirstProfile(profiles) || stored.profile || who.profile
    } catch {
      // keep the single profile we already resolved
    }
  } else if (stored.builderID) {
    stored.profile = KIRO_BUILDER_ID_PROFILE
  } else if (!stored.profile && who.profile) {
    stored.profile = who.profile
  }
  return who
}

/** Hop 2 (or single hop): trade the pasted callback for tokens. */
export async function exchangeKiroOAuth(
  flow: OAuthPendingFlow,
  packedCode: string,
  options?: KiroFetchOptions,
): Promise<ProviderConnection> {
  const packed = parsePackedCallback(packedCode)
  if (!packed) {
    throw new Error(
      "Paste the complete callback address from the Kiro sign-in page.",
    )
  }
  if (packed.error) {
    throw new Error(
      `Kiro sign-in failed: ${packed.errorDescription || packed.error}`,
    )
  }
  let stored: KiroStoredCredential
  if (packed.loginOption === "google" || packed.loginOption === "github") {
    if (!flow.state || packed.state !== flow.state) {
      throw new Error(
        "Kiro sign-in state mismatch: paste the address the browser showed after this sign-in.",
      )
    }
    if (!flow.pkce) {
      throw new Error("Kiro sign-in is missing its PKCE state; start again.")
    }
    if (!packed.code) throw new Error("Kiro's page sent back no code")
    const redirectBase =
      flow.redirectUri || `http://localhost:${KIRO_CALLBACK_PORT}`
    const response = await kiroFetch(
      `${KIRO_AUTH_SERVICE}/oauth/token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": KIRO_IDE_UA,
        },
        body: JSON.stringify({
          code: packed.code,
          code_verifier: flow.pkce.codeVerifier,
          redirect_uri: `${redirectBase}/oauth/callback?login_option=${packed.loginOption}`,
        }),
      },
      options,
    )
    const text = await response.text()
    if (!response.ok) {
      let detail = ""
      try {
        const parsed = recordValue(JSON.parse(text))
        detail = stringOf(
          parsed.error_description ?? parsed.message ?? parsed.error,
        )
      } catch {
        // not JSON
      }
      throw new Error(
        `the sign-in was refused (${response.status}): ${detail || response.statusText}`,
      )
    }
    const tokens = recordValue(JSON.parse(text))
    const access = stringOf(tokens.accessToken)
    if (!access) throw new Error("Kiro sent back no token")
    stored = {
      access,
      refresh: stringOf(tokens.refreshToken),
      expires: expirySeconds(tokens.expiresIn),
      method: "social",
      loginProvider: packed.loginOption === "google" ? "Google" : "Github",
      region: "us-east-1",
      profile: kiroArnOf(tokens.profileArn),
      clientId: "",
      clientSecret: "",
      tokenURL: "",
      scope: "",
      builderID: false,
    }
  } else if (packed.loginOption) {
    throw new Error(
      "Finish the AWS sign-in step and paste the address it ends on.",
    )
  } else {
    const pending = readAwsPending(flow)
    if (!pending) {
      throw new Error(
        "Paste the address Kiro's sign-in page sent you to, then complete the AWS sign-in it opens.",
      )
    }
    if (packed.state !== pending.state) {
      throw new Error(
        "Kiro sign-in state mismatch: paste the address the browser showed after this sign-in.",
      )
    }
    if (!packed.code) throw new Error("AWS sent back no code")
    const response = await kiroFetch(
      `${kiroOidcUrl(pending.region)}/token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": KIRO_IDE_UA,
        },
        body: JSON.stringify({
          clientId: pending.clientId,
          clientSecret: pending.clientSecret,
          grantType: "authorization_code",
          redirectUri: pending.redirectUri,
          code: packed.code,
          codeVerifier: pending.verifier,
        }),
      },
      options,
    )
    const text = await response.text()
    if (!response.ok) {
      let detail = ""
      try {
        const parsed = recordValue(JSON.parse(text))
        detail = stringOf(
          parsed.error_description ?? parsed.message ?? parsed.error,
        )
      } catch {
        // not JSON
      }
      throw new Error(
        `the sign-in was refused (${response.status}): ${detail || response.statusText}`,
      )
    }
    const tokens = recordValue(JSON.parse(text))
    const access = stringOf(tokens.accessToken)
    if (!access) throw new Error("AWS sent back no token")
    stored = {
      access,
      refresh: stringOf(tokens.refreshToken),
      expires: expirySeconds(tokens.expiresIn),
      method: "idc",
      loginProvider: pending.provider,
      region: pending.region,
      profile: "",
      clientId: pending.clientId,
      clientSecret: pending.clientSecret,
      tokenURL: "",
      scope: "",
      builderID: kiroIsBuilderId(pending.provider),
    }
  }
  const who = await resolveKiroIdentity(stored, options)
  const displayName =
    who.email ? kiroNameOf(who.email, stored.loginProvider) : flow.label
  const connection = createOAuthConnection("kiro", flow.label)
  applyFlowSettingsToConnection(connection, flow)
  applyKiroStoredCredential(connection, stored, {
    email: who.email,
    accountName: displayName,
    plan: who.plan,
  })
  return connection
}

export const kiroOAuthStrategy: OAuthProviderStrategy = {
  flowType: "paste",
  start() {
    const started = createKiroOAuthStart()
    return Promise.resolve({
      authUrl: started.authUrl,
      state: started.state,
      pkce: started.pkce,
      redirectUri: started.redirectUri,
    })
  },
  advance({ flow, callback }) {
    return advanceKiroOAuth(flow, callback, flowFetchOptionsFor(flow))
  },
  exchange({ flow, code }) {
    if (!code) throw new Error("Kiro sign-in needs its callback address")
    return exchangeKiroOAuth(flow, code, flowFetchOptionsFor(flow))
  },
}

function flowFetchOptionsFor(
  flow: OAuthPendingFlow,
): KiroFetchOptions | undefined {
  return flow.proxyUrl ? { proxyUrl: flow.proxyUrl } : undefined
}

export interface KiroImportEntry {
  c?: KiroStoredCredential
  email: string
  error?: string
}

const squash = (value: string): string =>
  value.toLowerCase().replaceAll(/[^a-z]/g, "")
const word = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""
const pick = (
  record: Record<string, unknown>,
  ...keys: Array<string>
): string => keys.map((key) => word(record[key])).find(Boolean) ?? ""
const whenOf = (value: unknown): number => {
  if (typeof value === "number") {
    if (value <= 0) return 0
    return value < 1e11 ? value * 1000 : value
  }
  return timeOf(value)
}
const emailIn = (value: string): string =>
  /^([^\s()]+@[^\s()]+)(?: \([^()]*\))?$/.exec(value)?.[1] ?? ""

export function entryOfKiroSignIn(
  record: Record<string, unknown>,
): KiroImportEntry {
  const said = pick(
    record,
    "provider",
    "loginProvider",
    "idp",
    "loginMethod",
    "login_option",
  )
  const how = squash(
    pick(record, "authMethod", "auth_method", "auth", "method"),
  )
  const email = emailIn(pick(record, "email", "accountId"))
  if (squash(said) === "externalidp" || how === "externalidp") {
    return { error: EXTERNAL_IDP_ERROR, email }
  }
  let loginProvider = KIRO_IMPORT_WAYS[squash(said)] ?? ""
  if (said && !loginProvider) {
    return {
      error: `Kiro has no sign-in with ${JSON.stringify(said)}; provider is Google, Github, BuilderId or Enterprise`,
      email,
    }
  }
  const clientId = pick(record, "clientId", "client_id")
  const clientSecret = pick(record, "clientSecret", "client_secret")
  const start = pick(record, "startUrl", "start_url", "issuerUrl", "issuer_url")
  const aws =
    how === "idc"
    || how === "builderid"
    || !!clientId
    || !!start
    || Array.isArray(record.scopes)
  const social =
    loginProvider ?
      loginProvider === "Google" || loginProvider === "Github"
    : how === "social" || !aws
  if (!social && !loginProvider) {
    loginProvider =
      how === "builderid" || start === KIRO_BUILDER_ID_START ? "BuilderId"
      : start ? "Enterprise"
      : ""
  }
  const region =
    social ? "us-east-1" : (
      pick(record, "idcRegion", "idc_region", "authRegion", "region")
      || "us-east-1"
    )
  if (!KIRO_AWS_REGION.test(region)) {
    return { error: `${JSON.stringify(region)} isn't an AWS region`, email }
  }
  return {
    email,
    c: {
      access: pick(record, "accessToken", "access_token", "access"),
      refresh: pick(record, "refreshToken", "refresh_token", "refresh"),
      expires: whenOf(record.expiresAt ?? record.expires_at ?? record.expires),
      method: social ? "social" : "idc",
      loginProvider,
      region,
      profile: kiroArnOf(pick(record, "profileArn", "profile_arn")),
      clientId,
      clientSecret,
      tokenURL: pick(record, "tokenEndpoint", "token_endpoint"),
      scope: scopeOf(record.scopes ?? record.scope),
      builderID: kiroIsBuilderId(loginProvider),
    },
  }
}

export function parseKiroImportTexts(
  texts: Array<string>,
): Array<KiroImportEntry> {
  const registrations: Array<{ clientId: string; clientSecret: string }> = []
  const out: Array<KiroImportEntry> = []
  for (const text of texts) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      out.push({ error: "not JSON", email: "" })
      continue
    }
    const seen = new Set<unknown>()
    const walk = (value: unknown, depth: number): void => {
      if (!value || typeof value !== "object" || depth > 4 || seen.has(value))
        return
      seen.add(value)
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1)
        return
      }
      const record = value as Record<string, unknown>
      const credentials = asRecord(record.credentials)
      const merged = credentials ? { ...record, ...credentials } : record
      if (
        pick(
          merged,
          "refreshToken",
          "refresh_token",
          "refresh",
          "accessToken",
          "access_token",
          "access",
        )
      ) {
        out.push(entryOfKiroSignIn(merged))
        return
      }
      const clientId = pick(merged, "clientId", "client_id")
      const clientSecret = pick(merged, "clientSecret", "client_secret")
      if (clientId && clientSecret) {
        registrations.push({ clientId, clientSecret })
        return
      }
      for (const [key, entry] of Object.entries(record)) {
        const candidate = asRecord(entry)
        if (
          candidate
          && (candidate.type === "oauth" || candidate.type === "api")
          && !/^kiro(#|$)/i.test(key)
        ) {
          continue
        }
        walk(entry, depth + 1)
      }
    }
    walk(parsed, 0)
  }
  if (registrations.length === 1) {
    const registration = registrations[0]!
    for (const entry of out) {
      if (entry.c?.method === "idc" && !entry.c.clientId) {
        entry.c.clientId = registration.clientId
        entry.c.clientSecret = registration.clientSecret
      }
    }
  }
  if (out.length === 0 && registrations.length === 0) {
    return [{ error: "no Kiro sign-in in it (no refreshToken)", email: "" }]
  }
  return out
}

export interface ImportedKiroSignIn {
  stored: KiroStoredCredential
  who: KiroWho
  accountName: string
}

async function renewKiroForImport(
  stored: KiroStoredCredential,
  options?: KiroFetchOptions,
): Promise<KiroStoredCredential> {
  try {
    return await refreshKiroStoredCredential(stored, stored.refresh, options)
  } catch (error) {
    if (
      error instanceof HTTPError
      && [400, 401, 403].includes(error.response.status)
    ) {
      throw new Error(
        stored.method === "idc" ? REFUSED_IDC_ERROR : REFUSED_ERROR,
      )
    }
    throw error
  }
}

export async function importKiroSignIn(
  entry: KiroImportEntry,
  options?: KiroFetchOptions,
): Promise<ImportedKiroSignIn> {
  if (entry.error) throw new Error(entry.error)
  if (!entry.c) throw new Error("Kiro sign-in is missing its tokens")
  let stored = entry.c
  if (stored.method === "idc" && !(stored.clientId && stored.clientSecret)) {
    throw new Error(NO_CLIENT_ERROR)
  }
  let renewed = false
  if (!stored.access || !(stored.expires - Date.now() > KIRO_EARLY_MS)) {
    if (!stored.refresh) {
      throw new Error(
        "its access token has ended, and it has no refreshToken to renew it with",
      )
    }
    stored = await renewKiroForImport(stored, options)
    renewed = true
  }
  let who = await whoIsKiro(stored, options)
  if (!who.email && !renewed && stored.refresh) {
    stored = await renewKiroForImport(stored, options)
    who = await whoIsKiro(stored, options)
  }
  if (stored.method === "idc" && !stored.builderID) {
    try {
      stored.profiles = await kiroProfilesOf(stored, options)
      stored.profile =
        kiroFirstProfile(stored.profiles) || stored.profile || who.profile
    } catch {
      // keep resolved profile
    }
  } else if (stored.builderID) {
    stored.profile = KIRO_BUILDER_ID_PROFILE
  } else if (!stored.profile && who.profile) {
    stored.profile = who.profile
  }
  const tag = createHash("sha256")
    .update(entry.c.refresh || entry.c.access)
    .digest("hex")
    .slice(0, 8)
  const email = who.email || entry.email
  const accountName =
    email ? kiroNameOf(email, stored.loginProvider) : `Kiro account ${tag}`
  return { stored, who: { ...who, email }, accountName }
}

/** Import the local kiro-cli or Kiro IDE sign-in, refreshing it when needed. */
export async function importLocalKiroSignIn(
  options?: KiroFetchOptions,
): Promise<ImportedKiroSignIn> {
  const cli = await readKiroCliAuth()
  let stored = cli ?? (await readKiroIdeAuth())
  if (!stored) {
    throw new Error(
      "Neither kiro-cli nor the Kiro IDE is signed in on this server.",
    )
  }
  let renewed = false
  if (
    stored.method !== "apikey"
    && (!stored.access || stored.expires <= Date.now() + KIRO_EARLY_MS)
    && stored.refresh
  ) {
    stored = await renewKiroForImport(stored, options)
    renewed = true
    await saveBackKiroCredential(stored)
  }
  let who = await whoIsKiro(stored, options)
  if (!who.email && !renewed && stored.refresh) {
    stored = await renewKiroForImport(stored, options)
    await saveBackKiroCredential(stored)
    who = await whoIsKiro(stored, options)
  }
  if (stored.method === "idc" && !stored.builderID) {
    try {
      stored.profiles = await kiroProfilesOf(stored, options)
      stored.profile =
        kiroFirstProfile(stored.profiles) || stored.profile || who.profile
    } catch {
      // keep resolved profile
    }
  } else if (stored.builderID) {
    stored.profile = KIRO_BUILDER_ID_PROFILE
  } else if (!stored.profile && who.profile) {
    stored.profile = who.profile
  }
  const accountName =
    (who.email ? kiroNameOf(who.email, stored.loginProvider) : "")
    || (cli ? "kiro-cli's account" : "Kiro IDE's account")
  return { stored, who, accountName }
}

export { kiroExecutable, cliDbPath, ideDir }
