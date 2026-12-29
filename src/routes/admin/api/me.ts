import { Hono } from "hono"

import {
  getAuthenticatedActor,
  revokeAllSessionsForUser,
  saveAdminPasswordToDb,
  verifyAdminPassword,
} from "~/lib/request-auth"
import { readJsonBody } from "~/lib/request-body"
import { getSystemSettings } from "~/lib/system-config"
import {
  getDefaultAdminUser,
  setUserPassword,
  toPublicUser,
  verifyUserPassword,
} from "~/lib/users"

export const meApiRoutes = new Hono()

meApiRoutes.get("/", (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) {
    return c.json({ error: "Unauthorized." }, 401)
  }
  const isAdmin = actor.role === "admin"
  return c.json({
    user: toPublicUser(actor.user),
    preferences: {
      quotaDisplayMode: getSystemSettings().quotaDisplayMode || "remaining",
    },
    capabilities: {
      isAdmin,
      manageUsers: isAdmin,
      systemConfig: isAdmin,
      guard: isAdmin,
      redaction: isAdmin,
      systemLogs: isAdmin,
      webLogin: isAdmin,
      claudeCli: isAdmin,
      localOAuthCallback: isAdmin,
      localCliImport: isAdmin,
    },
  })
})

meApiRoutes.post("/password", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor || actor.isSyntheticAdmin) {
    return c.json({ error: "Unauthorized." }, 401)
  }

  let body: { currentPassword?: string; newPassword?: string }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  const currentPassword = body.currentPassword ?? ""
  const newPassword = body.newPassword ?? ""

  if (!currentPassword) {
    return c.json({ error: "Current password is required." }, 400)
  }
  if (newPassword.length < 6) {
    return c.json(
      { error: "New password must be at least 6 characters long." },
      400,
    )
  }

  const isDefaultAdmin =
    actor.role === "admin" && getDefaultAdminUser()?.id === actor.userId
  const currentValid =
    verifyUserPassword(actor.user, currentPassword)
    || (isDefaultAdmin && verifyAdminPassword(currentPassword))
  if (!currentValid) {
    return c.json({ error: "Current password is incorrect." }, 401)
  }

  const ok = await setUserPassword(actor.userId, newPassword, {
    mustChangePassword: false,
  })
  if (!ok) {
    return c.json({ error: "User not found." }, 404)
  }

  // Keep stats.db admin_password_hash synced if the default admin changed password.
  if (isDefaultAdmin) {
    saveAdminPasswordToDb(newPassword)
  }

  // Revoke all other sessions of this user while keeping the current session alive.
  revokeAllSessionsForUser(actor.userId, actor.sessionTokenHash)

  return c.json({ ok: true })
})
