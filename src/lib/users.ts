import { createHash, randomBytes, randomUUID } from "node:crypto"

import { configurationMutex } from "~/lib/configuration-transaction"
import { logger } from "~/lib/logger"
import { PATHS } from "~/lib/paths"
import { Repository } from "~/lib/repository"
import { parseModelRef } from "~/lib/route-target/model-reference"
import { hashSecret, verifySecret } from "~/lib/secret-hash"
import { state } from "~/lib/state"
import { globalTimers } from "~/lib/timer-registry"

export type ApiKeyScope = "inference" | "admin"

export interface UserApiKey {
  id: string
  userId: string
  name: string
  /** Safe display prefix (e.g. "sk-1a2b3c4d"), never the full key. */
  keyPrefix: string
  hashedKey: string
  /** SHA-256 fingerprint of the raw key — fast lookup index, not a secret. */
  keyFingerprint: string
  enabled: boolean
  allowedModels: Array<string>
  quotaLimit: number
  usedTokens: number
  expiresAt?: number
  /**
   * Permission scopes for this API key.
   * User-minted keys default to ["inference"] and must never access /admin/api/*.
   */
  scopes?: Array<ApiKeyScope>
  createdAt: number
  lastUsedAt?: number
}

export type PublicUserApiKey = Omit<UserApiKey, "hashedKey" | "keyFingerprint">

export interface User {
  id: string
  username: string
  /**
   * Legacy single-key hash kept synchronized with the primary/legacy key for
   * v1 disk compatibility and existing callers. Empty string for password-only
   * users who have not minted an API key yet.
   */
  hashedApiKey: string
  /** SHA-256 fingerprint of the legacy/primary raw key. */
  keyFingerprint?: string
  /** Web dashboard login password hash (scrypt/sha256). */
  passwordHash?: string
  /** Hint prompting the user to change an admin-assigned initial password. */
  mustChangePassword?: boolean
  /** Epoch ms after which the user's keys are rejected (401). Absent = never expires. */
  expiresAt?: number
  quotaLimit: number
  usedTokens: number
  allowedModels?: Array<string>
  /** Multi-key distribution pool owned by this user (1 User : N API Keys). */
  apiKeys?: Array<UserApiKey>
  enabled: boolean
  role: "admin" | "user"
  createdAt: number
  updatedAt?: number
  lastUsedAt?: number
  lastLoginAt?: number
}

export interface UserWithKey extends User {
  apiKey: string
}

export interface VerifiedApiKeyMatch {
  user: User
  apiKey: UserApiKey
}

export type PublicUser = Omit<
  User,
  "hashedApiKey" | "keyFingerprint" | "passwordHash" | "apiKeys"
> & {
  hasPassword: boolean
  apiKeyCount: number
}

export const DEFAULT_ADMIN_USERNAME = "admin"
const LEGACY_KEY_ID_PREFIX = "legacy-key-"

export const fingerprintKey = (raw: string): string =>
  createHash("sha256").update(raw).digest("hex")

function makeKeyPrefix(rawKey: string): string {
  if (rawKey.length <= 12) return `${rawKey.slice(0, 6)}...`
  return `${rawKey.slice(0, 11)}...`
}

// Short-TTL verification cache: scrypt is intentionally slow (~tens of ms),
// so a verified key maps fingerprint → { userId, apiKeyId } for 60s. Every hit
// re-resolves both user and key from state and re-checks enabled/expiry, and
// all mutations drop the user's entries immediately.
const VERIFY_CACHE_TTL_MS = 60_000
const verifyCache = new Map<
  string,
  { userId: string; apiKeyId: string; expires: number }
>()

export function dropVerifyCacheForUser(id: string): void {
  for (const [fp, entry] of verifyCache) {
    if (entry.userId === id) verifyCache.delete(fp)
  }
}

export function clearVerifyCacheForTest(): void {
  verifyCache.clear()
}

export function isUserExpired(user: User, now = Date.now()): boolean {
  return typeof user.expiresAt === "number" && user.expiresAt <= now
}

export function isApiKeyExpired(key: UserApiKey, now = Date.now()): boolean {
  return typeof key.expiresAt === "number" && key.expiresAt <= now
}

/** Finite-number check for an expiry timestamp patch value. */
export function isValidExpiry(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

const usersRepository = new Repository<Array<User>>({
  mutex: configurationMutex,
  filePath: () => PATHS.USERS_PATH,
  serialize: (data) => JSON.stringify(data, null, 2),
  deserialize: (raw) => JSON.parse(raw) as Array<User>,
  corruptMessage: "users.json is corrupt",
  failOnCorruption: true,
})

/**
 * Returns the effective API keys for a user.
 * Handles both migrated users (with `user.apiKeys`) and synthetic in-memory
 * test fixtures that only set `user.hashedApiKey`.
 */
export function effectiveUserApiKeys(user: User): Array<UserApiKey> {
  if (Array.isArray(user.apiKeys)) {
    return user.apiKeys
  }
  if (!user.hashedApiKey) return []
  return [
    {
      id: `${LEGACY_KEY_ID_PREFIX}${user.id}`,
      userId: user.id,
      name: "default",
      keyPrefix: "sk-...",
      hashedKey: user.hashedApiKey,
      keyFingerprint: user.keyFingerprint ?? "",
      enabled: user.enabled,
      allowedModels: normalizeAllowedModels(user.allowedModels ?? []),
      quotaLimit: user.quotaLimit ?? 0,
      usedTokens: user.usedTokens ?? 0,
      expiresAt: user.expiresAt,
      scopes: user.role === "admin" ? ["inference", "admin"] : ["inference"],
      createdAt: user.createdAt,
      lastUsedAt: user.lastUsedAt,
    },
  ]
}

export function findUserById(id: string): User | undefined {
  return state.users.find((u) => u.id === id)
}

export function findUserByUsername(username: string): User | undefined {
  const lowered = username.trim().toLowerCase()
  if (!lowered) return undefined
  return state.users.find((u) => u.username.toLowerCase() === lowered)
}

export function getDefaultAdminUser(): User | undefined {
  const exactEnabled = state.users.find(
    (u) =>
      u.role === "admin"
      && u.enabled
      && u.username.toLowerCase() === DEFAULT_ADMIN_USERNAME,
  )
  if (exactEnabled) return exactEnabled
  const anyEnabled = state.users.find((u) => u.role === "admin" && u.enabled)
  if (anyEnabled) return anyEnabled
  const exactAny = state.users.find(
    (u) =>
      u.role === "admin" && u.username.toLowerCase() === DEFAULT_ADMIN_USERNAME,
  )
  return exactAny ?? state.users.find((u) => u.role === "admin")
}

export function getDefaultOwnerUserId(): string | undefined {
  return getDefaultAdminUser()?.id
}

export function countEnabledAdmins(): number {
  return state.users.filter((u) => u.role === "admin" && u.enabled).length
}

async function mutateUsers<R>(operation: () => R | Promise<R>): Promise<R> {
  return usersRepository.mutate(
    () => structuredClone(state.users),
    operation,
    (previousUsers) => {
      state.users = previousUsers
    },
  )
}

/**
 * Ensure a default admin user exists in `state.users`.
 * Used during initial setup, boot password sync, and legacy data migration.
 */
export async function ensureDefaultAdminUser(
  opts: {
    username?: string
    password?: string
    passwordHash?: string
    save?: boolean
  } = {},
): Promise<User> {
  const normalizedHash =
    opts.passwordHash
    ?? (opts.password ? normalizePasswordHash(opts.password) : undefined)
  const existingAdmin = getDefaultAdminUser()
  if (
    existingAdmin
    && (!normalizedHash || existingAdmin.passwordHash === normalizedHash)
  ) {
    return existingAdmin
  }
  const operation = () => {
    let admin = getDefaultAdminUser()
    if (!admin) {
      const desiredName = opts.username?.trim() || DEFAULT_ADMIN_USERNAME
      admin = {
        id: randomUUID(),
        username: desiredName,
        hashedApiKey: "",
        passwordHash: normalizedHash,
        quotaLimit: 0,
        usedTokens: 0,
        allowedModels: [],
        apiKeys: [],
        enabled: true,
        role: "admin",
        createdAt: Date.now(),
      }
      state.users.push(admin)
    } else if (normalizedHash && admin.passwordHash !== normalizedHash) {
      admin.passwordHash = normalizedHash
      admin.updatedAt = Date.now()
    }
    return admin
  }
  return opts.save === false ? operation() : mutateUsers(operation)
}

function normalizePasswordHash(passwordOrHash: string): string {
  if (
    passwordOrHash.startsWith("scrypt$")
    || passwordOrHash.startsWith("sha256:")
  ) {
    return passwordOrHash
  }
  return hashSecret(passwordOrHash)
}

export async function loadUsers(): Promise<void> {
  const rawUsers = await usersRepository.load()
  const hadRawUsers = Boolean(rawUsers && rawUsers.length > 0)
  state.users = rawUsers ? rawUsers.map((user) => normalizeUser(user)) : []
  verifyCache.clear()

  let mutated = false

  // Sync configured admin password (from env/CLI or stats.db) onto the default
  // admin user so username+password login works immediately after upgrade.
  if (state.adminPassword) {
    const existingAdmin = getDefaultAdminUser()
    if (!existingAdmin) {
      await ensureDefaultAdminUser({
        password: state.adminPassword,
        save: false,
      })
      mutated = true
    } else if (!existingAdmin.passwordHash) {
      existingAdmin.passwordHash = normalizePasswordHash(state.adminPassword)
      mutated = true
    } else if (
      !verifySecretIfPlaintextMatches(
        state.adminPassword,
        existingAdmin.passwordHash,
      )
    ) {
      // Env/CLI override changed the admin password — sync onto default admin.
      existingAdmin.passwordHash = normalizePasswordHash(state.adminPassword)
      mutated = true
    }
  }

  // If a legacy API key is configured (--api-key / API_KEY), ensure the admin
  // user holds a matching API key with admin scope for backward compatibility.
  if (state.legacyApiKey) {
    const rawLegacyKey = state.legacyApiKey
    const fp = fingerprintKey(rawLegacyKey)
    const existingMatch = findApiKeyMatchByRawKey(rawLegacyKey)
    if (!existingMatch) {
      const admin =
        getDefaultAdminUser()
        ?? (await ensureDefaultAdminUser({
          password: state.adminPassword,
          save: false,
        }))
      const hashed = hashSecret(rawLegacyKey)
      admin.apiKeys ??= []
      const existingLegacyEntry = admin.apiKeys.find(
        (k) => k.id === `${LEGACY_KEY_ID_PREFIX}env`,
      )
      if (existingLegacyEntry) {
        existingLegacyEntry.hashedKey = hashed
        existingLegacyEntry.keyFingerprint = fp
        existingLegacyEntry.keyPrefix = makeKeyPrefix(rawLegacyKey)
        existingLegacyEntry.enabled = true
        existingLegacyEntry.scopes = ["inference", "admin"]
      } else {
        admin.apiKeys.push({
          id: `${LEGACY_KEY_ID_PREFIX}env`,
          userId: admin.id,
          name: "legacy-env",
          keyPrefix: makeKeyPrefix(rawLegacyKey),
          hashedKey: hashed,
          keyFingerprint: fp,
          enabled: true,
          allowedModels: [],
          quotaLimit: 0,
          usedTokens: 0,
          scopes: ["inference", "admin"],
          createdAt: Date.now(),
        })
      }
      admin.hashedApiKey = hashed
      admin.keyFingerprint = fp
      mutated = true
    } else if (!existingMatch.apiKey.keyFingerprint) {
      existingMatch.apiKey.keyFingerprint = fp
      if (existingMatch.user.hashedApiKey === existingMatch.apiKey.hashedKey) {
        existingMatch.user.keyFingerprint = fp
      }
      mutated = true
    }
  }

  // Only persist on boot when upgrading existing on-disk users or syncing
  // explicit admin credentials (avoid creating users.json in unauthenticated
  // dev/test boots).
  if (mutated && (hadRawUsers || Boolean(state.adminPassword))) {
    await saveUsers()
  }
}

function verifySecretIfPlaintextMatches(
  configured: string,
  storedHash: string,
): boolean {
  if (configured === storedHash) return true
  if (configured.startsWith("scrypt$") || configured.startsWith("sha256:")) {
    return false
  }
  return verifySecret(configured, storedHash)
}

async function saveUsers(): Promise<void> {
  await usersRepository.save(state.users)
}

const USER_TOKENS_FLUSH_MS = 5_000
let userTokensDirty = false
let userTokensFlushTimer: ReturnType<typeof setInterval> | null = null

/** Start the periodic flush of coalesced token counts. Idempotent. */
export function startUserTokenFlusher(): void {
  if (userTokensFlushTimer) return
  userTokensFlushTimer = globalTimers.interval(() => {
    void flushUserTokens()
  }, USER_TOKENS_FLUSH_MS)
}

export function stopUserTokenFlusherForTest(): void {
  if (userTokensFlushTimer) {
    globalTimers.clearInterval(userTokensFlushTimer)
    userTokensFlushTimer = null
  }
}

/** Persist pending token counts if any. No-op when nothing changed. */
export async function flushUserTokens(): Promise<void> {
  if (!userTokensDirty) return
  userTokensDirty = false
  try {
    await saveUsers()
  } catch (error) {
    userTokensDirty = true
    logger.warn("Failed to flush user token counts:", error)
  }
}

function buildApiKeyRecord(input: {
  userId: string
  name: string
  rawKey: string
  quotaLimit?: number
  allowedModels?: Array<string>
  expiresAt?: number
  scopes?: Array<ApiKeyScope>
}): UserApiKey {
  return {
    id: randomUUID(),
    userId: input.userId,
    name: input.name.trim() || "default",
    keyPrefix: makeKeyPrefix(input.rawKey),
    hashedKey: hashSecret(input.rawKey),
    keyFingerprint: fingerprintKey(input.rawKey),
    enabled: true,
    allowedModels: normalizeAllowedModels(input.allowedModels ?? []),
    quotaLimit: Math.max(0, Math.floor(input.quotaLimit ?? 0)),
    usedTokens: 0,
    expiresAt: input.expiresAt,
    scopes: input.scopes ?? ["inference"],
    createdAt: Date.now(),
  }
}

export function createUserSync(
  username: string,
  quotaLimit = 0,
  role: "admin" | "user" = "user",
  allowedModels: Array<string> = [],
  opts: {
    expiresAt?: number
    password?: string
    mustChangePassword?: boolean
  } = {},
): UserWithKey {
  const userId = randomUUID()
  const rawKey = `sk-${randomBytes(32).toString("hex")}`
  const primaryKey = buildApiKeyRecord({
    userId,
    name: "default",
    rawKey,
    quotaLimit,
    allowedModels,
    expiresAt: opts.expiresAt,
    scopes: role === "admin" ? ["inference", "admin"] : ["inference"],
  })
  const user: User = {
    id: userId,
    username,
    hashedApiKey: primaryKey.hashedKey,
    keyFingerprint: primaryKey.keyFingerprint,
    passwordHash: opts.password ? hashSecret(opts.password) : undefined,
    mustChangePassword: opts.mustChangePassword,
    expiresAt: opts.expiresAt,
    quotaLimit,
    usedTokens: 0,
    allowedModels: normalizeAllowedModels(allowedModels),
    apiKeys: [primaryKey],
    enabled: true,
    role,
    createdAt: Date.now(),
  }
  state.users.push(user)
  return { ...user, apiKey: rawKey }
}

export async function createUser(
  username: string,
  quotaLimit = 0,
  role: "admin" | "user" = "user",
  allowedModels: Array<string> = [],
  opts: {
    expiresAt?: number
    password?: string
    mustChangePassword?: boolean
  } = {},
): Promise<UserWithKey> {
  return mutateUsers(() =>
    createUserSync(username, quotaLimit, role, allowedModels, opts),
  )
}

/**
 * Create a login-capable user account (admin-provisioned).
 * Does not mint an unsolicited API key unless `initialKeyName` is provided;
 * users mint and distribute their own API keys from the dashboard.
 */
export async function createLoginUser(input: {
  username: string
  password: string
  role?: "admin" | "user"
  enabled?: boolean
  mustChangePassword?: boolean
  quotaLimit?: number
  allowedModels?: Array<string>
  expiresAt?: number
}): Promise<User> {
  return mutateUsers(() => {
    const user: User = {
      id: randomUUID(),
      username: input.username.trim(),
      hashedApiKey: "",
      passwordHash: hashSecret(input.password),
      mustChangePassword: input.mustChangePassword ?? false,
      expiresAt: input.expiresAt,
      quotaLimit: Math.max(0, Math.floor(input.quotaLimit ?? 0)),
      usedTokens: 0,
      allowedModels: normalizeAllowedModels(input.allowedModels ?? []),
      apiKeys: [],
      enabled: input.enabled ?? true,
      role: input.role === "admin" ? "admin" : "user",
      createdAt: Date.now(),
    }
    state.users.push(user)
    return user
  })
}

export function verifyUserPassword(user: User, plaintext: string): boolean {
  if (!user.passwordHash || !plaintext) return false
  return verifySecret(plaintext, user.passwordHash)
}

export async function setUserPassword(
  id: string,
  newPassword: string,
  opts: { mustChangePassword?: boolean } = {},
): Promise<boolean> {
  return mutateUsers(() => {
    const user = findUserById(id)
    if (!user) return false
    user.passwordHash = hashSecret(newPassword)
    if (opts.mustChangePassword !== undefined) {
      user.mustChangePassword = opts.mustChangePassword
    } else {
      user.mustChangePassword = false
    }
    user.updatedAt = Date.now()
    return true
  })
}

export function recordUserLogin(id: string): void {
  const user = findUserById(id)
  if (!user) return
  user.lastLoginAt = Date.now()
  userTokensDirty = true
}

function findApiKeyMatchByRawKey(rawKey: string): VerifiedApiKeyMatch | null {
  const fp = fingerprintKey(rawKey)
  for (const user of state.users) {
    for (const apiKey of effectiveUserApiKeys(user)) {
      if (apiKey.keyFingerprint && apiKey.keyFingerprint !== fp) continue
      if (!verifySecret(rawKey, apiKey.hashedKey)) continue
      return { user, apiKey }
    }
  }
  return null
}

/**
 * Find a user+key match by raw key without enforcing expiry.
 * Used by requireApiKey to distinguish expired keys from invalid-key sprays.
 */
export function findApiKeyMatchByFingerprint(
  rawKey: string,
): VerifiedApiKeyMatch | undefined {
  const fp = fingerprintKey(rawKey)
  for (const user of state.users) {
    for (const apiKey of effectiveUserApiKeys(user)) {
      if (apiKey.keyFingerprint && apiKey.keyFingerprint === fp) {
        return { user, apiKey }
      }
    }
  }
  for (const user of state.users) {
    for (const apiKey of effectiveUserApiKeys(user)) {
      if (!apiKey.keyFingerprint && verifySecret(rawKey, apiKey.hashedKey)) {
        return { user, apiKey }
      }
    }
  }
  return undefined
}

export function findUserByKeyFingerprint(rawKey: string): User | undefined {
  return findApiKeyMatchByFingerprint(rawKey)?.user
}

export function verifyApiKeyWithMeta(
  rawKey: string,
): VerifiedApiKeyMatch | null {
  const now = Date.now()
  const fp = fingerprintKey(rawKey)
  const cached = verifyCache.get(fp)
  if (cached) {
    if (cached.expires <= now) {
      verifyCache.delete(fp)
    } else {
      const user = state.users.find((u) => u.id === cached.userId)
      const apiKey =
        user ?
          effectiveUserApiKeys(user).find((k) => k.id === cached.apiKeyId)
        : undefined
      if (
        user
        && apiKey
        && !isUserExpired(user, now)
        && !isApiKeyExpired(apiKey, now)
        && (!apiKey.keyFingerprint || apiKey.keyFingerprint === fp)
      ) {
        return { user, apiKey }
      }
      verifyCache.delete(fp)
    }
  }

  if (verifyCache.size > 5000) {
    for (const [key, entry] of verifyCache) {
      if (entry.expires <= now) verifyCache.delete(key)
    }
  }

  const matched = findApiKeyMatchByRawKey(rawKey)
  if (!matched) return null
  if (
    isUserExpired(matched.user, now)
    || isApiKeyExpired(matched.apiKey, now)
  ) {
    return null
  }
  verifyCache.set(fp, {
    userId: matched.user.id,
    apiKeyId: matched.apiKey.id,
    expires: now + VERIFY_CACHE_TTL_MS,
  })
  return matched
}

export function verifyApiKey(rawKey: string): User | null {
  return verifyApiKeyWithMeta(rawKey)?.user ?? null
}

export function apiKeyHasAdminScope(user: User, apiKey: UserApiKey): boolean {
  if (!user.enabled || user.role !== "admin" || !apiKey.enabled) return false
  return Boolean(apiKey.scopes?.includes("admin"))
}

export async function updateUser(
  id: string,
  patch: Partial<
    Pick<
      User,
      | "username"
      | "quotaLimit"
      | "enabled"
      | "role"
      | "allowedModels"
      | "expiresAt"
      | "mustChangePassword"
    >
  >,
): Promise<User | null> {
  return mutateUsers(() => {
    const user = state.users.find((u) => u.id === id)
    if (!user) return null
    if (patch.expiresAt !== undefined && !isValidExpiry(patch.expiresAt)) {
      return null
    }
    Object.assign(user, {
      ...patch,
      allowedModels:
        patch.allowedModels === undefined ?
          user.allowedModels
        : normalizeAllowedModels(patch.allowedModels),
      updatedAt: Date.now(),
    })
    dropVerifyCacheForUser(id)
    return user
  })
}

export async function deleteUser(id: string): Promise<boolean> {
  return mutateUsers(() => {
    const idx = state.users.findIndex((u) => u.id === id)
    if (idx === -1) return false
    state.users.splice(idx, 1)
    dropVerifyCacheForUser(id)
    return true
  })
}

export async function resetApiKey(id: string): Promise<string | null> {
  return mutateUsers(() => {
    const user = state.users.find((u) => u.id === id)
    if (!user) return null
    const rawKey = `sk-${randomBytes(32).toString("hex")}`
    const hashed = hashSecret(rawKey)
    const fp = fingerprintKey(rawKey)
    user.hashedApiKey = hashed
    user.keyFingerprint = fp
    user.apiKeys ??= []
    if (user.apiKeys.length > 0) {
      const primary = user.apiKeys[0]
      primary.hashedKey = hashed
      primary.keyFingerprint = fp
      primary.keyPrefix = makeKeyPrefix(rawKey)
    } else {
      user.apiKeys.push(
        buildApiKeyRecord({
          userId: user.id,
          name: "default",
          rawKey,
          quotaLimit: user.quotaLimit,
          allowedModels: user.allowedModels,
          expiresAt: user.expiresAt,
          scopes:
            user.role === "admin" ? ["inference", "admin"] : ["inference"],
        }),
      )
    }
    dropVerifyCacheForUser(id)
    return rawKey
  })
}

// ── Per-user multi-API-key management ────────────────────────────────

export function listUserApiKeys(userId: string): Array<UserApiKey> {
  const user = findUserById(userId)
  if (!user) return []
  return effectiveUserApiKeys(user)
}

export function getUserApiKey(
  userId: string,
  keyId: string,
): UserApiKey | undefined {
  return listUserApiKeys(userId).find((k) => k.id === keyId)
}

export function toPublicApiKey(key: UserApiKey): PublicUserApiKey {
  const { hashedKey: _hashed, keyFingerprint: _fp, ...rest } = key
  return rest
}

export async function createUserApiKey(
  userId: string,
  input: {
    name: string
    allowedModels?: Array<string>
    quotaLimit?: number
    expiresAt?: number
    scopes?: Array<ApiKeyScope>
  },
): Promise<{ apiKey: UserApiKey; rawKey: string } | null> {
  return mutateUsers(() => {
    const user = findUserById(userId)
    if (!user) return null
    if (input.expiresAt !== undefined && !isValidExpiry(input.expiresAt)) {
      return null
    }
    const rawKey = `sk-${randomBytes(32).toString("hex")}`
    // User-minted keys always default to inference-only scope.
    const record = buildApiKeyRecord({
      userId,
      name: input.name,
      rawKey,
      quotaLimit: input.quotaLimit,
      allowedModels: input.allowedModels,
      expiresAt: input.expiresAt,
      scopes: input.scopes ?? ["inference"],
    })
    user.apiKeys = [...effectiveUserApiKeys(user), record]
    user.updatedAt = Date.now()
    dropVerifyCacheForUser(userId)
    return { apiKey: record, rawKey }
  })
}

export async function updateUserApiKey(
  userId: string,
  keyId: string,
  patch: {
    name?: string
    enabled?: boolean
    allowedModels?: Array<string>
    quotaLimit?: number
    expiresAt?: number | null
  },
): Promise<UserApiKey | null> {
  return mutateUsers(() => {
    const user = findUserById(userId)
    if (!user) return null
    user.apiKeys = effectiveUserApiKeys(user)
    const key = user.apiKeys.find((k) => k.id === keyId)
    if (!key) return null

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim()
      if (trimmed) key.name = trimmed
    }
    if (patch.enabled !== undefined) key.enabled = patch.enabled
    if (patch.allowedModels !== undefined) {
      key.allowedModels = normalizeAllowedModels(patch.allowedModels)
    }
    if (patch.quotaLimit !== undefined) {
      key.quotaLimit = Math.max(0, Math.floor(patch.quotaLimit))
    }
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt !== null && !isValidExpiry(patch.expiresAt)) {
        return null
      }
      key.expiresAt = patch.expiresAt ?? undefined
    }

    user.updatedAt = Date.now()
    dropVerifyCacheForUser(userId)
    return key
  })
}

export async function deleteUserApiKey(
  userId: string,
  keyId: string,
): Promise<boolean> {
  return mutateUsers(() => {
    const user = findUserById(userId)
    if (!user) return false
    user.apiKeys = effectiveUserApiKeys(user)
    const idx = user.apiKeys.findIndex((k) => k.id === keyId)
    if (idx === -1) return false
    const [removed] = user.apiKeys.splice(idx, 1)
    if (removed && user.hashedApiKey === removed.hashedKey) {
      const nextPrimary = user.apiKeys[0]
      user.hashedApiKey = nextPrimary?.hashedKey ?? ""
      user.keyFingerprint = nextPrimary?.keyFingerprint
    }
    user.updatedAt = Date.now()
    dropVerifyCacheForUser(userId)
    return true
  })
}

export async function rotateUserApiKey(
  userId: string,
  keyId: string,
): Promise<{ apiKey: UserApiKey; rawKey: string } | null> {
  return mutateUsers(() => {
    const user = findUserById(userId)
    if (!user) return null
    user.apiKeys = effectiveUserApiKeys(user)
    const key = user.apiKeys.find((k) => k.id === keyId)
    if (!key) return null
    const previousHash = key.hashedKey
    const rawKey = `sk-${randomBytes(32).toString("hex")}`
    key.hashedKey = hashSecret(rawKey)
    key.keyFingerprint = fingerprintKey(rawKey)
    key.keyPrefix = makeKeyPrefix(rawKey)
    if (user.hashedApiKey === previousHash) {
      user.hashedApiKey = key.hashedKey
      user.keyFingerprint = key.keyFingerprint
    }
    user.updatedAt = Date.now()
    dropVerifyCacheForUser(userId)
    return { apiKey: key, rawKey }
  })
}

export async function resetUserApiKeyTokens(
  userId: string,
  keyId: string,
): Promise<boolean> {
  return mutateUsers(() => {
    const user = findUserById(userId)
    if (!user) return false
    user.apiKeys = effectiveUserApiKeys(user)
    const key = user.apiKeys.find((k) => k.id === keyId)
    if (!key) return false
    key.usedTokens = 0
    user.updatedAt = Date.now()
    return true
  })
}

export function toPublicUser(user: User): PublicUser {
  const {
    hashedApiKey: _hashed,
    keyFingerprint: _fp,
    passwordHash,
    apiKeys: _apiKeys,
    ...rest
  } = user
  return {
    ...rest,
    hasPassword: Boolean(passwordHash),
    apiKeyCount: effectiveUserApiKeys(user).length,
  }
}

/**
 * Increment usedTokens on both the owning user and the specific API key
 * (memory only; flushed coalesced on a 5s interval).
 */
export async function incrementApiKeyTokens(
  userId: string,
  apiKeyId: string | undefined,
  tokens: number,
): Promise<boolean> {
  const user = state.users.find((u) => u.id === userId)
  if (!user) return false
  const now = Date.now()
  user.usedTokens += tokens
  user.lastUsedAt = now
  if (apiKeyId && Array.isArray(user.apiKeys)) {
    const key = user.apiKeys.find((k) => k.id === apiKeyId)
    if (key) {
      key.usedTokens += tokens
      key.lastUsedAt = now
    }
  }
  userTokensDirty = true
  return true
}

export async function incrementUserTokens(
  userId: string,
  tokens: number,
): Promise<boolean> {
  return incrementApiKeyTokens(userId, undefined, tokens)
}

export async function resetUserTokens(id: string): Promise<boolean> {
  return mutateUsers(() => {
    const user = state.users.find((u) => u.id === id)
    if (!user) return false
    user.usedTokens = 0
    if (Array.isArray(user.apiKeys)) {
      for (const key of user.apiKeys) {
        key.usedTokens = 0
      }
    }
    return true
  })
}

/**
 * Strip a recognized routing prefix (providerId/connectionId) keeping the
 * bare model id. `parseModelRef` only strips prefixes it identifies; a model
 * name that itself contains `/` (e.g. `z-ai/glm-5.1`) is kept intact.
 */
function bareModelId(model: string): string {
  return parseModelRef(model).modelId
}

export function isModelInAllowlist(
  allowedModels: Array<string> | undefined,
  model: string,
): boolean {
  const list = allowedModels ?? []
  if (list.length === 0) return true
  const bare = bareModelId(model)
  return list.some((allowed) => bareModelId(allowed) === bare)
}

export function isUserAllowedModel(user: User, model: string): boolean {
  return isModelInAllowlist(user.allowedModels, model)
}

export function isApiKeyAllowedModel(
  user: User,
  apiKey: UserApiKey | undefined,
  model: string,
): boolean {
  if (!isModelInAllowlist(user.allowedModels, model)) return false
  if (apiKey && !isModelInAllowlist(apiKey.allowedModels, model)) return false
  return true
}

type PersistedUser = Partial<User> & Pick<User, "id" | "username">

function normalizeApiKey(
  raw: Partial<UserApiKey> & Pick<UserApiKey, "hashedKey">,
  userId: string,
): UserApiKey {
  return {
    id: raw.id || randomUUID(),
    userId: raw.userId || userId,
    name: raw.name?.trim() || "default",
    keyPrefix: raw.keyPrefix || "sk-...",
    hashedKey: raw.hashedKey,
    keyFingerprint: raw.keyFingerprint ?? "",
    enabled: raw.enabled ?? true,
    allowedModels: normalizeAllowedModels(raw.allowedModels ?? []),
    quotaLimit: raw.quotaLimit ?? 0,
    usedTokens: raw.usedTokens ?? 0,
    expiresAt: raw.expiresAt,
    scopes:
      Array.isArray(raw.scopes) && raw.scopes.length > 0 ?
        raw.scopes
      : ["inference"],
    createdAt: raw.createdAt ?? Date.now(),
    lastUsedAt: raw.lastUsedAt,
  }
}

function normalizeUser(user: PersistedUser): User {
  const role: "admin" | "user" = user.role === "admin" ? "admin" : "user"
  const allowedModels = normalizeAllowedModels(user.allowedModels ?? [])
  const createdAt = user.createdAt ?? Date.now()
  const hashedApiKey = user.hashedApiKey ?? ""

  let apiKeys: Array<UserApiKey>
  if (Array.isArray(user.apiKeys)) {
    apiKeys = user.apiKeys
      .filter((k): k is UserApiKey =>
        Boolean(k && typeof k.hashedKey === "string" && k.hashedKey),
      )
      .map((k) => normalizeApiKey(k, user.id))
  } else if (hashedApiKey) {
    // V1 → V2 automatic migration: promote legacy single key into apiKeys[0].
    apiKeys = [
      {
        id: `${LEGACY_KEY_ID_PREFIX}${user.id}`,
        userId: user.id,
        name: "default",
        keyPrefix: "sk-...",
        hashedKey: hashedApiKey,
        keyFingerprint: user.keyFingerprint ?? "",
        enabled: true,
        allowedModels,
        quotaLimit: user.quotaLimit ?? 0,
        usedTokens: user.usedTokens ?? 0,
        expiresAt: user.expiresAt,
        scopes: role === "admin" ? ["inference", "admin"] : ["inference"],
        createdAt,
        lastUsedAt: user.lastUsedAt,
      },
    ]
  } else {
    apiKeys = []
  }

  return {
    ...user,
    hashedApiKey,
    quotaLimit: user.quotaLimit ?? 0,
    usedTokens: user.usedTokens ?? 0,
    allowedModels,
    apiKeys,
    enabled: user.enabled ?? true,
    role,
    createdAt,
  }
}

function normalizeAllowedModels(models: Array<string>): Array<string> {
  return Array.from(
    new Set(
      models.map((model) => model.trim()).filter((model) => model.length > 0),
    ),
  )
}
