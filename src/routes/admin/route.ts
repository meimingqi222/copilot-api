import { Hono } from "hono"
import type { Context } from "hono"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"

import {
  checkLoginAllowed,
  recordLoginFailure,
  recordLoginSuccess,
} from "~/lib/login-protection"
import {
  authenticateWebLogin,
  clearAdminSession,
  clearUserSession,
  createTotpLoginToken,
  getAuthenticatedActor,
  hasAdminRole,
  hasAuthenticatedUser,
  isAdminPasswordConfigured,
  isTotpEnabled,
  saveAdminPasswordToDb,
  setAdminSession,
  setUserSession,
  verifyTotpLoginWithUser,
} from "~/lib/request-auth"
import { ensureDefaultAdminUser, toPublicUser } from "~/lib/users"
import { readJsonBody, readTextBody } from "~/lib/request-body"
import { getClientIp } from "~/lib/utils"
import { systemConfigApiRoutes } from "~/routes/admin/api/system-config"

import { accountApiRoutes, accountFlowApiRoutes } from "./api/accounts"
import { balanceApiRoutes } from "./api/balance"
import { dashboardApiRoutes } from "./api/dashboard"
import { guardApiRoutes } from "./api/guard"
import { diagnosticsApiRoutes } from "./api/diagnostics"
import { logApiRoutes } from "./api/logs"
import { systemLogApiRoutes } from "./api/system-logs"
import { modelAliasApiRoutes } from "./api/model-aliases"
import { oauthApiRoutes } from "./api/oauth"
import { planQuotaApiRoutes } from "./api/plan-quota"
import { providerConnectionApiRoutes } from "./api/provider-connections"
import { providerApiRoutes } from "./api/providers"
import { quotaApiRoutes } from "./api/quota"
import { zcodeApiRoutes } from "./api/zcode"
import { stepfunApiRoutes } from "./api/stepfun"
import { restsApiRoutes } from "./api/rests"
import { routingGroupsApiRoutes } from "./api/routing-groups"
import { totpApiRoutes } from "./api/totp"
import { traceApiRoutes } from "./api/trace"
import { usageApiRoutes } from "./api/usage"
import { apiKeysApiRoutes } from "./api/api-keys"
import { meApiRoutes } from "./api/me"
import { userApiRoutes } from "./api/users"
import { webLoginApiRoutes } from "./api/web-login"

export const adminRoutes = new Hono()

interface StaticAsset {
  content: Buffer
  etag: string
  mtimeMs: number
  size: number
}

/**
 * Served assets are cached in memory keyed by path and validated by
 * mtime+size, so a dev edit is picked up without a restart while production
 * requests skip the disk read. The ETag makes `?v=` busting optional: an
 * unversioned URL still revalidates to a 304, a versioned one can be
 * immutable.
 */
const MAX_STATIC_ASSET_CACHE = 128
const staticAssetCache = new Map<string, StaticAsset>()

async function readStaticAsset(
  fullPath: string,
): Promise<StaticAsset | undefined> {
  try {
    const fileStat = await stat(fullPath)
    if (!fileStat.isFile()) return undefined
    const cached = staticAssetCache.get(fullPath)
    if (
      cached
      && cached.mtimeMs === fileStat.mtimeMs
      && cached.size === fileStat.size
    ) {
      return cached
    }
    const content = await readFile(fullPath)
    const asset: StaticAsset = {
      content,
      etag: `"${createHash("sha1").update(content).digest("base64url")}"`,
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
    }
    if (
      !staticAssetCache.has(fullPath)
      && staticAssetCache.size >= MAX_STATIC_ASSET_CACHE
    ) {
      const oldestKey = staticAssetCache.keys().next().value
      if (oldestKey !== undefined) staticAssetCache.delete(oldestKey)
    }
    staticAssetCache.set(fullPath, asset)
    return asset
  } catch {
    return undefined
  }
}

// Serve static files (CSS/JS)
adminRoutes.get("/static/*", async (c) => {
  const filePath = c.req.path.replace("/admin/static/", "")

  // Prevent path traversal - reject paths with .. or null bytes
  if (filePath.includes("..") || filePath.includes("\0")) {
    return c.notFound()
  }

  const allowedDirs = [
    resolve(process.cwd(), "pages"),
    resolve(process.cwd(), "..", "pages"),
    resolve(process.cwd(), "..", "..", "pages"),
  ]

  for (const baseDir of allowedDirs) {
    const fullPath = resolve(baseDir, filePath)

    // Ensure resolved path is within the allowed directory
    if (!fullPath.startsWith(baseDir)) {
      continue
    }

    const asset = await readStaticAsset(fullPath)
    if (!asset) continue

    let contentType = "application/octet-stream"
    if (filePath.endsWith(".css")) {
      contentType = "text/css; charset=utf-8"
    } else if (filePath.endsWith(".js")) {
      contentType = "application/javascript; charset=utf-8"
    } else if (filePath.endsWith(".svg")) {
      contentType = "image/svg+xml"
    } else if (filePath.endsWith(".png")) {
      contentType = "image/png"
    } else if (filePath.endsWith(".ico")) {
      contentType = "image/x-icon"
    } else if (filePath.endsWith(".html")) {
      contentType = "text/html; charset=utf-8"
    } else {
      contentType = "text/plain; charset=utf-8"
    }
    const isCodeFile =
      filePath.endsWith(".js")
      || filePath.endsWith(".css")
      || filePath.endsWith(".html")
    const headers = {
      "Content-Type": contentType,
      ETag: asset.etag,
      // ETag does the caching work: an unchanged file costs a 304, not a
      // re-download. Code stays revalidating (never immutable) so a forgotten
      // `?v=` bump can't pin a stale UI for a year.
      "Cache-Control":
        isCodeFile ? "no-cache, must-revalidate" : "public, max-age=86400",
    }
    if (c.req.header("if-none-match") === asset.etag) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(asset.content, { status: 200, headers })
  }
  return c.notFound()
})

// Protect all /api/* routes: require an authenticated web session (or explicit
// admin-scoped API key). Admin-only routes additionally enforce `requireAdmin`.
adminRoutes.use("/api/*", async (c, next) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) {
    return c.json(
      { error: "Forbidden. Authentication required to access this resource." },
      403,
    )
  }
  c.set("authActor", actor)
  await next()
})

const requireAdminMiddleware = async (
  c: Context,
  next: () => Promise<void>,
) => {
  if (!hasAdminRole(c)) {
    return c.json(
      { error: "Forbidden. Admin role required to access this resource." },
      403,
    )
  }
  await next()
}

for (const adminOnlyPath of [
  "/api/users",
  "/api/users/*",
  "/api/guard",
  "/api/guard/*",
  "/api/system-config",
  "/api/system-config/*",
  "/api/system-logs",
  "/api/system-logs/*",
  "/api/diagnostics",
  "/api/diagnostics/*",
  "/api/totp",
  "/api/totp/*",
  "/api/web-login",
  "/api/web-login/*",
  "/api/plan-quota/reset",
  "/api/zcode/captcha",
  "/api/zcode/captcha/*",
  "/api/logs/stream-incidents",
  "/api/logs/:requestId/stream-incident",
]) {
  adminRoutes.use(adminOnlyPath, requireAdminMiddleware)
}

adminRoutes.use("/api/usage/pricing/*", async (c, next) => {
  if (c.req.method === "PUT" || c.req.method === "DELETE") {
    return requireAdminMiddleware(c, next)
  }
  await next()
})

adminRoutes.route("/api/me", meApiRoutes)
adminRoutes.route("/api/api-keys", apiKeysApiRoutes)
adminRoutes.route("/api/oauth", oauthApiRoutes)
adminRoutes.route("/api/accounts", accountApiRoutes)
adminRoutes.route("/api/account-flows", accountFlowApiRoutes)
adminRoutes.route("/api/providers", providerApiRoutes)
adminRoutes.route("/api/provider-connections", providerConnectionApiRoutes)
adminRoutes.route("/api/logs", logApiRoutes)
adminRoutes.route("/api/system-logs", systemLogApiRoutes)
adminRoutes.route("/api/diagnostics", diagnosticsApiRoutes)
adminRoutes.route("/api/model-aliases", modelAliasApiRoutes)
adminRoutes.route("/api/quota", quotaApiRoutes)
adminRoutes.route("/api/zcode", zcodeApiRoutes)
adminRoutes.route("/api/stepfun", stepfunApiRoutes)
adminRoutes.route("/api/rests", restsApiRoutes)
adminRoutes.route("/api/balance", balanceApiRoutes)
adminRoutes.route("/api/plan-quota", planQuotaApiRoutes)
adminRoutes.route("/api/routing-groups", routingGroupsApiRoutes)
adminRoutes.route("/api/usage", usageApiRoutes)
adminRoutes.route("/api/trace", traceApiRoutes)
adminRoutes.route("/api/dashboard", dashboardApiRoutes)
adminRoutes.route("/api/users", userApiRoutes)
adminRoutes.route("/api/guard", guardApiRoutes)
adminRoutes.route("/api/system-config", systemConfigApiRoutes)
adminRoutes.route("/api/totp", totpApiRoutes)
adminRoutes.route("/api/web-login", webLoginApiRoutes)

// Serve a file from pages directory
function serveFile(filePath: string): string {
  // Prevent path traversal
  if (filePath.includes("..") || filePath.includes("\0")) {
    return `<h1>Invalid file path</h1>`
  }

  const allowedDirs = [
    resolve(process.cwd(), "pages"),
    resolve(process.cwd(), "..", "pages"),
    resolve(process.cwd(), "..", "..", "pages"),
  ]

  for (const baseDir of allowedDirs) {
    const fullPath = resolve(baseDir, filePath)

    // Ensure resolved path is within the allowed directory
    if (!fullPath.startsWith(baseDir)) {
      continue
    }

    try {
      return readFileSync(fullPath, "utf8")
    } catch {
      continue
    }
  }
  return `<h1>File not found: ${filePath}</h1>`
}

// Serve the SPA from pages/index.html
function serveSPA(): string {
  return serveFile("index.html")
}

// Serve the login page
function serveLoginPage(): string {
  return serveFile("login.html")
}

// Serve the initial setup page
function serveSetupPage(): string {
  return serveFile("setup.html")
}

// Route handlers
adminRoutes.get("/", (c) => {
  if (!hasAuthenticatedUser(c)) {
    return c.redirect(
      isAdminPasswordConfigured() ? "/admin/login" : "/admin/setup",
    )
  }
  return c.html(serveSPA())
})

adminRoutes.get("/login", (c) => {
  if (!isAdminPasswordConfigured()) {
    return c.redirect("/admin/setup")
  }

  if (hasAuthenticatedUser(c)) {
    return c.redirect("/admin")
  }

  return c.html(serveLoginPage())
})

/** Shared admin-login gate: password configured + per-IP brute-force guard. */
function guardAdminLogin(
  c: Context,
):
  | { blocked: false; clientIp: string }
  | { blocked: true; response: Response } {
  if (!isAdminPasswordConfigured()) {
    return {
      blocked: true,
      response: c.json(
        { error: "Admin password is not configured. Use /admin/setup first." },
        400,
      ),
    }
  }

  const clientIp = getClientIp(c)
  const protection = checkLoginAllowed(clientIp)
  if (!protection.allowed) {
    if (protection.retryAfterSeconds) {
      c.header("Retry-After", String(protection.retryAfterSeconds))
    }
    return {
      blocked: true,
      response: c.json(
        { error: protection.reason ?? "Too many login attempts." },
        429,
      ),
    }
  }

  return { blocked: false, clientIp }
}

adminRoutes.post("/login", async (c) => {
  const guard = guardAdminLogin(c)
  if (guard.blocked) return guard.response
  const clientIp = guard.clientIp

  let username: string | undefined
  let password: string | undefined
  let remember: boolean

  try {
    const contentType = c.req.header("content-type") ?? ""

    if (contentType.includes("application/x-www-form-urlencoded")) {
      // Handle form data from login.html
      const body = await readTextBody(c.req.raw)
      const params = new URLSearchParams(body)
      username = params.get("username")?.trim() || undefined
      password = params.get("password") || undefined
      remember =
        params.get("remember") === "on" || params.get("remember") === "true"
    } else {
      // Handle JSON from API
      const payload = await readJsonBody<{
        username?: string
        password?: string
        remember?: boolean
      }>(c.req.raw)
      username = payload.username?.trim() || undefined
      password = payload.password
      remember = Boolean(payload.remember)
    }
  } catch {
    return c.json({ error: "Invalid request payload." }, 400)
  }

  if (!password) {
    const failResult = await recordLoginFailure(clientIp)
    if (!failResult.allowed && failResult.retryAfterSeconds) {
      c.header("Retry-After", String(failResult.retryAfterSeconds))
    }
    const status = failResult.allowed ? 401 : 429
    return c.json(
      { error: failResult.reason ?? "Invalid credentials." },
      status,
    )
  }

  const authResult = await authenticateWebLogin(username, password)
  if (!authResult.ok) {
    if (authResult.reason === "disabled") {
      return c.json({ error: "This account has been disabled." }, 403)
    }
    const failResult = await recordLoginFailure(clientIp)
    if (!failResult.allowed && failResult.retryAfterSeconds) {
      c.header("Retry-After", String(failResult.retryAfterSeconds))
    }
    const errorMsg = failResult.reason ?? "Invalid username or password."
    const status = failResult.allowed ? 401 : 429
    return c.json({ error: errorMsg }, status)
  }

  // Optional second factor (currently admin-level TOTP)
  if (authResult.user.role === "admin" && isTotpEnabled()) {
    const totpToken = createTotpLoginToken(authResult.user.id)
    return c.json({ totpRequired: true, totpToken })
  }

  recordLoginSuccess(clientIp)
  setUserSession(c, authResult.user.id, remember)
  return c.json({ ok: true, user: toPublicUser(authResult.user) })
})

adminRoutes.post("/login/totp", async (c) => {
  const guard = guardAdminLogin(c)
  if (guard.blocked) return guard.response
  const clientIp = guard.clientIp

  let totpToken: string | undefined
  let code: string | undefined
  let remember: boolean

  try {
    const contentType = c.req.header("content-type") ?? ""
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const body = await readTextBody(c.req.raw)
      const params = new URLSearchParams(body)
      totpToken = params.get("totpToken") || undefined
      code = params.get("code") || undefined
      remember =
        params.get("remember") === "on" || params.get("remember") === "true"
    } else {
      const payload = await readJsonBody<{
        totpToken?: string
        code?: string
        remember?: boolean
      }>(c.req.raw)
      totpToken = payload.totpToken
      code = payload.code
      remember = Boolean(payload.remember)
    }
  } catch {
    return c.json({ error: "Invalid request payload." }, 400)
  }

  const verified =
    totpToken && code ?
      verifyTotpLoginWithUser(totpToken, code)
    : { ok: false as const }
  if (!verified.ok) {
    const failResult = await recordLoginFailure(clientIp)
    if (!failResult.allowed && failResult.retryAfterSeconds) {
      c.header("Retry-After", String(failResult.retryAfterSeconds))
    }
    const errorMsg = failResult.reason ?? "Invalid verification code."
    const status = failResult.allowed ? 401 : 429
    return c.json({ error: errorMsg }, status)
  }

  recordLoginSuccess(clientIp)
  if (verified.userId) {
    setUserSession(c, verified.userId, remember)
  } else {
    setAdminSession(c, remember)
  }
  return c.json({ ok: true })
})

adminRoutes.get("/setup", (c) => {
  if (isAdminPasswordConfigured()) {
    return c.redirect("/admin/login")
  }
  return c.html(serveSetupPage())
})

adminRoutes.post("/setup", async (c) => {
  if (isAdminPasswordConfigured()) {
    return c.json({ error: "Admin password is already configured." }, 400)
  }

  let username: string | undefined
  let password: string | undefined

  try {
    const contentType = c.req.header("content-type") ?? ""

    if (contentType.includes("application/x-www-form-urlencoded")) {
      const body = await readTextBody(c.req.raw)
      const params = new URLSearchParams(body)
      username = params.get("username")?.trim() || undefined
      password = params.get("password") || undefined
    } else {
      const payload = await readJsonBody<{
        username?: string
        password?: string
      }>(c.req.raw)
      username = payload.username?.trim() || undefined
      password = payload.password
    }
  } catch {
    return c.json({ error: "Invalid request payload." }, 400)
  }

  if (!password || password.length < 6) {
    return c.json(
      { error: "Password must be at least 6 characters long." },
      400,
    )
  }

  saveAdminPasswordToDb(password)
  const admin = await ensureDefaultAdminUser({
    username: username || "admin",
    password,
  })
  recordLoginSuccess(getClientIp(c))
  setUserSession(c, admin.id, true)
  return c.json({ ok: true, user: toPublicUser(admin) })
})

adminRoutes.post("/logout", (c) => {
  const actor = getAuthenticatedActor(c)
  if (actor?.isSyntheticAdmin) {
    clearAdminSession(c)
  } else {
    clearUserSession(c)
  }
  return c.json({ ok: true })
})
