import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"
import {
  getConnectionProxyUrl,
  getMutableProviderConnection,
  persistProviderConnections,
  setCredentialContextField,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"

import { kiroStoredFromConnection } from "./auth"
import {
  KIRO_CREDIT_REGIONS,
  KIRO_EARLY_MS,
  KIRO_PROBE_MS,
  KIRO_REFUSED_MS,
  KIRO_SPENT_MS,
  kiroFirstProfile,
  kiroMachineId,
  kiroRegionOf,
  kiroTokenType,
} from "./constants"
import { kiroErrorResponse } from "./errors"
import { kiroKeyProfile, kiroProfileOf, kiroProfilesOf } from "./http"
import type { KiroAuthContext, KiroStoredCredential } from "./types"

interface KiroRegionState {
  profiles: Record<string, string>
  probed: number
  spent: Record<string, number>
  overage: Record<string, boolean>
  refused: Record<string, number>
}

const regionStates = new Map<string, KiroRegionState>()
const keyProfileAsked = new Set<string>()
const hydrated = new Set<string>()
const REGION_STATE_FIELD = "kiroRegionState"

function stateOf(key: string): KiroRegionState {
  let state = regionStates.get(key)
  if (!state) {
    state = { profiles: {}, probed: 0, spent: {}, overage: {}, refused: {} }
    regionStates.set(key, state)
  }
  return state
}

/** Restore region rotation state persisted on the connection after a restart. */
function hydrateRegionState(connection: ProviderConnection): void {
  if (hydrated.has(connection.id)) return
  hydrated.add(connection.id)
  const raw = connection.credentials[0]?.context?.[REGION_STATE_FIELD]
  if (typeof raw !== "string" || !raw) return
  let parsed: Record<string, unknown>
  try {
    parsed = asRecord(JSON.parse(raw)) ?? {}
  } catch {
    return
  }
  const state = stateOf(connection.id)
  const now = Date.now()
  for (const bucket of ["spent", "refused"] as const) {
    const entries = asRecord(parsed[bucket]) ?? {}
    for (const [region, until] of Object.entries(entries)) {
      if (typeof until !== "number" || until <= now) continue
      if (until > (state[bucket][region] ?? 0)) state[bucket][region] = until
    }
  }
  const overage = asRecord(parsed.overage) ?? {}
  for (const [region, on] of Object.entries(overage)) {
    if (on === true) state.overage[region] = true
  }
}

function persistRegionState(key: string): void {
  const live = getMutableProviderConnection(key)
  if (!live) return
  const state = stateOf(key)
  const now = Date.now()
  for (const bucket of [state.spent, state.refused]) {
    for (const [region, until] of Object.entries(bucket)) {
      if (until <= now) delete bucket[region]
    }
  }
  setCredentialContextField(
    live,
    REGION_STATE_FIELD,
    JSON.stringify({
      spent: state.spent,
      refused: state.refused,
      overage: state.overage,
    }),
  )
  void persistProviderConnections().catch(() => undefined)
}

export function markKiroRegionSpent(
  key: string,
  region: string,
  untilMs = 0,
): void {
  const state = stateOf(key)
  if (untilMs < 0) {
    delete state.spent[region]
  } else {
    const now = Date.now()
    state.spent[region] = untilMs > now ? untilMs : now + KIRO_SPENT_MS
  }
  persistRegionState(key)
}

export function markKiroRegionOverage(
  key: string,
  region: string,
  on: boolean,
): void {
  const state = stateOf(key)
  if (on) state.overage[region] = true
  else delete state.overage[region]
  persistRegionState(key)
}

export function markKiroRegionRefused(key: string, region: string): void {
  const state = stateOf(key)
  state.refused[region] = Date.now() + KIRO_REFUSED_MS
  state.probed = 0
  persistRegionState(key)
}

export function kiroRegionRefused(key: string, region: string): boolean {
  return (stateOf(key).refused[region] ?? 0) > Date.now()
}

export function kiroRegionProfiles(
  key: string,
): Record<string, string> | undefined {
  const state = regionStates.get(key)
  return state && Object.keys(state.profiles).length ?
      state.profiles
    : undefined
}

export function resetKiroRegionStatesForTest(): void {
  regionStates.clear()
  keyProfileAsked.clear()
  hydrated.clear()
}

export interface ResolveKiroAuthOptions {
  forceRefresh?: boolean
  failedAccessToken?: string
  signal?: AbortSignal
}

function liveConnection(connection: ProviderConnection): ProviderConnection {
  return getMutableProviderConnection(connection.id) ?? connection
}

function liveCredential(
  connection: ProviderConnection,
  credential: ApiCredential,
): ApiCredential {
  return (
    connection.credentials.find((item) => item.id === credential.id)
    ?? credential
  )
}

function regionUnavailable(
  open: Array<string>,
  state: KiroRegionState,
): HTTPError {
  const off = KIRO_CREDIT_REGIONS.filter((region) => !open.includes(region))
  const message =
    `Kiro credits used up in ${open.join(", ")}`
    + (off.length ?
      `; ${off.join(", ")} not enabled: ask your admin to enable it`
    : "")
    + "."
  const now = Date.now()
  const waits = open
    .map((region) => (state.spent[region] ?? 0) - now)
    .filter((wait) => wait > 0)
  return kiroErrorResponse(
    429,
    message,
    waits.length ? Math.min(...waits) : undefined,
  )
}

async function probeRegionProfiles(
  connection: ProviderConnection,
  stored: KiroStoredCredential,
  token: string,
  options: ResolveKiroAuthOptions,
): Promise<Record<string, string>> {
  const state = stateOf(connection.id)
  if (Date.now() - state.probed <= KIRO_PROBE_MS) return state.profiles
  state.probed = Date.now()
  try {
    const found = await kiroProfilesOf(
      { ...stored, access: token },
      {
        signal: options.signal,
        proxyUrl: getConnectionProxyUrl(connection),
      },
    )
    state.profiles = { ...state.profiles, ...found }
    const live = liveConnection(connection)
    const us = found["us-east-1"] ?? state.profiles["us-east-1"] ?? ""
    const eu = found["eu-central-1"] ?? state.profiles["eu-central-1"] ?? ""
    setCredentialContextField(live, "profileArnUsEast1", us)
    setCredentialContextField(live, "profileArnEuCentral1", eu)
    const primary = kiroFirstProfile(state.profiles)
    if (primary) setCredentialContextField(live, "profileArn", primary)
    void persistProviderConnections().catch(() => undefined)
  } catch {
    // keep any previously known profiles
  }
  return state.profiles
}

export async function resolveKiroAuth(
  connection: ProviderConnection,
  credential: ApiCredential,
  options: ResolveKiroAuthOptions = {},
): Promise<KiroAuthContext> {
  let live = liveConnection(connection)
  let cred = liveCredential(live, credential)
  let stored = kiroStoredFromConnection(live)
  hydrateRegionState(live)

  if (stored.method === "apikey") {
    const token = cred.value || stored.access
    if (!token) {
      throw kiroErrorResponse(401, "Kiro API key is missing")
    }
    if (!stored.profile && !keyProfileAsked.has(connection.id)) {
      keyProfileAsked.add(connection.id)
      const profile = await kiroKeyProfile(
        { access: token },
        {
          signal: options.signal,
          proxyUrl: getConnectionProxyUrl(live),
        },
      )
      if (profile) {
        stored = { ...stored, profile }
        setCredentialContextField(live, "profileArn", profile)
        void persistProviderConnections().catch(() => undefined)
      }
    }
    return {
      token,
      tokenType: "API_KEY",
      idc: false,
      profile: "",
      region: kiroRegionOf(stored.profile, "us-east-1"),
      machineId: kiroMachineId(connection.id),
    }
  }

  const currentToken = cred.value || stored.access
  const nearExpiry =
    stored.expires > 0 && stored.expires - Date.now() <= KIRO_EARLY_MS
  const shouldRefresh = (options.forceRefresh || nearExpiry) && !!stored.refresh
  if (shouldRefresh) {
    const token = await ensureOAuthConnectionAccessToken(live, cred, {
      forceRefresh: true,
      failedAccessToken: options.failedAccessToken ?? currentToken,
    })
    if (token && token !== currentToken) {
      live = liveConnection(connection)
      cred = liveCredential(live, credential)
      stored = kiroStoredFromConnection(live)
    }
  }
  const token = cred.value || stored.access
  if (!token) {
    throw kiroErrorResponse(401, "Kiro sign-in is missing its access token")
  }

  if (stored.method === "idc" && !stored.builderID) {
    const state = stateOf(connection.id)
    let profiles: Record<string, string> = {
      ...state.profiles,
      ...stored.profiles,
    }
    const missingRegion = KIRO_CREDIT_REGIONS.some(
      (region) => !profiles[region],
    )
    if (missingRegion && Date.now() - state.probed > KIRO_PROBE_MS) {
      profiles = await probeRegionProfiles(connection, stored, token, options)
      profiles = { ...profiles, ...stored.profiles }
    }
    if (stored.profile) {
      const profileRegion = kiroRegionOf(stored.profile, stored.region)
      if (!kiroRegionRefused(connection.id, profileRegion)) {
        profiles[profileRegion] ??= stored.profile
      }
    }
    const open = KIRO_CREDIT_REGIONS.filter((region) => profiles[region])
    if (open.length > 0) {
      const now = Date.now()
      const taking = open.filter(
        (region) => !kiroRegionRefused(connection.id, region),
      )
      const candidates = taking.length > 0 ? taking : open
      const liveRegions = candidates.filter(
        (region) => !((state.spent[region] ?? 0) > now),
      )
      const pick =
        liveRegions.find((region) => !state.overage[region]) ?? liveRegions[0]
      if (!pick) throw regionUnavailable(open, state)
      return {
        token,
        tokenType: kiroTokenType(stored.method),
        idc: true,
        profile: profiles[pick]!,
        region: pick,
        key: connection.id,
        profiles,
        open,
        machineId: kiroMachineId(connection.id),
      }
    }
  }

  let profile = stored.profile
  if (!profile) {
    profile = await kiroProfileOf(
      { ...stored, access: token },
      {
        signal: options.signal,
        proxyUrl: getConnectionProxyUrl(live),
      },
    )
    if (profile) {
      setCredentialContextField(live, "profileArn", profile)
      void persistProviderConnections().catch(() => undefined)
    }
  }
  return {
    token,
    tokenType: kiroTokenType(stored.method),
    idc: stored.method === "idc",
    profile,
    region: kiroRegionOf(profile, stored.region),
    machineId: kiroMachineId(connection.id),
  }
}

export function kiroAuthTwoRegions(auth: KiroAuthContext): boolean {
  return Boolean(
    auth.key
      && auth.profiles
      && KIRO_CREDIT_REGIONS.some((region) => auth.profiles?.[region]),
  )
}
