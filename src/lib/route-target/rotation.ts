/**
 * Failover 时的候选轮转:在请求失败后切换到下一个 RouteTarget。
 *
 * 原位于 request-admission.ts。内聚上这三个函数只依赖
 * buildRouteTargets / selectRouteTarget / connection 查询,与准入
 * (鉴权/门禁/审批)无关;执行层(direct dispatch / WS handler)需要它们,
 * 因此下沉到 route-target,消除执行层对准入层的反向依赖。
 */

import type {
  ApiCredential,
  ModelEndpoint,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type { AffinityMode } from "~/lib/state"
import type { GroupRoutingMode } from "~/lib/routing-groups/types"

import { getProviderConnection } from "~/lib/provider-connections"
import { findEffectiveCredential } from "~/lib/provider-connections/anonymous-credential"

import { buildRouteTargetsForRouting } from "./build"
import { selectGroupRouteTarget } from "./group-select"
import { resolveModelRouting } from "./model-reference"
import { selectRouteTarget } from "./select"

/**
 * 在请求失败时尝试切换到下一个候选 RouteTarget。
 *
 * When session affinity is enabled, the rebinding options force a new pick
 * and update the session → credential map (CPA failover behavior).
 */
export function switchToNextRouteTarget(
  _current: RouteTarget,
  modelId: string,
  endpoint: ModelEndpoint,
  exclude: Set<string>,
  session?: {
    sessionId?: string
    fallbackSessionId?: string
    turnKey?: string
    /** The group's affinity override, when the request came through one. */
    affinityMode?: AffinityMode
    /** The group's members in order, so failover walks the whole group. */
    groupMembers?: Array<string>
    groupRouting?: GroupRoutingMode
    groupId?: string
    compact?: boolean
    /** false: serve this request elsewhere but keep the session's binding. */
    commitAffinity?: boolean
    /** Strict per-user pool isolation scope. */
    ownerUserId?: string
  },
): RouteTarget | null {
  const sessionOptions = {
    sessionId: session?.sessionId,
    fallbackSessionId: session?.fallbackSessionId,
    turnKey: session?.turnKey,
    rebindAffinity: true,
    commitAffinity: session?.commitAffinity,
    affinityMode: session?.affinityMode,
    ownerUserId: session?.ownerUserId,
  }
  if (session?.groupMembers && session.groupMembers.length > 0) {
    return selectGroupRouteTarget(session.groupMembers, {
      routing: session.groupRouting,
      groupId: session.groupId,
      endpoint,
      exclude,
      compact: session?.compact,
      ...sessionOptions,
    })
  }
  const routing = resolveModelRouting(modelId, undefined, session?.ownerUserId)
  const candidates = buildRouteTargetsForRouting(routing, {
    endpoint,
    compact: session?.compact,
    ownerUserId: session?.ownerUserId,
  })
  return selectRouteTarget(candidates, { exclude, ...sessionOptions })
}

/**
 * WS-only account rotation selector for in-round Responses
 * failover. Deliberately separate from `switchToNextRouteTarget` (which the
 * HTTP dispatch path and its cross-system failover test depend on), because
 * this selector forwards `routing.connectionId` so an explicit
 * `connectionId/model` pin is honored — it never switches to a different
 * connection (returns null once the pinned connection's account is exhausted).
 *
 * Any protocol may follow, as on the HTTP route: rotation only happens before
 * the client saw output, `createResponses({ connection, credential })`
 * dispatches through any adapter (natively or translated), and native and
 * translated turns share one continuation scope, so the next upstream still
 * resolves `previous_response_id`.
 *
 * Returns null when no other candidate remains
 * (excluding those already in `tried`).
 */
export function selectNextResponsesWsTarget(
  modelId: string,
  tried: Set<string>,
  session?: {
    sessionId?: string
    fallbackSessionId?: string
    turnKey?: string
    compact?: boolean
    groupMembers?: Array<string>
    groupRouting?: GroupRoutingMode
    groupId?: string
    affinityMode?: AffinityMode
    ownerUserId?: string
  },
): RouteTarget | null {
  if (session?.groupMembers?.length) {
    return selectGroupRouteTarget(session.groupMembers, {
      endpoint: "responses",
      compact: session.compact,
      routing: session.groupRouting,
      groupId: session.groupId,
      affinityMode: session.affinityMode,
      sessionId: session.sessionId,
      fallbackSessionId: session.fallbackSessionId,
      turnKey: session.turnKey,
      ownerUserId: session.ownerUserId,
      rebindAffinity: true,
      exclude: tried,
    })
  }
  const routing = resolveModelRouting(modelId, undefined, session?.ownerUserId)
  const candidates = buildRouteTargetsForRouting(routing, {
    endpoint: "responses",
    compact: session?.compact,
    ownerUserId: session?.ownerUserId,
  })
  return selectRouteTarget(candidates, {
    exclude: tried,
    sessionId: session?.sessionId,
    fallbackSessionId: session?.fallbackSessionId,
    turnKey: session?.turnKey,
    ownerUserId: session?.ownerUserId,
    rebindAffinity: true,
  })
}

/**
 * 把 RouteTarget 解析为 ProviderAdmission 信息。
 *
 * 批次 3 后统一从 getProviderConnection 查找真实 connection/credential。
 * Phase 2e：不再派生 account 字段。
 *
 * 返回 null 表示无法解析(调用方应抛出原始错误)。
 */
export function resolveConnectionFromTarget(target: RouteTarget): {
  connection: ProviderConnection
  credential: ApiCredential
} | null {
  // 批次 3：target.account 已删除，统一走 getProviderConnection
  const connection = getProviderConnection(target.connectionId)
  if (!connection) return null
  // 读路径：免密连接用合成匿名凭据兜底,否则免费车道在这里解析失败。
  const credential = findEffectiveCredential(connection, target.credentialId)
  if (!credential) return null
  return { connection, credential }
}
