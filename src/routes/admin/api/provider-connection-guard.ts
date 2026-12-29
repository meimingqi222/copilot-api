/**
 * Provider connection 路由守卫:拒绝通过端点连接 API 操作
 * account-managed connection(*-native protocol)。
 *
 * 拆分自 provider-connections.ts 以满足行数限制。
 */
import type { Context, Hono } from "hono"

import {
  connectionBelongsToOwner,
  getProviderConnection,
  isAccountManagedConnection,
} from "~/lib/provider-connections"
import { actorOwnerUserId } from "~/lib/request-auth"

const GUARD_ERROR = {
  error:
    "This connection is managed by the account system. Use the accounts API instead.",
} as const

async function guardConnectionById(
  c: Context,
  next: () => Promise<void>,
): Promise<Response | void> {
  const id = c.req.param("id")
  const conn = getProviderConnection(id)
  if (conn) {
    if (!connectionBelongsToOwner(conn, actorOwnerUserId(c))) {
      return c.json({ error: "Not found" }, 404)
    }
    if (isAccountManagedConnection(conn)) {
      return c.json(GUARD_ERROR, 403)
    }
  }
  await next()
}

/**
 * 在 /:id 和 /:id/* 路由上挂载守卫中间件。
 * 1) 强制归属校验：仅允许操作当前登录用户自己名下的连接（防 IDOR 越权）。
 * 2) account-managed connection 只能通过 /admin/api/accounts 路径管理。
 */
export function mountConnectionGuard(routes: Hono): void {
  routes.use("/:id/*", guardConnectionById)
  routes.use("/:id", guardConnectionById)
}
