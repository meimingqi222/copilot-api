import { createHash } from "node:crypto"
import { hostname, platform, release } from "node:os"

export const KIRO_PORTAL = "https://app.kiro.dev"
export const KIRO_AUTH_SERVICE = "https://prod.us-east-1.auth.desktop.kiro.dev"

/** Region shape accepted before a region is put into an AWS host name. */
export const KIRO_AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/

/** Kiro's sign-in page sends the browser back to one of the IDE's ports. */
export const KIRO_CALLBACK_PORTS = [
  3128, 4649, 6588, 8008, 9091, 49153, 50153, 51153, 52153, 53153,
] as const
/**
 * The loopback port named in the pasted-flow redirect URI. Nothing listens
 * on it: the browser's address bar is copied back into the admin UI, as with
 * the other manual-callback providers.
 */
export const KIRO_CALLBACK_PORT = 49153

export const KIRO_SCOPES = [
  "codewhisperer:completions",
  "codewhisperer:analysis",
  "codewhisperer:conversations",
  "codewhisperer:transformations",
  "codewhisperer:taskassist",
] as const

/**
 * A Builder ID sign-in has no profile of its own; Kiro IDE and kiro-cli use
 * this service profile for its models, usage and chat.
 */
export const KIRO_BUILDER_ID_START = "https://view.awsapps.com/start"
export const KIRO_BUILDER_ID_PROFILE =
  "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX"

export const KIRO_CREDIT_REGIONS = ["us-east-1", "eu-central-1"] as const
export const KIRO_KEY_REGIONS = ["us-east-1", "eu-central-1"] as const

export const KIRO_EARLY_MS = 2 * 60 * 1000
export const KIRO_LEAD_MS = 10 * 60 * 1000
export const KIRO_PROBE_MS = 10 * 60 * 1000
export const KIRO_SPENT_MS = 60 * 60 * 1000
export const KIRO_REFUSED_MS = 60 * 60 * 1000

export const KIRO_USER_RATE = "USER_REQUEST_RATE_EXCEEDED"
export const KIRO_USER_RATE_WAIT = 30_000
export const KIRO_TOO_LONG = "input is too long for the model's context: "

export const KIRO_STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  409: "Conflict",
  413: "Request Entity Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

/** Validate a region before it is interpolated into an AWS host name. */
export function kiroHostRegion(region: unknown): string {
  const value = String(region ?? "")
  if (!KIRO_AWS_REGION.test(value)) {
    throw new Error(`${JSON.stringify(value)} isn't an AWS region`)
  }
  return value
}

export const kiroOidcUrl = (region: string): string =>
  `https://oidc.${kiroHostRegion(region)}.amazonaws.com`
export const kiroRuntimeUrl = (region: string): string =>
  `https://runtime.${kiroHostRegion(region)}.kiro.dev`
export const kiroManagementUrl = (region: string): string =>
  `https://management.${kiroHostRegion(region)}.kiro.dev`
export const kiroRefreshUrl = (region: string): string =>
  `https://prod.${kiroHostRegion(region)}.auth.desktop.kiro.dev/refreshToken`

export const KIRO_UA_DESKTOP = "Kiro-Desktop/0.2.13 (darwin; arm64)"

const hostMachineId = createHash("sha256")
  .update(`copilot-api:${hostname()}`)
  .digest("hex")
export const KIRO_MACHINE_ID = hostMachineId

/**
 * The IDE identifies an install by a stable machine id. Accounts on the same
 * host each get their own so two Kiro logins don't share a device fingerprint.
 */
export const kiroMachineId = (key: string): string =>
  createHash("sha256").update(`copilot-api:${hostname()}:${key}`).digest("hex")

/** The IDE's sign-in client user agent. */
export const KIRO_IDE_UA = `KiroIDE-1.1.70-${hostMachineId}`
export const KIRO_IDE_VERSION = "1.4.121"
export const KIRO_IDE_KAS = "0.66.89"
export const KIRO_IDE_NODE = "24.22.1"
export const kiroIdeApp = (machineId: string): string =>
  `KiroIDE-${KIRO_IDE_VERSION}-${machineId}-KAS/${KIRO_IDE_KAS} acp-client/kiro-ide`
export const KIRO_IDE_APP = kiroIdeApp(hostMachineId)
const sdkPart = (value: string): string =>
  value.replaceAll(/[^!$%&'*+\-.^_`|~\w#]/g, "-")
export const kiroIdeSdkUa = (machineId: string): string =>
  `aws-sdk-js/1.0.0 ua/2.1 os/${sdkPart(platform())}#${sdkPart(release())} lang/js md/nodejs#${KIRO_IDE_NODE} api/kiroruntime#1.0.0 m/N ${kiroIdeApp(machineId)}`
export const KIRO_IDE_SDK_UA = kiroIdeSdkUa(hostMachineId)

export const KIRO_TRIES = 3
export const KIRO_PACE = { base: 1000, jitter: 0.2, max: 20_000 } as const
/** Minimum gap between two requests sent with the same account. */
export const KIRO_GAP_MS = 1000
/** How long to wait for Kiro's response headers before giving up. */
export const KIRO_CHAT_TIMEOUT = 120_000

export const kiroIsBuilderId = (provider: unknown): boolean =>
  String(provider ?? "").toLowerCase() === "builderid"

export function kiroTwoRegions(method: string, builderID: boolean): boolean {
  return method === "idc" && !builderID
}

export const kiroUidOf = (loginProvider: unknown): string =>
  String(loginProvider ?? "")
    .trim()
    .toLowerCase()

const WAYS: Record<string, string> = {
  google: "Google",
  github: "GitHub",
  builderid: "Builder ID",
  enterprise: "IAM Identity Center",
  internal: "Internal",
}

/** Display identity: the email and the way it signed in, as Kiro names it. */
export const kiroNameOf = (email: string, loginProvider: unknown): string =>
  WAYS[kiroUidOf(loginProvider)] ?
    `${email} (${WAYS[kiroUidOf(loginProvider)]})`
  : email

export const kiroBareEmail = (value: unknown): boolean =>
  typeof value === "string" && /^[^\s()]+@[^\s()]+$/.test(value)

const PROFILE_ARN =
  /^arn:aws:codewhisperer:[a-z]{2}(?:-[a-z]+)+-\d{1,2}:\d{12}:profile\/[A-Za-z0-9_-]+$/

/** A profile ARN in the exact shape Kiro gives one, else "". */
export const kiroArnOf = (value: unknown): string => {
  const trimmed = String(value ?? "").trim()
  return PROFILE_ARN.test(trimmed) ? trimmed : ""
}

/**
 * The API region is the profile's when it is one of Kiro's credit regions,
 * else the nearer of Kiro's two to where the account signed in.
 */
export function kiroRegionOf(profile: unknown, signedIn: unknown): string {
  const parts = String(profile ?? "").split(":")
  if (
    parts.length > 4
    && (KIRO_CREDIT_REGIONS as ReadonlyArray<string>).includes(parts[3] ?? "")
  )
    return parts[3]!
  return String(signedIn ?? "").startsWith("eu-") ? "eu-central-1" : "us-east-1"
}

export function kiroTokenType(method: string): string {
  if (method === "apikey") return "API_KEY"
  if (method === "external-idp") return "EXTERNAL_IDP"
  if (method === "machine-token") return "KIRO_MACHINE_TOKEN"
  return ""
}

export function kiroPlanName(title: unknown): string {
  return String(title ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      word === "kiro" ? "Kiro" : word[0]!.toUpperCase() + word.slice(1),
    )
    .join(" ")
}

export function kiroFirstProfile(
  profiles: Record<string, string> | undefined,
): string {
  if (!profiles) return ""
  for (const region of KIRO_CREDIT_REGIONS) {
    const arn = profiles[region]
    if (arn) return arn
  }
  return Object.values(profiles)[0] ?? ""
}

export function kiroSameProfiles(
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined,
): boolean {
  const leftKeys = Object.keys(left ?? {})
  const rightKeys = Object.keys(right ?? {})
  return (
    leftKeys.length === rightKeys.length
    && leftKeys.every((key) => left?.[key] === right?.[key])
  )
}

export function kiroIsThinksModel(id: string): boolean {
  return /claude/i.test(id) || id === "auto"
}

export const KIRO_BUDGETS: Record<string, number> = {
  low: 10000,
  medium: 20000,
  high: 30000,
  xhigh: 50000,
  max: 50000,
}

export const KIRO_THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"]
