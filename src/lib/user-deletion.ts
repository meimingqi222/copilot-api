import { withConfigurationTransaction } from "~/lib/configuration-transaction"
import {
  listModelAliases,
  removeModelAliasesForOwner,
  replaceModelAliases,
} from "~/lib/model-aliases"
import {
  deleteProviderConnectionsForOwner,
  listProviderConnections,
  restoreProviderConnectionsSnapshot,
} from "~/lib/provider-connections"
import { clearAccountRateLimitState } from "~/lib/rate-limit"
import { revokeAllSessionsForUser } from "~/lib/request-auth"
import {
  listRoutingGroups,
  removeRoutingGroupsForOwner,
  replaceRoutingGroups,
} from "~/lib/routing-groups/store"
import { countEnabledAdmins, deleteUser, findUserById } from "~/lib/users"
import { cancelConnectionTokenRefresh } from "~/services/copilot/token-refresh"
import { cancelOAuthRefreshTimer } from "~/services/oauth/refresh-scheduler"

type DeleteUserCascadeResult =
  | { ok: true; removedConnections: number }
  | { ok: false; reason: "not_found" | "last_enabled_admin" }

/** Delete one user and its local resources, compensating every completed write. */
export async function deleteUserCascade(
  userId: string,
): Promise<DeleteUserCascadeResult> {
  return withConfigurationTransaction(async () => {
    const existing = findUserById(userId)
    if (!existing) return { ok: false, reason: "not_found" }
    if (
      existing.role === "admin"
      && existing.enabled
      && countEnabledAdmins() <= 1
    ) {
      return { ok: false, reason: "last_enabled_admin" }
    }

    const connections = structuredClone(listProviderConnections())
    let removedIds: Array<string> = []
    const aliases = listModelAliases()
    const groups = await listRoutingGroups()
    const rollback: Array<() => void | Promise<unknown>> = []

    try {
      if (connections.some((connection) => connection.ownerUserId === userId)) {
        // Commit the connection removal atomically before registering any
        // cross-file compensation or removing another resource.
        removedIds = await deleteProviderConnectionsForOwner(userId)
        rollback.push(() => restoreProviderConnectionsSnapshot(connections))
      }
      rollback.push(() => replaceModelAliases(aliases))
      await removeModelAliasesForOwner(userId)
      rollback.push(() => replaceRoutingGroups(groups))
      await removeRoutingGroupsForOwner(userId)
      if (!(await deleteUser(userId))) {
        throw new Error("User disappeared during its configuration transaction")
      }
    } catch (error) {
      const failures: Array<unknown> = [error]
      for (const undo of rollback.reverse()) {
        try {
          await undo()
        } catch (rollbackError) {
          failures.push(rollbackError)
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          "User deletion failed and its rollback could not complete",
          { cause: error },
        )
      }
      throw error
    }

    // Runtime revocation is post-commit: a failed local save cannot log out a
    // user or strand their upstream refresh/cooldown state.
    revokeAllSessionsForUser(userId)
    for (const connectionId of removedIds) {
      cancelConnectionTokenRefresh(connectionId)
      cancelOAuthRefreshTimer(connectionId)
      clearAccountRateLimitState(connectionId)
    }
    return { ok: true, removedConnections: removedIds.length }
  })
}
