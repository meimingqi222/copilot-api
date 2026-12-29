/**
 * Admin API: the rest registry.
 *
 * Scoped per logged-in user: each user only views and lifts rests for
 * credentials belonging to their own connections.
 */

import { Hono } from "hono"

import { listProviderConnectionsForOwner } from "~/lib/provider-connections"
import { actorOwnerUserId } from "~/lib/request-auth"
import { listRests, unrest } from "~/lib/route-target"

export const restsApiRoutes = new Hono()

function ownedCredentialIds(ownerUserId?: string): Set<string> | undefined {
  if (!ownerUserId) return undefined
  const ids = new Set<string>()
  for (const conn of listProviderConnectionsForOwner(ownerUserId)) {
    ids.add(conn.id)
    for (const cred of conn.credentials) {
      ids.add(cred.id)
    }
  }
  return ids
}

function restKeyCredentialId(key: string): string {
  const sep = key.indexOf("::")
  return sep > 0 ? key.slice(0, sep) : key
}

/** Every live rest belonging to the caller's connections. */
restsApiRoutes.get("/", (c) => {
  const allowedCreds = ownedCredentialIds(actorOwnerUserId(c))
  const rests =
    allowedCreds ?
      listRests().filter(
        (entry) =>
          typeof entry.key === "string"
          && allowedCreds.has(restKeyCredentialId(entry.key)),
      )
    : listRests()
  return c.json({ rests })
})

/** Lift one rest by its registry key (must belong to the caller). */
restsApiRoutes.delete("/:key", (c) => {
  const key = decodeURIComponent(c.req.param("key"))
  const allowedCreds = ownedCredentialIds(actorOwnerUserId(c))
  if (allowedCreds && !allowedCreds.has(restKeyCredentialId(key))) {
    return c.json({ error: "Rest not found" }, 404)
  }
  return c.json({ ok: unrest(key) })
})
