import {
  getGuardConfig,
  GUARD_CONFIG_VERSION,
  loadGuardConfigFromPersistence,
  resetGuardConfigForTest,
  setGuardConfig,
  type GuardConfig,
} from "~/lib/guard-config"
import { configurationMutex } from "~/lib/configuration-transaction"
import { logger } from "~/lib/logger"
import { PATHS } from "~/lib/paths"
import { Repository } from "~/lib/repository"
import { globalTimers } from "~/lib/timer-registry"

import type { GuardPersistence } from "./types"

import {
  getBlacklist,
  isExpired,
  pruneExpiredBlacklistEntries,
} from "./blacklist"
import {
  CLEANUP_INTERVAL_MS,
  SNAPSHOT_WINDOW_MS,
  customUaWhitelist,
  ipBlacklist,
  ipSnapshots,
  uaBlacklist,
  uaSnapshots,
} from "./state"

let cleanupTimer: ReturnType<typeof setInterval> | undefined
let persistenceEnabled = true

export function ensureCleanup() {
  if (cleanupTimer) return
  cleanupTimer = globalTimers.interval(() => {
    const cutoff = Date.now() - SNAPSHOT_WINDOW_MS
    for (const [key, snap] of ipSnapshots) {
      if (snap.lastSeenAt < cutoff) ipSnapshots.delete(key)
    }
    for (const [key, snap] of uaSnapshots) {
      if (snap.lastSeenAt < cutoff) uaSnapshots.delete(key)
    }

    const removed = pruneExpiredBlacklistEntries()
    if (removed > 0) {
      void saveGuard()
    }
  }, CLEANUP_INTERVAL_MS)
}

// ── Persistence ────────────────────────────────────────────────

const guardRepository = new Repository<GuardSnapshot>({
  mutex: configurationMutex,
  filePath: () => PATHS.GUARD_PATH,
  serialize: (data) => JSON.stringify(data, null, 2),
  deserialize: (raw) => {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== "object"
      || parsed === null
      || Array.isArray(parsed)
    ) {
      throw new Error("guard.json must contain an object")
    }
    const data = parsed as GuardPersistence
    if (data.blacklist !== undefined && !Array.isArray(data.blacklist)) {
      throw new Error("guard.json blacklist must be an array")
    }
    if (data.uaWhitelist !== undefined && !Array.isArray(data.uaWhitelist)) {
      throw new Error("guard.json UA whitelist must be an array")
    }
    return {
      blacklist: data.blacklist ?? [],
      uaWhitelist: data.uaWhitelist ?? [],
      config: data.config ?? {},
      configVersion: data.configVersion,
    }
  },
  corruptMessage: "guard.json is corrupt",
  failOnCorruption: true,
})

export async function loadGuard(): Promise<void> {
  const data = await guardRepository.load()
  if (!data) return
  for (const entry of data.blacklist || []) {
    if (isExpired(entry)) continue
    const map = entry.type === "ip" ? ipBlacklist : uaBlacklist
    map.set(entry.value, { ...entry, source: entry.source ?? "manual" })
  }
  for (const pattern of data.uaWhitelist || []) {
    if (!customUaWhitelist.includes(pattern)) {
      customUaWhitelist.push(pattern)
    }
  }
  if (data.config) {
    loadGuardConfigFromPersistence(
      data.config as Partial<GuardConfig>,
      data.configVersion,
    )
  }
  // Stamp the file once. Without this, a legacy file would re-run the
  // one-time default repair on every startup and keep overwriting values an
  // admin chose deliberately.
  if (data.configVersion !== GUARD_CONFIG_VERSION) {
    await saveGuard()
  }
  logger.info(
    `Guard loaded: ${ipBlacklist.size} blocked IPs, ${uaBlacklist.size} blocked UAs, ${customUaWhitelist.length} custom UA patterns`,
  )
}

interface GuardSnapshot extends GuardPersistence {
  blacklist: NonNullable<GuardPersistence["blacklist"]>
  uaWhitelist: NonNullable<GuardPersistence["uaWhitelist"]>
  config: NonNullable<GuardPersistence["config"]>
}

function snapshotGuard(): GuardSnapshot {
  return {
    blacklist: getBlacklist(),
    uaWhitelist: [...customUaWhitelist],
    config: { ...getGuardConfig() },
    configVersion: GUARD_CONFIG_VERSION,
  }
}

function restoreGuard(snapshot: GuardSnapshot): void {
  ipBlacklist.clear()
  uaBlacklist.clear()
  for (const entry of snapshot.blacklist) {
    const map = entry.type === "ip" ? ipBlacklist : uaBlacklist
    map.set(entry.value, { ...entry })
  }
  customUaWhitelist.splice(0, customUaWhitelist.length, ...snapshot.uaWhitelist)
  loadGuardConfigFromPersistence(snapshot.config, snapshot.configVersion)
}

export async function saveGuard(): Promise<void> {
  if (!persistenceEnabled) return
  await guardRepository.save(snapshotGuard())
}

/** Serialize one config edit with every background save and roll back on error. */
export async function mutateGuard<R>(
  operation: () => R | Promise<R>,
): Promise<R> {
  return persistenceEnabled ?
      guardRepository.mutate(snapshotGuard, operation, restoreGuard)
    : operation()
}

export async function updateGuardConfig(
  patch: Parameters<typeof setGuardConfig>[0],
): Promise<ReturnType<typeof setGuardConfig>> {
  return mutateGuard(() => setGuardConfig(patch))
}

export function resetGuardForTest(
  options: { persistence?: boolean } = {},
): void {
  persistenceEnabled = options.persistence ?? false
  ipBlacklist.clear()
  uaBlacklist.clear()
  ipSnapshots.clear()
  uaSnapshots.clear()
  customUaWhitelist.splice(0)
  resetGuardConfigForTest()
  if (cleanupTimer) {
    clearInterval(cleanupTimer)
    cleanupTimer = undefined
  }
}
