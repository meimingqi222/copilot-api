/**
 * Selecting a route target for a routing group.
 *
 * Smart/usage weigh actual accounts across every member. Other modes walk
 * the member order prepared by the rule resolver. Admission and failover use
 * the same selector, retaining the member's effort/fast suffixes on its target.
 */

import type { AffinityMode } from "~/lib/state"
import type { ModelEndpoint, RouteTarget } from "~/lib/provider-connections"
import type { GroupRoutingMode } from "~/lib/routing-groups/types"

import { splitMember } from "~/lib/routing-groups/resolve"

import { buildRouteTargetsForRouting } from "~/lib/route-target/build"
import { resolveModelRouting } from "~/lib/route-target/model-reference"
import { selectRouteTarget } from "~/lib/route-target/select"
import { selectGroupPolicyTarget } from "~/lib/route-target/group-policy"

export interface GroupSelectOptions {
  prefer?: (eligible: readonly RouteTarget[]) => RouteTarget | undefined
  routing?: GroupRoutingMode
  groupId?: string
  /** Transport constraints are applied before candidates are weighed (WS). */
  acceptTarget?: (target: RouteTarget) => boolean
  endpoint: ModelEndpoint
  compact?: boolean
  /** Targets already tried, so failover moves past them. */
  exclude?: Set<string>
  sessionId?: string
  fallbackSessionId?: string
  turnKey?: string
  /** Force a fresh pick and rebind affinity (used on failover). */
  rebindAffinity?: boolean
  /** When false, selection does not persist a new session binding. */
  commitAffinity?: boolean
  /** The group's affinity override, when it names one. */
  affinityMode?: AffinityMode
  /**
   * Preview a round-robin pick without advancing its cursor. Admission uses
   * this to learn the provider a guard sees before a classifier has answered;
   * the real selection happens once afterwards.
   */
  /** Owning user ID scoping all candidate pools and affinity keys. */
  ownerUserId?: string
  advanceRoundRobin?: boolean
}

/** Every candidate a group's members resolve to, in member order. */
export function buildGroupRouteTargets(
  members: Array<string>,
  options: Pick<GroupSelectOptions, "endpoint" | "compact" | "ownerUserId"> & {
    onlyAvailable?: boolean
  },
): Array<RouteTarget> {
  const out: Array<RouteTarget> = []
  for (const member of members) {
    const { model } = splitMember(member)
    const routing = resolveModelRouting(model, undefined, options.ownerUserId)
    out.push(
      ...buildRouteTargetsForRouting(routing, {
        endpoint: options.endpoint,
        compact: options.compact,
        onlyAvailable: options.onlyAvailable ?? false,
        ownerUserId: options.ownerUserId,
      }).map((target) => ({ ...target, groupMember: member })),
    )
  }
  return out
}

/**
 * Choose by the group's policy, returning null when no member can answer.
 */
export function selectGroupRouteTarget(
  members: Array<string>,
  options: GroupSelectOptions,
): RouteTarget | null {
  if (options.routing === "smart" || options.routing === "usage") {
    return selectGroupPolicyTarget(
      buildGroupRouteTargets(members, {
        ...options,
        onlyAvailable: true,
      }).filter((target) => options.acceptTarget?.(target) ?? true),
      { ...options, groupId: options.groupId ?? members.join("|") },
    )
  }
  for (const member of members) {
    const candidates = buildGroupRouteTargets([member], {
      ...options,
      onlyAvailable: true,
    })
    const target = selectRouteTarget(
      candidates.filter((target) => options.acceptTarget?.(target) ?? true),
      {
        exclude: options.exclude,
        prefer: options.prefer,
        sessionId: options.sessionId,
        fallbackSessionId: options.fallbackSessionId,
        turnKey: options.turnKey,
        rebindAffinity: options.rebindAffinity,
        commitAffinity: options.commitAffinity,
        affinityMode: options.affinityMode,
        ownerUserId: options.ownerUserId,
        advanceRoundRobin: options.advanceRoundRobin,
      },
    )
    if (target) return target
  }
  return null
}
