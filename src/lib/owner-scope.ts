import { state } from "~/lib/state"

/**
 * Resolve the default admin user's id without importing `~/lib/users`
 * (avoids circular imports between provider-connections and route-target).
 */
export function resolveDefaultOwnerUserId(): string | undefined {
  const exactEnabled = state.users.find(
    (u) =>
      u.role === "admin" && u.enabled && u.username.toLowerCase() === "admin",
  )
  if (exactEnabled) return exactEnabled.id
  const anyEnabled = state.users.find((u) => u.role === "admin" && u.enabled)
  if (anyEnabled) return anyEnabled.id
  const exactAny = state.users.find(
    (u) => u.role === "admin" && u.username.toLowerCase() === "admin",
  )
  return exactAny?.id ?? state.users.find((u) => u.role === "admin")?.id
}

/**
 * Check whether the owning user of a resource is currently enabled.
 * Resources with no owner (legacy/single-user tests) default to enabled.
 */
export function isOwnerUserEnabled(ownerUserId: string | undefined): boolean {
  if (!ownerUserId) return true
  const user = state.users.find((u) => u.id === ownerUserId)
  return user ? user.enabled : true
}

/**
 * Enforce strict per-user resource ownership isolation.
 *
 * - When `requestedOwnerUserId` is undefined (unauthenticated single-user / test mode):
 *   all resources are visible.
 * - When `resourceOwnerUserId` is set: exact match required.
 * - When `resourceOwnerUserId` is absent (pre-migration legacy resource): only
 *   the default admin owns it — regular users can never access unowned resources.
 */
export function matchesOwnerScope(
  resourceOwnerUserId: string | undefined,
  requestedOwnerUserId: string | undefined,
): boolean {
  if (!requestedOwnerUserId) return true
  if (resourceOwnerUserId) return resourceOwnerUserId === requestedOwnerUserId
  // When no users are registered at all (unauthenticated single-user / unit
  // test mocks injecting a synthetic `c.set("user", ...)`), unowned fixtures
  // remain visible. Once any user exists, unowned legacy resources belong
  // strictly to the default admin and are never visible to regular users.
  if (state.users.length === 0) return true
  const defaultAdminId = resolveDefaultOwnerUserId()
  return Boolean(defaultAdminId && requestedOwnerUserId === defaultAdminId)
}
