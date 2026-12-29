import { Hono } from "hono"

import { actorOwnerUserId, getAuthenticatedActor } from "~/lib/request-auth"
import { readJsonBody } from "~/lib/request-body"
import { publicRoutingGroupModels } from "~/lib/routing-groups/catalog"
import { state } from "~/lib/state"
import {
  createUserApiKey,
  deleteUserApiKey,
  isValidExpiry,
  listUserApiKeys,
  resetUserApiKeyTokens,
  rotateUserApiKey,
  toPublicApiKey,
  updateUserApiKey,
} from "~/lib/users"
import {
  getModelsCatalogForOwner,
  refreshModelsForAllAccounts,
} from "~/lib/utils"

export const apiKeysApiRoutes = new Hono()

apiKeysApiRoutes.get("/", (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)
  const keys = listUserApiKeys(actor.userId).map((k) => toPublicApiKey(k))
  return c.json({ apiKeys: keys })
})

apiKeysApiRoutes.get("/models", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)

  if (!state.models) {
    await refreshModelsForAllAccounts()
  }

  const ownerId = actorOwnerUserId(c)
  const ownerCatalog = getModelsCatalogForOwner(ownerId)
  const models = [
    ...(ownerCatalog?.data ?? []),
    ...(await publicRoutingGroupModels(ownerId)),
  ]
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

apiKeysApiRoutes.post("/", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor || actor.isSyntheticAdmin) {
    return c.json({ error: "Unauthorized." }, 401)
  }

  let body: {
    name?: string
    allowedModels?: Array<string>
    quotaLimit?: number
    expiresAt?: number
  }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  const name = body.name?.trim()
  if (!name) {
    return c.json({ error: "Key name is required." }, 400)
  }
  if (
    body.expiresAt !== undefined
    && (!isValidExpiry(body.expiresAt) || body.expiresAt <= Date.now())
  ) {
    return c.json({ error: "expiresAt must be a future timestamp." }, 400)
  }

  const created = await createUserApiKey(actor.userId, {
    name,
    allowedModels: body.allowedModels ?? [],
    quotaLimit: body.quotaLimit ?? 0,
    expiresAt: body.expiresAt,
    scopes: ["inference"],
  })
  if (!created) {
    return c.json({ error: "User not found." }, 404)
  }

  return c.json({
    apiKeyItem: toPublicApiKey(created.apiKey),
    apiKey: created.rawKey,
  })
})

apiKeysApiRoutes.put("/:id", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)
  const keyId = c.req.param("id")

  let body: {
    name?: string
    enabled?: boolean
    allowedModels?: Array<string>
    quotaLimit?: number
    expiresAt?: number | null
  }
  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  if (
    body.expiresAt !== undefined
    && body.expiresAt !== null
    && (!isValidExpiry(body.expiresAt) || body.expiresAt <= Date.now())
  ) {
    return c.json({ error: "expiresAt must be a future timestamp." }, 400)
  }

  const updated = await updateUserApiKey(actor.userId, keyId, {
    name: body.name,
    enabled: body.enabled,
    allowedModels: body.allowedModels,
    quotaLimit: body.quotaLimit,
    expiresAt: body.expiresAt,
  })
  if (!updated) {
    return c.json({ error: "API key not found." }, 404)
  }

  return c.json({ apiKeyItem: toPublicApiKey(updated) })
})

apiKeysApiRoutes.delete("/:id", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)
  const ok = await deleteUserApiKey(actor.userId, c.req.param("id"))
  if (!ok) return c.json({ error: "API key not found." }, 404)
  return c.json({ ok: true })
})

apiKeysApiRoutes.post("/:id/reset-key", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)
  const rotated = await rotateUserApiKey(actor.userId, c.req.param("id"))
  if (!rotated) return c.json({ error: "API key not found." }, 404)
  return c.json({
    apiKeyItem: toPublicApiKey(rotated.apiKey),
    apiKey: rotated.rawKey,
  })
})

apiKeysApiRoutes.post("/:id/reset-tokens", async (c) => {
  const actor = getAuthenticatedActor(c)
  if (!actor) return c.json({ error: "Unauthorized." }, 401)
  const ok = await resetUserApiKeyTokens(actor.userId, c.req.param("id"))
  if (!ok) return c.json({ error: "API key not found." }, 404)
  return c.json({ ok: true })
})
