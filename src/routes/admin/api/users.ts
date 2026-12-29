import { Hono } from "hono"

import { removeModelAliasesForOwner } from "~/lib/model-aliases"
import {
  listProviderConnectionsForOwner,
  persistProviderConnections,
  removeProviderConnectionsForOwner,
} from "~/lib/provider-connections"
import { clearAccountRateLimitState } from "~/lib/rate-limit"
import { revokeAllSessionsForUser } from "~/lib/request-auth"
import { readJsonBody } from "~/lib/request-body"
import { removeRoutingGroupsForOwner } from "~/lib/routing-groups/store"
import { state } from "~/lib/state"
import { cancelConnectionTokenRefresh } from "~/services/copilot/token-refresh"
import { cancelOAuthRefreshTimer } from "~/services/oauth/refresh-scheduler"
import {
  countEnabledAdmins,
  createLoginUser,
  createUser,
  deleteUser,
  findUserById,
  isValidExpiry,
  resetApiKey,
  resetUserTokens,
  setUserPassword,
  toPublicUser,
  updateUser,
} from "~/lib/users"
import { refreshModelsForAllAccounts } from "~/lib/utils"

export const userApiRoutes = new Hono()

userApiRoutes.get("/", (c) => {
  return c.json({
    users: state.users.map((u) => ({
      ...toPublicUser(u),
      connectionCount: listProviderConnectionsForOwner(u.id).length,
    })),
  })
})

userApiRoutes.get("/models", async (c) => {
  if (!state.models) {
    await refreshModelsForAllAccounts()
  }

  const models = state.models?.data ?? []
  return c.json({
    models: models.map((model) => {
      const id = model.id
      const slashIdx = id.indexOf("/")
      return {
        id,
        name: model.name,
        vendor: model.vendor,
        displayId: slashIdx > 0 ? id.slice(slashIdx + 1) : id,
        provider: slashIdx > 0 ? id.slice(0, slashIdx) : "",
      }
    }),
  })
})

userApiRoutes.post("/", async (c) => {
  let body: {
    username?: string
    password?: string
    mustChangePassword?: boolean
    quotaLimit?: number
    role?: "admin" | "user"
    allowedModels?: Array<string>
    expiresAt?: number
  }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  const username = body.username?.trim()
  if (!username) {
    return c.json({ error: "Username is required." }, 400)
  }

  const existing = state.users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  )
  if (existing) {
    return c.json({ error: "Username already exists." }, 409)
  }

  if (
    body.expiresAt !== undefined
    && (!isValidExpiry(body.expiresAt) || body.expiresAt <= Date.now())
  ) {
    return c.json({ error: "expiresAt must be a future timestamp." }, 400)
  }

  const role = body.role === "admin" ? "admin" : "user"

  if (typeof body.password === "string") {
    if (body.password.length < 6) {
      return c.json(
        { error: "Password must be at least 6 characters long." },
        400,
      )
    }
    const user = await createLoginUser({
      username,
      password: body.password,
      role,
      mustChangePassword: body.mustChangePassword ?? false,
      quotaLimit: body.quotaLimit ?? 0,
      allowedModels: body.allowedModels ?? [],
      expiresAt: body.expiresAt,
    })
    return c.json({
      user: toPublicUser(user),
    })
  }

  // Backward-compatible legacy API-key-only creation
  const userWithKey = await createUser(
    username,
    body.quotaLimit ?? 0,
    role,
    body.allowedModels ?? [],
    body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt },
  )

  return c.json({
    user: toPublicUser(userWithKey),
    apiKey: userWithKey.apiKey,
  })
})

userApiRoutes.put("/:id", async (c) => {
  const id = c.req.param("id")
  const existing = findUserById(id)
  if (!existing) return c.json({ error: "User not found." }, 404)

  let body: {
    username?: string
    quotaLimit?: number
    enabled?: boolean
    role?: "admin" | "user"
    allowedModels?: Array<string>
    expiresAt?: number | null
    mustChangePassword?: boolean
  }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  const disablingLastAdmin =
    existing.role === "admin"
    && existing.enabled
    && (body.enabled === false || body.role === "user")
    && countEnabledAdmins() <= 1
  if (disablingLastAdmin) {
    return c.json(
      { error: "Cannot disable or demote the last enabled admin." },
      400,
    )
  }

  const patch: Parameters<typeof updateUser>[1] = {}
  if (body.username !== undefined) {
    const trimmed = body.username.trim()
    if (!trimmed) {
      return c.json({ error: "Username cannot be empty." }, 400)
    }
    const duplicate = state.users.find(
      (u) => u.id !== id && u.username.toLowerCase() === trimmed.toLowerCase(),
    )
    if (duplicate) {
      return c.json({ error: "Username already exists." }, 409)
    }
    patch.username = trimmed
  }
  if (body.quotaLimit !== undefined) patch.quotaLimit = body.quotaLimit
  if (body.enabled !== undefined) patch.enabled = body.enabled
  if (body.role !== undefined) patch.role = body.role
  if (body.allowedModels !== undefined) patch.allowedModels = body.allowedModels
  if (body.mustChangePassword !== undefined) {
    patch.mustChangePassword = body.mustChangePassword
  }
  if (body.expiresAt !== undefined) {
    if (
      body.expiresAt !== null
      && (!isValidExpiry(body.expiresAt) || body.expiresAt <= Date.now())
    ) {
      return c.json({ error: "expiresAt must be a future timestamp." }, 400)
    }
    patch.expiresAt = body.expiresAt ?? undefined
  }

  const user = await updateUser(id, patch)
  if (!user) return c.json({ error: "User not found." }, 404)

  if (body.enabled === false) {
    revokeAllSessionsForUser(id)
  }

  return c.json({ user: toPublicUser(user) })
})

userApiRoutes.post("/:id/reset-password", async (c) => {
  const id = c.req.param("id")
  let body: { password?: string; mustChangePassword?: boolean }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }
  const password = body.password ?? ""
  if (password.length < 6) {
    return c.json(
      { error: "Password must be at least 6 characters long." },
      400,
    )
  }
  const ok = await setUserPassword(id, password, {
    mustChangePassword: body.mustChangePassword ?? true,
  })
  if (!ok) return c.json({ error: "User not found." }, 404)
  revokeAllSessionsForUser(id)
  return c.json({ ok: true })
})

userApiRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id")
  const existing = findUserById(id)
  if (!existing) return c.json({ error: "User not found." }, 404)

  if (
    existing.role === "admin"
    && existing.enabled
    && countEnabledAdmins() <= 1
  ) {
    return c.json({ error: "Cannot delete the last enabled admin." }, 400)
  }

  revokeAllSessionsForUser(id)
  const removedConnIds = removeProviderConnectionsForOwner(id)
  for (const connId of removedConnIds) {
    cancelConnectionTokenRefresh(connId)
    cancelOAuthRefreshTimer(connId)
    clearAccountRateLimitState(connId)
  }
  if (removedConnIds.length > 0) {
    await persistProviderConnections()
  }
  removeModelAliasesForOwner(id)
  await removeRoutingGroupsForOwner(id)
  const ok = await deleteUser(id)
  if (!ok) return c.json({ error: "User not found." }, 404)
  return c.json({ ok: true, removedConnections: removedConnIds.length })
})

userApiRoutes.post("/:id/reset-key", async (c) => {
  const id = c.req.param("id")
  const newKey = await resetApiKey(id)
  if (!newKey) return c.json({ error: "User not found." }, 404)
  return c.json({ apiKey: newKey })
})

userApiRoutes.post("/:id/reset-tokens", async (c) => {
  const id = c.req.param("id")
  const ok = await resetUserTokens(id)
  if (!ok) return c.json({ error: "User not found." }, 404)
  return c.json({ ok: true })
})
