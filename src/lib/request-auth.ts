import type { Context, Next } from "hono"

import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

import {
  checkLoginAllowed,
  recordLoginFailure,
  recordLoginSuccess,
} from "./login-protection"
import { hashSecret, secretEquals, verifySecret } from "./secret-hash"
import { state } from "./state"
import { statsStore } from "./stats-store"
import { generateTotpSecret, totpSetupUri, verifyTotpCode } from "./totp"
import {
  apiKeyHasAdminScope,
  ensureDefaultAdminUser,
  findApiKeyMatchByFingerprint,
  findUserById,
  findUserByUsername,
  getDefaultAdminUser,
  isApiKeyExpired,
  isUserExpired,
  recordUserLogin,
  type User,
  verifyApiKeyWithMeta,
  verifyUserPassword,
} from "./users"
import { getClientIp } from "./utils"

const ADMIN_SESSION_MAX_AGE_SECONDS = 60 * 60 * 12
const REMEMBER_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30
export const ADMIN_SESSION_COOKIE = "copilot_api_admin"
const ADMIN_PASSWORD_CONFIG_KEY = "admin_password_hash"
const ADMIN_TOTP_SECRET_CONFIG_KEY = "admin_totp_secret"
/** 旧版单管理员会话落盘键（仅在尚无多用户记录的兼容/测试路径使用）。 */
const ADMIN_SESSION_CONFIG_KEY = "admin_session"
const TOTP_SETUP_TTL_MS = 10 * 60 * 1000
const TOTP_LOGIN_TTL_MS = 5 * 60 * 1000

const SYNTHETIC_ADMIN_ID = "__synthetic_admin__"

export interface AuthenticatedActor {
  user: User
  userId: string
  username: string
  role: "admin" | "user"
  sessionTokenHash?: string
  isSyntheticAdmin?: boolean
}

// Paths that are explicitly public and require no API key.
// /admin route handler performs its own auth checks internally.
const PUBLIC_PATHS = new Set([
  "/",
  "/admin/login",
  "/admin/setup",
  "/health",
  "/ws/mimo",
  "/favicon.ico",
])
const PUBLIC_PREFIXES = ["/admin"]

function hashSessionToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex")
}

function makeSyntheticAdmin(): User {
  return {
    id: SYNTHETIC_ADMIN_ID,
    username: "admin",
    hashedApiKey: "",
    quotaLimit: 0,
    usedTokens: 0,
    allowedModels: [],
    apiKeys: [],
    enabled: true,
    role: "admin",
    createdAt: 0,
  }
}

function hasAnyConfiguredApiKey(): boolean {
  return state.users.some(
    (user) => (user.apiKeys?.length ?? 0) > 0 || Boolean(user.hashedApiKey),
  )
}

export async function requireApiKey(c: Context, next: Next) {
  if (
    PUBLIC_PATHS.has(c.req.path)
    || PUBLIC_PREFIXES.some((prefix) => c.req.path.startsWith(prefix))
  ) {
    await next()
    return
  }

  // Multi-user / API-key mode activates as soon as more than one user exists
  // or any user has an API key configured. A single default admin created
  // solely by `/admin/setup` (with no API keys and no `--api-key`) preserves
  // open local `/v1/*` behavior until an API key or second user is added.
  const multiUserKeyAuthActive =
    state.users.length > 1 || hasAnyConfiguredApiKey()

  if (multiUserKeyAuthActive) {
    const rawKey = extractApiKey(c)
    if (!rawKey) {
      return c.json(
        {
          error: {
            message:
              "Unauthorized. Provide Authorization: Bearer <API_KEY> or X-Api-Key: <API_KEY>.",
            type: "authentication_error",
          },
        },
        401,
      )
    }
    const clientIp = getClientIp(c)
    const gate = checkLoginAllowed(clientIp)
    if (!gate.allowed) {
      if (gate.retryAfterSeconds) {
        c.header("Retry-After", String(gate.retryAfterSeconds))
      }
      return c.json(
        {
          error: {
            message: gate.reason ?? "Too many authentication attempts.",
            type: "authentication_error",
          },
        },
        429,
      )
    }

    const match = verifyApiKeyWithMeta(rawKey)
    if (!match) {
      // Preserve `--api-key` / `API_KEY` compatibility for the default admin's
      // own pool even after users are provisioned.
      if (hasValidLegacyApiKey(c)) {
        const defaultAdmin = getDefaultAdminUser()
        if (defaultAdmin && !defaultAdmin.enabled) {
          return c.json(
            {
              error: {
                message: "Forbidden. This API key has been disabled.",
                type: "authentication_error",
              },
            },
            403,
          )
        }
        recordLoginSuccess(clientIp)
        if (defaultAdmin) {
          c.set("userId", defaultAdmin.id)
          c.set("username", defaultAdmin.username)
          c.set("user", defaultAdmin)
        }
        await next()
        return
      }
      // Expired keys are deterministic account state (stale cron job, not an
      // attack): report 401 without feeding the brute-force counter.
      const known = findApiKeyMatchByFingerprint(rawKey)
      if (
        known
        && (isUserExpired(known.user) || isApiKeyExpired(known.apiKey))
      ) {
        return c.json(
          {
            error: {
              message: "Unauthorized. This API key has expired.",
              type: "authentication_error",
            },
          },
          401,
        )
      }
      const failResult = await recordLoginFailure(clientIp)
      if (!failResult.allowed && failResult.retryAfterSeconds) {
        c.header("Retry-After", String(failResult.retryAfterSeconds))
      }
      const status = failResult.allowed ? 401 : 429
      return c.json(
        {
          error: {
            message:
              status === 429 ?
                (failResult.reason ?? "Too many authentication attempts.")
              : "Unauthorized. Invalid API key.",
            type: "authentication_error",
          },
        },
        status,
      )
    }

    const { user, apiKey } = match
    if (!user.enabled || !apiKey.enabled) {
      return c.json(
        {
          error: {
            message: "Forbidden. This API key has been disabled.",
            type: "authentication_error",
          },
        },
        403,
      )
    }
    if (
      (apiKey.quotaLimit > 0 && apiKey.usedTokens >= apiKey.quotaLimit)
      || (user.quotaLimit > 0 && user.usedTokens >= user.quotaLimit)
    ) {
      return c.json(
        {
          error: {
            message:
              "Quota exceeded. This API key has used all allowed tokens.",
            type: "rate_limit_error",
          },
        },
        429,
      )
    }

    recordLoginSuccess(clientIp)
    c.set("userId", user.id)
    c.set("username", user.username)
    c.set("user", user)
    c.set("apiKeyId", apiKey.id)
    c.set("apiKeyName", apiKey.name)
    c.set("apiKey", apiKey)
    await next()
    return
  }

  // Legacy single-key mode
  if (hasValidLegacyApiKey(c)) {
    const defaultAdmin = getDefaultAdminUser()
    if (defaultAdmin && !defaultAdmin.enabled) {
      return c.json(
        {
          error: {
            message: "Forbidden. This API key has been disabled.",
            type: "authentication_error",
          },
        },
        403,
      )
    }
    recordLoginSuccess(getClientIp(c))
    if (defaultAdmin) {
      c.set("userId", defaultAdmin.id)
      c.set("username", defaultAdmin.username)
      c.set("user", defaultAdmin)
    }
    await next()
    return
  }

  // No auth configured — allow all
  if (!state.legacyApiKey) {
    await next()
    return
  }

  const legacyIp = getClientIp(c)
  const legacyGate = checkLoginAllowed(legacyIp)
  if (!legacyGate.allowed) {
    if (legacyGate.retryAfterSeconds) {
      c.header("Retry-After", String(legacyGate.retryAfterSeconds))
    }
    return c.json(
      {
        error: {
          message: legacyGate.reason ?? "Too many authentication attempts.",
          type: "authentication_error",
        },
      },
      429,
    )
  }
  const failResult = await recordLoginFailure(legacyIp)
  if (!failResult.allowed && failResult.retryAfterSeconds) {
    c.header("Retry-After", String(failResult.retryAfterSeconds))
  }
  const status = failResult.allowed ? 401 : 429

  return c.json(
    {
      error: {
        message:
          status === 429 ?
            (failResult.reason ?? "Too many authentication attempts.")
          : "Unauthorized. Provide Authorization: Bearer <API_KEY> or X-Api-Key: <API_KEY>.",
        type: "authentication_error",
      },
    },
    status,
  )
}

function resolveSessionActor(c: Context): AuthenticatedActor | null {
  const cookieValue = getCookie(c, ADMIN_SESSION_COOKIE)
  if (!cookieValue) return null

  // 1) Multi-user SQLite session table (primary path)
  const tokenHash = hashSessionToken(cookieValue)
  try {
    const dbSession = statsStore.getSession(tokenHash)
    if (dbSession) {
      const user = findUserById(dbSession.userId)
      if (user?.enabled) {
        return {
          user,
          userId: user.id,
          username: user.username,
          role: user.role,
          sessionTokenHash: tokenHash,
        }
      }
      // User was deleted or disabled — revoke stale session.
      statsStore.deleteSession(tokenHash)
      return null
    }
  } catch {
    // Fall through to legacy/in-memory check if DB is unavailable.
  }

  // 2) In-memory single-admin test fast path (supports existing `setupAdminAuth()` tests)
  if (
    state.adminSessionToken
    && state.adminSessionExpiresAt
    && Date.now() <= state.adminSessionExpiresAt
    && secretEquals(cookieValue, state.adminSessionToken)
  ) {
    const admin = getDefaultAdminUser()
    if (admin) {
      if (!admin.enabled) return null
      return {
        user: admin,
        userId: admin.id,
        username: admin.username,
        role: admin.role,
      }
    }
    const synthetic = makeSyntheticAdmin()
    return {
      user: synthetic,
      userId: synthetic.id,
      username: synthetic.username,
      role: "admin",
      isSyntheticAdmin: true,
    }
  }

  // 3) Legacy persisted single-admin session fallback (regression compat)
  const persisted = loadPersistedAdminSession()
  if (persisted && secretEquals(cookieValue, persisted.token)) {
    state.adminSessionToken = persisted.token
    state.adminSessionExpiresAt = persisted.expiresAt
    const admin = getDefaultAdminUser()
    if (admin) {
      if (!admin.enabled) return null
      return {
        user: admin,
        userId: admin.id,
        username: admin.username,
        role: admin.role,
      }
    }
    const synthetic = makeSyntheticAdmin()
    return {
      user: synthetic,
      userId: synthetic.id,
      username: synthetic.username,
      role: "admin",
      isSyntheticAdmin: true,
    }
  }

  return null
}

/**
 * Resolve the authenticated web/management actor for `/admin` & `/admin/api/*`.
 *
 * - Prefers valid web session cookie (any enabled user, admin or regular user).
 * - Falls back to API key ONLY when the key explicitly carries `"admin"` scope
 *   (or legacy single-key mode). Regular distributed inference API keys are
 *   strictly denied from management endpoints.
 */
export function getAuthenticatedActor(c: Context): AuthenticatedActor | null {
  const fromContext =
    typeof c.get === "function" ?
      (c.get("authActor") as AuthenticatedActor | undefined)
    : undefined
  if (fromContext) return fromContext

  const sessionActor = resolveSessionActor(c)
  if (sessionActor) return sessionActor

  if (state.users.length > 0) {
    const rawKey = extractApiKey(c)
    if (rawKey) {
      const match = verifyApiKeyWithMeta(rawKey)
      if (match && apiKeyHasAdminScope(match.user, match.apiKey)) {
        return {
          user: match.user,
          userId: match.user.id,
          username: match.user.username,
          role: match.user.role,
        }
      }
    }
  }
  if (hasValidLegacyApiKey(c)) {
    const defaultAdmin = getDefaultAdminUser()
    if (defaultAdmin) {
      if (!defaultAdmin.enabled) return null
      return {
        user: defaultAdmin,
        userId: defaultAdmin.id,
        username: defaultAdmin.username,
        role: defaultAdmin.role,
      }
    }
    const synthetic = makeSyntheticAdmin()
    return {
      user: synthetic,
      userId: synthetic.id,
      username: synthetic.username,
      role: "admin",
      isSyntheticAdmin: true,
    }
  }

  return null
}

export function isAuthorizedRequest(c: Context): boolean {
  if (getAuthenticatedActor(c)) return true
  if (state.users.length > 0) {
    const rawKey = extractApiKey(c)
    if (rawKey) {
      const match = verifyApiKeyWithMeta(rawKey)
      if (match && match.user.enabled && match.apiKey.enabled) return true
    }
  }
  return hasValidLegacyApiKey(c)
}

export function hasAuthenticatedUser(c: Context): boolean {
  return Boolean(getAuthenticatedActor(c))
}

/**
 * Check if the request has admin role.
 * - Valid session belonging to a role="admin" user (or synthetic admin in tests)
 * - API key explicitly holding "admin" scope for an enabled admin user
 * - Legacy single-key mode
 */
export function hasAdminRole(c: Context): boolean {
  const actor = getAuthenticatedActor(c)
  return actor?.role === "admin"
}

/**
 * Check whether the authenticated actor is explicitly a non-admin user.
 *
 * Inside sub-routers mounted behind `/admin/api/*` (which guarantees an
 * authenticated `authActor` is set on every real request), this returns `true`
 * for regular users and `false` for admins — while also allowing standalone
 * sub-router unit tests that bypass parent auth middleware to run without a
 * synthetic session.
 */
export function isRestrictedNonAdmin(c: Context): boolean {
  const actor = getAuthenticatedActor(c)
  return Boolean(actor && actor.role !== "admin")
}

/**
 * Return the ownerUserId scoping the current management request.
 * Returns undefined only for synthetic zero-user test sessions where
 * connections do not have user ownership assigned.
 */
export function actorOwnerUserId(c: Context): string | undefined {
  const actor = getAuthenticatedActor(c)
  if (!actor || actor.isSyntheticAdmin) return undefined
  return actor.userId
}

function hasValidLegacyApiKey(c: Context): boolean {
  const configuredApiKey = state.legacyApiKey
  if (!configuredApiKey) return false

  const token = extractApiKey(c)
  if (!token) return false

  try {
    const tokenBuf = Buffer.from(token)
    const keyBuf = Buffer.from(configuredApiKey)
    return (
      tokenBuf.length === keyBuf.length && timingSafeEqual(tokenBuf, keyBuf)
    )
  } catch {
    return false
  }
}

function resolveCookieSecureFlag(c: Context): boolean {
  const isHttps =
    c.req.url.startsWith("https://")
    || c.req.header("x-forwarded-proto") === "https"
  const cookieSecureEnv = process.env.COOKIE_SECURE
  if (cookieSecureEnv === "true" || cookieSecureEnv === "1") return true
  if (cookieSecureEnv === "false" || cookieSecureEnv === "0") return false
  return isHttps
}

/**
 * Issue a multi-user web session persisted in SQLite `user_sessions`.
 * Does not invalidate other users' sessions or other devices of the same user.
 */
export function setUserSession(
  c: Context,
  userId: string,
  remember = false,
): string {
  const maxAgeSeconds =
    remember ? REMEMBER_SESSION_MAX_AGE_SECONDS : ADMIN_SESSION_MAX_AGE_SECONDS
  const sessionToken = createSessionToken()
  const expiresAt = Date.now() + maxAgeSeconds * 1000
  const tokenHash = hashSessionToken(sessionToken)

  statsStore.createSession({
    tokenHash,
    userId,
    expiresAt,
    clientIp: getClientIp(c),
    userAgent: c.req.header("user-agent"),
  })

  setCookie(c, ADMIN_SESSION_COOKIE, sessionToken, {
    httpOnly: true,
    sameSite: "Lax",
    secure: resolveCookieSecureFlag(c),
    path: "/",
    maxAge: maxAgeSeconds,
  })
  return sessionToken
}

/**
 * Legacy single-admin session setter (retained for tests and single-admin
 * setup fallback when no user record exists yet).
 */
export function setAdminSession(c: Context, remember = false) {
  const configuredAdminPassword = getAdminPassword()
  if (!configuredAdminPassword) return

  const admin = getDefaultAdminUser()
  if (admin) {
    setUserSession(c, admin.id, remember)
    return
  }

  const maxAgeSeconds =
    remember ? REMEMBER_SESSION_MAX_AGE_SECONDS : ADMIN_SESSION_MAX_AGE_SECONDS

  const sessionToken = createSessionToken()
  state.adminSessionToken = sessionToken
  state.adminSessionExpiresAt = Date.now() + maxAgeSeconds * 1000
  persistAdminSession(sessionToken, state.adminSessionExpiresAt)

  setCookie(c, ADMIN_SESSION_COOKIE, sessionToken, {
    httpOnly: true,
    sameSite: "Lax",
    secure: resolveCookieSecureFlag(c),
    path: "/",
    maxAge: maxAgeSeconds,
  })
}

export function clearUserSession(c: Context) {
  const cookieValue = getCookie(c, ADMIN_SESSION_COOKIE)
  if (cookieValue) {
    try {
      statsStore.deleteSession(hashSessionToken(cookieValue))
    } catch {
      // Best-effort DB cleanup on logout.
    }
    if (
      state.adminSessionToken
      && secretEquals(cookieValue, state.adminSessionToken)
    ) {
      state.adminSessionToken = undefined
      state.adminSessionExpiresAt = undefined
    }
  }
  deleteCookie(c, ADMIN_SESSION_COOKIE, { path: "/" })
}

export function clearAdminSession(c: Context) {
  clearUserSession(c)
  state.adminSessionToken = undefined
  state.adminSessionExpiresAt = undefined
  try {
    statsStore.deleteConfig(ADMIN_SESSION_CONFIG_KEY)
  } catch {
    // 配置库不可用时也不影响登出（内存状态已清）。
  }
}

export function revokeAllSessionsForUser(
  userId: string,
  exceptTokenHash?: string,
): void {
  try {
    statsStore.deleteSessionsForUser(userId, exceptTokenHash)
  } catch {
    // Ignore DB errors when tearing down sessions.
  }
  const defaultAdmin = getDefaultAdminUser()
  if (!exceptTokenHash && defaultAdmin?.id === userId) {
    state.adminSessionToken = undefined
    state.adminSessionExpiresAt = undefined
  }
}

function persistAdminSession(token: string, expiresAt: number): void {
  try {
    statsStore.setConfig(
      ADMIN_SESSION_CONFIG_KEY,
      JSON.stringify({ token, expiresAt }),
    )
  } catch {
    // 配置库不可用时退化为旧的纯内存行为。
  }
}

function loadPersistedAdminSession():
  | {
      token: string
      expiresAt: number
    }
  | undefined {
  try {
    const raw = statsStore.getConfig(ADMIN_SESSION_CONFIG_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown }
    if (typeof parsed.token !== "string" || !parsed.token) return undefined
    if (typeof parsed.expiresAt !== "number") return undefined
    if (parsed.expiresAt <= Date.now()) {
      statsStore.deleteConfig(ADMIN_SESSION_CONFIG_KEY)
      return undefined
    }
    return { token: parsed.token, expiresAt: parsed.expiresAt }
  } catch {
    return undefined
  }
}

function getAdminPassword(): string | undefined {
  return (
    state.adminPassword ?? state.legacyApiKey ?? loadAdminPasswordHashFromDb()
  )
}

function loadAdminPasswordHashFromDb(): string | undefined {
  try {
    return statsStore.getConfig(ADMIN_PASSWORD_CONFIG_KEY)
  } catch {
    return undefined
  }
}

function hashAdminPassword(input: string): string {
  return hashSecret(input)
}

/**
 * Persist a hashed admin password to stats.db. Used by the initial setup flow.
 * Env/CLI provided passwords still take precedence at runtime.
 */
export function saveAdminPasswordToDb(password: string): void {
  const normalized =
    password.startsWith("scrypt$") || password.startsWith("sha256:") ?
      password
    : hashAdminPassword(password)
  statsStore.setConfig(ADMIN_PASSWORD_CONFIG_KEY, normalized)
}

/**
 * Check whether an admin password or any password-bearing admin user exists.
 */
export function isAdminPasswordConfigured(): boolean {
  if (
    state.adminPassword
    || state.legacyApiKey
    || loadAdminPasswordHashFromDb()
  ) {
    return true
  }
  return state.users.some((u) => u.role === "admin" && Boolean(u.passwordHash))
}

export function loadAdminPasswordFromDb(): void {
  const hash = loadAdminPasswordHashFromDb()
  if (hash) {
    state.adminPassword = hash
  }
}

export function verifyAdminPassword(input: string): boolean {
  const configured = getAdminPassword()
  if (configured && verifySecret(input, configured)) return true
  const defaultAdmin = getDefaultAdminUser()
  if (defaultAdmin?.passwordHash) {
    return verifyUserPassword(defaultAdmin, input)
  }
  return false
}

/**
 * Authenticate a web login attempt with optional username + password.
 *
 * - When `username` is provided: looks up the matching user and verifies their
 *   password hash (with fallback to configured admin password for the default
 *   admin if not yet synced).
 * - When `username` is omitted: backward-compatible admin password login.
 */
export async function authenticateWebLogin(
  username: string | undefined,
  password: string,
): Promise<
  { ok: true; user: User } | { ok: false; reason: "invalid" | "disabled" }
> {
  const trimmedUsername = username?.trim()
  if (trimmedUsername) {
    const user = findUserByUsername(trimmedUsername)
    if (!user) {
      // Allow logging in as "admin" right after env/db admin password setup
      // even if users.json has not been created yet.
      if (
        trimmedUsername.toLowerCase() === "admin"
        && verifyAdminPassword(password)
      ) {
        const admin = await ensureDefaultAdminUser({ password })
        recordUserLogin(admin.id)
        return { ok: true, user: admin }
      }
      return { ok: false, reason: "invalid" }
    }
    if (!user.enabled) {
      return { ok: false, reason: "disabled" }
    }
    if (user.passwordHash && verifyUserPassword(user, password)) {
      recordUserLogin(user.id)
      return { ok: true, user }
    }
    // Fallback for default admin whose password came from env/CLI override.
    if (
      user.role === "admin"
      && getDefaultAdminUser()?.id === user.id
      && verifyAdminPassword(password)
    ) {
      recordUserLogin(user.id)
      return { ok: true, user }
    }
    return { ok: false, reason: "invalid" }
  }

  // Backward-compatible password-only admin login (no username supplied).
  if (!verifyAdminPassword(password)) {
    return { ok: false, reason: "invalid" }
  }
  const existingAdmin = getDefaultAdminUser()
  if (existingAdmin && !existingAdmin.enabled) {
    return { ok: false, reason: "disabled" }
  }
  const admin = existingAdmin ?? (await ensureDefaultAdminUser({ password }))
  recordUserLogin(admin.id)
  return { ok: true, user: admin }
}

function createSessionToken(): string {
  return randomBytes(32).toString("hex")
}

// ── TOTP second factor (optional, applies to admin accounts) ─────────

export function isTotpEnabled(): boolean {
  try {
    return Boolean(statsStore.getConfig(ADMIN_TOTP_SECRET_CONFIG_KEY))
  } catch {
    return false
  }
}

function getTotpSecret(): string | undefined {
  try {
    return statsStore.getConfig(ADMIN_TOTP_SECRET_CONFIG_KEY)
  } catch {
    return undefined
  }
}

export function beginTotpSetup(): { secret: string; uri: string } {
  const secret = generateTotpSecret()
  state.adminTotpSetup = { secret, expiresAt: Date.now() + TOTP_SETUP_TTL_MS }
  return { secret, uri: totpSetupUri(secret) }
}

export function confirmTotpSetup(code: string): boolean {
  const pending = state.adminTotpSetup
  if (!pending || pending.expiresAt <= Date.now()) {
    state.adminTotpSetup = undefined
    return false
  }
  if (!verifyTotpCode(pending.secret, code)) return false
  try {
    statsStore.setConfig(ADMIN_TOTP_SECRET_CONFIG_KEY, pending.secret)
  } catch {
    return false
  }
  state.adminTotpSetup = undefined
  return true
}

export function disableTotp(password: string): boolean {
  if (!verifyAdminPassword(password)) return false
  try {
    statsStore.deleteConfig(ADMIN_TOTP_SECRET_CONFIG_KEY)
  } catch {
    return false
  }
  return true
}

export function createTotpLoginToken(userId?: string): string {
  const token = randomBytes(32).toString("hex")
  state.adminTotpLogin = {
    token,
    userId,
    expiresAt: Date.now() + TOTP_LOGIN_TTL_MS,
  }
  return token
}

export function verifyTotpLoginWithUser(
  token: string,
  code: string,
): { ok: true; userId?: string } | { ok: false } {
  const pending = state.adminTotpLogin
  if (!pending || pending.expiresAt <= Date.now()) {
    state.adminTotpLogin = undefined
    return { ok: false }
  }
  if (!secretEquals(token, pending.token)) return { ok: false }
  const secret = getTotpSecret()
  if (!secret || !verifyTotpCode(secret, code)) return { ok: false }
  const userId = pending.userId
  state.adminTotpLogin = undefined
  return { ok: true, userId }
}

export function verifyTotpLogin(token: string, code: string): boolean {
  return verifyTotpLoginWithUser(token, code).ok
}

export function resetTotpForTest(): void {
  state.adminTotpLogin = undefined
  state.adminTotpSetup = undefined
}

/**
 * Extract API key from either OpenAI-style Bearer token or Anthropic-style x-api-key header.
 */
function extractApiKey(c: Context): string | null {
  const authHeader = c.req.header("authorization")
  const bearer = extractBearerToken(authHeader)
  if (bearer) return bearer

  const xApiKey = c.req.header("x-api-key")
  if (xApiKey?.trim()) return xApiKey.trim()

  return null
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null

  const trimmed = authHeader.trim()
  const match = trimmed.match(/^Bearer\s+(\S+)$/i)
  if (!match) return null

  return match[1]
}
