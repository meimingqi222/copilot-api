import type { Context } from "hono"
import { getProtocolAdapter } from "~/services/protocols/registry"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"

import type { ProtectedRouteKind } from "~/lib/protected-routes"
import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import {
  diagnoseRouteFailure,
  describeCandidates,
  type FailureReason,
  type RouteFailureDiagnostic,
} from "~/lib/route-diagnostics"

import { awaitApproval } from "~/lib/approval"
import { HTTPError } from "~/lib/error"
import { resolveInitiatorWithClientHeader } from "~/lib/initiator-header"
import { logger } from "~/lib/logger"
import {
  recordRequestedServiceTier,
  recordRoutedServiceTier,
} from "~/lib/service-tier-trace"
import { measurePerformanceStage } from "~/lib/request-performance"
import {
  checkDeferredProtectedRouteGuardBehavior,
  checkProtectedRouteGuard,
} from "~/lib/protected-route-guard"
import {
  connectionProvider,
  getProviderConnection,
  type ModelEndpoint,
} from "~/lib/provider-connections"
import { findEffectiveCredential } from "~/lib/provider-connections/anonymous-credential"
import { patchRequestLog, publishTraceSnapshot } from "~/lib/request-log"
import {
  buildGroupRouteTargets,
  buildRouteTargetsForRouting,
  commitRouteTargetAffinity,
  resolveModelRouting,
  selectGroupRouteTarget,
  selectRouteTarget,
} from "~/lib/route-target"
import { extractSessionIds, extractSessionTurn } from "~/lib/routing"
import {
  classifierTargetOf,
  classifyIntent,
  EFFORT_LEVELS,
  getRoutingGroup,
  isGroupEffortLevel,
  memberEffort,
  memberFast,
  type GroupAffinityMode,
  type RuleContext,
  type RoutingGroup,
} from "~/lib/routing-groups"
import type { GroupRoutingMode } from "~/lib/routing-groups/types"
import {
  applyGroupOverrides,
  captureGroupOverrideBaseline,
  type GroupOverrideBaseline,
  type AppliedGroupOverrides,
} from "~/lib/routing-groups/apply"
import {
  orderMembersForRouting,
  parseGroupReference,
  resolveGroupMember,
  splitMember,
} from "~/lib/routing-groups/resolve"
import { state } from "~/lib/state"
import { groupAffinityScope } from "~/lib/route-target/group-policy"
import { isApiKeyAllowedModel } from "~/lib/users"
import { safeOrigin } from "~/lib/utils"

/**
 * 统一路由解析结果。
 *
 * 由 `prepareRequestAdmission` 生成,基于 `buildRouteTargets` 候选池 +
 * `selectRouteTarget` 优先级/权重选择。
 *
 * - `connection`/`credential`: 始终填充。批次 3 后统一从 getProviderConnection 获取。
 */
export interface ProviderAdmission {
  compact?: boolean
  /** Strict per-user pool isolation scope for failover, affinity, and search. */
  ownerUserId?: string
  target: RouteTarget
  connection: ProviderConnection
  credential: ApiCredential
  initiator?: "agent" | "user"
  /**
   * L0 session ids used for affinity (also needed on failover rebind so
   * the new credential sticks for the rest of the conversation).
   */
  sessionId?: string
  fallbackSessionId?: string
  /**
   * The request's current turn key (turn-stable across tool-result rounds),
   * used by the `turn` affinity mode and carried across failover.
   */
  turnKey?: string
  /**
   * The routing-group member that answered this request, when the model was a
   * `group/<id>` reference. Absent on a plain model name.
   */
  group?: GroupDecision
  /**
   * The group's members in the order a retry should try them, so failover can
   * walk the whole group rather than the single member that answered. Absent on
   * a plain model name.
   */
  groupMembers?: Array<string>
  /**
   * What that member's `:effort` / `:fast` wrote onto the request payload. The
   * member's suffixes are routing vocabulary, not part of the model id, so this
   * is where "the group asked for high effort, fast lane" becomes observable.
   */
  groupOverrides?: AppliedGroupOverrides
  groupOverrideBaseline?: GroupOverrideBaseline
}

/**
 * 兼容别名 —— Step B 之后所有 admission 都是 ProviderAdmission。
 * 保留导出便于渐进式迁移调用点。
 */
export type RequestAdmission = ProviderAdmission

interface PrepareRequestAdmissionOptions {
  routeKind?: ProtectedRouteKind
  model: string
  endpoint: ModelEndpoint
  /**
   * Pick any account that can serve `endpoint`, without treating `model` as the
   * model being called. Used by lookups that only have an operation id (the
   * video status route): the request must not be denied because a literal
   * model id is disabled or outside the caller's model allow-list.
   */
  wildcardModel?: boolean
  maxTokens?: number
  stream?: boolean
  inferredInitiator?: "agent" | "user"
  messageContent?: string
  /**
   * Incoming request headers used for session-affinity extraction
   * (session_id, prompt_cache_key, x-claude-code-session-id, …).
   */
  sessionHeaders?: Record<string, string | undefined>
  /**
   * Request body used for session-affinity extraction
   * (metadata.user_id, prompt_cache_key, messages hash, …).
   */
  sessionPayload?: unknown
  /**
   * 上下文压缩请求：候选池只保留原生支持 `/responses/compact` 的协议，
   * 且跳过一切翻译 target（见 BuildRouteTargetsOptions.compact）。
   */
  compact?: boolean
  /** 请求的思考等级，写入请求日志便于排查 */
  reasoningEffort?: string
}

/**
 * A `group/<id>` model reference, resolved for one request.
 *
 * The parts admission already holds (the requested model, the flattened message
 * text, the request body) are what a group rule can be judged against, so the
 * decision is a function of those alone — no request context, no disk beyond
 * the group store itself. Splitting it out keeps `prepareRequestAdmission` the
 * only thing that has to know about routing, and lets the decision be exercised
 * directly.
 */
export interface GroupDecisionInput {
  /** The model the client asked for; may be a `group/<id>` reference. */
  model: string
  /** Flattened message text: the request's size, and what a classifier reads. */
  messageContent?: string
  /** Request body, scanned read-only for image parts. */
  sessionPayload?: unknown
  /** The effort the client asked for, as it spelled it. */
  reasoningEffort?: string
  /** Initiator inferred from the payload, before the client header. */
  inferredInitiator?: "agent" | "user"
  /** Initiator after the client header has been taken into account. */
  initiator?: "agent" | "user"
  /** The request is a context compaction. */
  compact?: boolean
  /**
   * The request's turn key (stable across the tool-result rounds of one turn),
   * for a group whose routing is `rotate`.
   */
  turnKey?: string
  /** Strict per-user isolation scope for group lookup & classifier calls. */
  ownerUserId?: string
}

/** The member a routing group chose for this request. */
interface GroupDecision {
  /** Effective policy; an explicit rule keeps its chosen member first. */
  routing?: GroupRoutingMode
  /** Classifier effort, independent of a particular member's fixed suffix. */
  automaticEffort?: string
  /** Id of the group that answered. */
  groupId: string
  /** The member as written in the group, `:effort` / `:fast` included. */
  member: string
  /** The bare `provider/model` the request should be routed with. */
  model: string
  /** Effort the member asked for, when it carries one. */
  effort?: string
  /** The member asked for its fast variant. */
  fast: boolean
  /** Index of the rule that chose the member, when a rule matched. */
  ruleIndex?: number
  /**
   * The group's members in the order the request should try them, the lead
   * first (see `orderMembersForRouting`). Failover walks this list.
   */
  members: Array<string>
  /** The group's affinity override, when it names one. */
  affinity?: GroupAffinityMode
}

/** Seams the decision reads through, so a test can drive it without state. */
export interface GroupDecisionDeps {
  /** Defaults to the routing-group store. */
  getGroup?: (id: string) => Promise<RoutingGroup | undefined>
  /** Defaults to the registered intent classifier (a no-op until one exists). */
  classify?: typeof classifyIntent
  /** Defaults to `new Date()`. */
  now?: () => Date
  /**
   * Orders member ids by allowance, best first, for a group whose routing is
   * `smart` / `usage`. Defaults to leaving the order as written.
   */
  rankByAllowance?: (
    members: Array<string>,
    mode: "smart" | "usage",
  ) => Array<string>
}

/**
 * Rough request size in tokens.
 *
 * A group rule only ever compares `tokens` against a threshold, and admission
 * has no model in hand for the tokenizer's constants, so a fixed four
 * characters per token is the estimate here. An empty body is "unknown", not
 * zero: a rule asking for a minimum size then simply does not match.
 */
function estimateGroupTokens(text: string | undefined): number | undefined {
  if (typeof text !== "string" || text === "") return undefined
  return Math.ceil(text.length / 4)
}

/** Content-part types that mean "this request carries an image". */
const IMAGE_PART_TYPES = new Set(["image", "image_url", "input_image"])

/**
 * Whether the request body carries an image, read-only and bounded.
 *
 * Routing only asks yes/no, so the scan stops at the first image part. It walks
 * plain objects and arrays only, at a shallow depth, and treats a compact set
 * of spellings as an image: a content part's `type`, or the fields only an
 * image block has. Nested group members do not exist yet, so nothing else in
 * the payload is interpreted.
 */
function sessionPayloadHasImage(payload: unknown): boolean {
  const seen = new Set<object>()

  const visit = (node: unknown, depth: number): boolean => {
    if (depth > 8 || node === null || typeof node !== "object") return false
    if (seen.has(node)) return false
    seen.add(node)

    if (Array.isArray(node)) {
      return node.some((item) => visit(item, depth + 1))
    }

    const record = node as Record<string, unknown>
    const type = record["type"]
    if (
      typeof type === "string"
      && IMAGE_PART_TYPES.has(type.trim().toLowerCase())
    ) {
      return true
    }
    if (record["image_url"] !== undefined || record["imageUrl"] !== undefined) {
      return true
    }
    if (
      record["inlineData"] !== undefined
      || record["inline_data"] !== undefined
    ) {
      return true
    }

    return Object.values(record).some((value) => visit(value, depth + 1))
  }

  return visit(payload, 0)
}

/**
 * Best-effort "is this id a real model" check, without a model catalog.
 *
 * Anything of the `provider/model` shape counts as a model — that is how this
 * proxy names what it routes to — *unless* it ends in the suffix chain a group
 * member may carry (`:effort`, `:fast`). Reading those as models too would hand
 * the router `vendor/model:fast` instead of the model it decorates, which is
 * exactly the id the suffix parser exists to strip.
 */
function looksLikeKnownModel(id: string): boolean {
  if (!id.includes("/")) return false
  const trimmed = id.trim()
  return (
    memberEffort(trimmed) === undefined && memberFast(trimmed) === undefined
  )
}

/** The distinct intents a group's rules ask a classifier about. */
function groupRuleIntents(group: RoutingGroup): Array<string> {
  const intents = new Set<string>()
  for (const rule of group.rules ?? []) {
    const intent = typeof rule?.intent === "string" ? rule.intent.trim() : ""
    if (intent !== "") intents.add(intent)
  }
  return [...intents]
}

/** Everything a group decision needs before the classifier has answered. */
interface GroupDecisionPlan {
  group: RoutingGroup
  /** Rule context, deliberately without a classifier answer. */
  ctx: RuleContext
  /** Provider/model the group asks to classify with, if it asks at all. */
  classifier?: { provider: string; model: string }
  /** Rule intents the group asks a classifier about; empty when none do. */
  intents: Array<string>
}

interface GroupResolutionSteps {
  resolved: NonNullable<ReturnType<typeof resolveGroupMember>>
  members: Array<string>
  lead: ReturnType<typeof splitMember>
}

/**
 * Read the group and the request facts a decision is judged against, without
 * asking a classifier anything.
 *
 * The classifier call is deliberately not part of this phase: admission runs
 * the protected-route guard and manual approval first, and only then lets the
 * classifier reach an upstream model.
 */
async function planGroupDecision(
  input: GroupDecisionInput,
  deps: GroupDecisionDeps,
): Promise<GroupDecisionPlan | undefined> {
  const groupId = parseGroupReference(input.model)
  if (groupId === undefined) return undefined

  const getGroup =
    deps.getGroup ?? ((id: string) => getRoutingGroup(id, input.ownerUserId))
  const group = await getGroup(groupId)
  if (!group) return undefined

  return {
    group,
    ctx: {
      tokens: estimateGroupTokens(input.messageContent),
      images: sessionPayloadHasImage(input.sessionPayload),
      effort: input.reasoningEffort,
      agent: input.initiator ?? input.inferredInitiator ?? "user",
      compact: input.compact,
      at: deps.now?.() ?? new Date(),
    },
    classifier: classifierTargetOf(group),
    intents: groupRuleIntents(group),
  }
}

/** Resolve the member and the member order the context selects. */
function resolveGroupSteps(
  plan: GroupDecisionPlan,
  ctx: RuleContext,
  input: GroupDecisionInput,
  deps: GroupDecisionDeps,
): GroupResolutionSteps | undefined {
  const resolved = resolveGroupMember(plan.group, ctx, {
    knownModel: looksLikeKnownModel,
  })
  if (!resolved) return undefined
  const members = orderMembersForRouting(plan.group, resolved.member, {
    turnKey: input.turnKey,
    rankByAllowance: deps.rankByAllowance,
    ruleMatched: resolved.ruleIndex !== undefined,
  })
  return {
    resolved,
    members,
    lead: splitMember(members[0] ?? resolved.member, looksLikeKnownModel),
  }
}

/** Shape a resolution into the decision admission carries. */
function buildGroupDecision(
  plan: GroupDecisionPlan,
  steps: GroupResolutionSteps,
  automaticEffort?: string,
): GroupDecision {
  const { resolved, members, lead } = steps
  const effort = lead.effort ?? automaticEffort
  return {
    groupId: resolved.groupId,
    routing:
      resolved.ruleIndex === undefined ?
        (plan.group.routing ?? "order")
      : "order",
    ...(automaticEffort === undefined ? {} : { automaticEffort }),
    member: members[0] ?? resolved.member,
    model: lead.model,
    ...(effort === undefined ? {} : { effort }),
    fast: lead.fast,
    ...(resolved.ruleIndex === undefined ?
      {}
    : { ruleIndex: resolved.ruleIndex }),
    members,
    ...(plan.group.affinity === undefined ?
      {}
    : { affinity: plan.group.affinity }),
  }
}

/**
 * The decision the request gets without a classifier answer. Admission uses it
 * to select the target the guard sees before the classifier runs; it is not a
 * final decision when the plan's rules ask for an intent.
 */
function decideWithoutIntent(
  plan: GroupDecisionPlan,
  input: GroupDecisionInput,
  deps: GroupDecisionDeps,
): GroupDecision | undefined {
  const steps = resolveGroupSteps(plan, plan.ctx, input, deps)
  return steps ? buildGroupDecision(plan, steps) : undefined
}

/**
 * Finish a planned decision, optionally with the intent a classifier reported.
 * This is where a group's `effort: auto` question is asked, so the caller must
 * already have passed the guard and manual approval.
 */
async function finishGroupDecision(
  plan: GroupDecisionPlan,
  input: GroupDecisionInput,
  deps: GroupDecisionDeps,
  intent?: string,
): Promise<GroupDecision | undefined> {
  const ctx = intent === undefined ? plan.ctx : { ...plan.ctx, intent }
  const steps = resolveGroupSteps(plan, ctx, input, deps)
  if (!steps) return undefined

  const { resolved, lead } = steps
  let automaticEffort: string | undefined
  const mayChooseAnother =
    resolved.ruleIndex === undefined
    && (plan.group.routing === "smart" || plan.group.routing === "usage")
  if (
    (lead.effort === undefined || mayChooseAnother)
    && plan.group.effort === "auto"
    && plan.classifier
  ) {
    const levels =
      plan.group.levels && plan.group.levels.length > 0 ?
        plan.group.levels
      : [...EFFORT_LEVELS]
    const classify = deps.classify ?? classifyIntent
    const level = await classify({
      text: input.messageContent ?? "",
      intents: levels,
      provider: plan.classifier.provider,
      model: plan.classifier.model,
      ownerUserId: input.ownerUserId,
    })
    if (typeof level === "string" && isGroupEffortLevel(level))
      automaticEffort = level
  }
  return buildGroupDecision(plan, steps, automaticEffort)
}

/** Ask the group's classifier for the rule intent, if its rules ask for one. */
async function classifyGroupIntent(
  plan: GroupDecisionPlan,
  input: GroupDecisionInput,
  deps: GroupDecisionDeps,
): Promise<string | undefined> {
  if (!plan.classifier || plan.intents.length === 0) return undefined
  const classify = deps.classify ?? classifyIntent
  return classify({
    text: input.messageContent ?? "",
    intents: plan.intents,
    provider: plan.classifier.provider,
    model: plan.classifier.model,
    ownerUserId: input.ownerUserId,
  })
}

/**
 * Resolve a `group/<id>` model reference to the member that leads this request.
 *
 * Returns undefined when the model is not a group reference, the group is
 * unknown, or the group resolves to nothing — the caller then keeps the model
 * the client asked for, exactly as before groups existed. Never throws: a group
 * is an optimisation over a plain model name, so a broken group must not be
 * able to fail a request.
 */
export async function resolveGroupDecision(
  input: GroupDecisionInput,
  deps: GroupDecisionDeps = {},
): Promise<GroupDecision | undefined> {
  const plan = await planGroupDecision(input, deps)
  if (!plan) return undefined
  const intent = await classifyGroupIntent(plan, input, deps)
  return finishGroupDecision(plan, input, deps, intent)
}

/** Follow the selected account's member, rather than the provisional group lead. */
export function retargetGroupDecision(
  decision: GroupDecision,
  target: RouteTarget,
): GroupDecision {
  if (!target.groupMember) return decision
  const selected = splitMember(target.groupMember, looksLikeKnownModel)
  return {
    ...decision,
    member: target.groupMember,
    model: selected.model,
    effort: selected.effort ?? decision.automaticEffort,
    fast: selected.fast,
  }
}

function commitAdmissionAffinity(
  target: RouteTarget,
  sessionId: string | undefined,
  turnKey: string | undefined,
  group?: GroupDecision,
  ownerUserId?: string,
): void {
  const scope = groupAffinityScope(group)
  commitRouteTargetAffinity(target, sessionId, {
    affinityMode: group?.affinity,
    affinityScope: scope,
    turnKey,
    ownerUserId,
  })
}

interface AdmissionRoutePool {
  routedModel: string
  routing: ReturnType<typeof resolveModelRouting>
  candidates: Array<RouteTarget>
}

/** Candidate pool for the model a (possibly planned) decision routes to. */
function buildAdmissionCandidates(
  options: PrepareRequestAdmissionOptions,
  decision: GroupDecision | undefined,
  ownerUserId?: string,
): AdmissionRoutePool {
  const routedModel = decision?.model ?? options.model
  const routing = resolveModelRouting(routedModel, undefined, ownerUserId)
  const candidates = buildRouteTargetsForRouting(routing, {
    endpoint: options.endpoint,
    compact: options.compact,
    ownerUserId,
  })
  return { routedModel, routing, candidates }
}

interface AdmissionTargetSession {
  c: Context
  sessionId?: string
  fallbackSessionId?: string
  turnKey?: string
  ownerUserId?: string
}

/**
 * Select the route target for a decision. `preview` keeps a round-robin
 * selection from advancing its cursor, so admission can learn the guard's
 * provider before a classifier answers without consuming a turn twice.
 */
function selectAdmissionTarget(
  decision: GroupDecision | undefined,
  candidates: Array<RouteTarget>,
  options: PrepareRequestAdmissionOptions,
  session: AdmissionTargetSession,
  preview = false,
): RouteTarget | null {
  const previewOption = {
    ...(preview && { advanceRoundRobin: false }),
    prefer:
      options.endpoint === "chat" && options.sessionPayload ?
        (pool: readonly RouteTarget[]) => {
          const first = pool[0]!
          const hint = getProtocolAdapter(first.protocol)?.preferredChatTarget
          if (
            !hint
            || !pool.every(
              (t) =>
                !t.isTranslated
                && t.protocol === first.protocol
                && t.upstreamModelId === first.upstreamModelId,
            )
          )
            return
          return hint(pool, options.sessionPayload as ChatCompletionsPayload, {
            c: session.c,
            conversationScopeId: session.fallbackSessionId ?? session.sessionId,
          })
        }
      : undefined,
  }
  if (decision && decision.members.length > 0) {
    return selectGroupRouteTarget(decision.members, {
      routing: decision.routing,
      groupId: decision.groupId,
      endpoint: options.endpoint,
      compact: options.compact,
      sessionId: session.sessionId,
      fallbackSessionId: session.fallbackSessionId,
      turnKey: session.turnKey,
      affinityMode: decision.affinity,
      ownerUserId: session.ownerUserId,
      commitAffinity: false,
      ...previewOption,
    })
  }
  return selectRouteTarget(candidates, {
    sessionId: session.sessionId,
    fallbackSessionId: session.fallbackSessionId,
    turnKey: session.turnKey,
    ownerUserId: session.ownerUserId,
    commitAffinity: false,
    ...previewOption,
  })
}

/** The provider string the protected-route guard reasons about. */
function guardProviderFor(target: RouteTarget | null): string {
  if (!target) return "unroutable"
  return target.protocol === "copilot-native" ? "copilot" : target.protocol
}

/** Whether two decisions would select from the same target pool. */
function sameRoutingDecision(
  a: GroupDecision | undefined,
  b: GroupDecision | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  if (
    a.groupId !== b.groupId
    || a.routing !== b.routing
    || a.affinity !== b.affinity
    || a.members.length !== b.members.length
  ) {
    return false
  }
  return a.members.every((member, index) => member === b.members[index])
}

/** Put the group decision on the trace, as the operator reads it. */
function patchGroupRoutingLog(
  c: Context,
  decision: GroupDecision | undefined,
  group: RoutingGroup | null | undefined,
): void {
  if (!decision) return
  patchRequestLog(c, {
    failoverReason: `routing-group:${decision.groupId}→${decision.member}`,
    routingGroupId: decision.groupId,
    routingGroupName: group?.name || decision.groupId,
    routingGroupMembers: decision.members,
    routingGroupSelectedMember: decision.member,
    routingStrategy: group?.routing || "order",
  })
}

/** Answer "no route" with the diagnostic that explains why. */
function rejectNoRoute(
  c: Context,
  options: PrepareRequestAdmissionOptions,
  routedModel: string,
  initiator: RequestAdmission["initiator"],
  appliedEffort: string | undefined,
): never {
  const ownerUserId = c.get("userId")
  const diagnostic = diagnoseRouteFailure(
    { ...options, ownerUserId },
    routedModel,
  )
  const status = noRouteStatus(diagnostic)
  // No upstream request happened: the log has to say why admission refused,
  // not pretend an upstream answered with a rate limit.
  const recoverable = status === 429
  patchRequestLog(c, {
    modelRequested: options.model,
    endpoint: options.endpoint,
    apiKind: options.endpoint as import("~/lib/log-store").ApiKind,
    streaming: options.stream,
    reasoningEffort: appliedEffort,
    initiator,
    outcome: "failed",
    error: diagnostic.message,
    errorType: noRouteErrorType(diagnostic.reason, false),
    upstreamStatus: status,
    retryAfterMs: diagnostic.retryAfterSeconds * 1000 || undefined,
    failoverReason: diagnostic.reason,
    diagnosticError: {
      origin: "admission",
      kind: diagnostic.reason === "quota" ? "quota_exhausted" : "no_route",
      message: diagnostic.message,
      status,
      retryAfterMs:
        recoverable ?
          diagnostic.retryAfterSeconds * 1000 || undefined
        : undefined,
    },
  })
  throw new HTTPError(
    diagnostic.message,
    buildRateLimitResponse(options.endpoint, diagnostic),
    buildRateLimitResponseBody(options.endpoint, diagnostic),
  )
}

interface PendingClassificationInput {
  c: Context
  options: PrepareRequestAdmissionOptions
  groupPlan: GroupDecisionPlan
  groupInput: GroupDecisionInput
  targetSession: AdmissionTargetSession
  routingGroup: RoutingGroup | null | undefined
  /** The provisional decision and route pool the guard already saw. */
  decision: GroupDecision | undefined
  route: AdmissionRoutePool
  target: RouteTarget | null
  /** A rule asks for an intent, so the classifier can change the decision. */
  intentPending: boolean
  initiator: RequestAdmission["initiator"]
  appliedEffort: string | undefined
}

interface PendingClassificationResult {
  decision: GroupDecision | undefined
  route: AdmissionRoutePool
  target: RouteTarget
}

/**
 * Ask the classifier a pending question (rule intent, or `effort: auto`) and
 * select the real route target afterwards. The protected-route guard has
 * already run in admission; manual approval runs here, before the classifier
 * reaches an upstream model.
 */
async function completePendingClassification(
  input: PendingClassificationInput,
): Promise<PendingClassificationResult> {
  const { c, options, groupPlan, groupInput, targetSession, routingGroup } =
    input
  let decision = input.decision
  let route = input.route
  let target = input.target

  if (input.intentPending) {
    if (state.manualApprove) {
      await awaitApproval()
    }
    try {
      decision = await measurePerformanceStage(
        c,
        "routingDecisionMs",
        async () => {
          const intent = await classifyGroupIntent(groupPlan, groupInput, {})
          return finishGroupDecision(groupPlan, groupInput, {}, intent)
        },
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(
        `Routing group resolution failed for "${options.model}": ${message}`,
      )
      decision = undefined
    }
    if (!sameRoutingDecision(decision, input.decision)) {
      route = buildAdmissionCandidates(
        options,
        decision,
        targetSession.ownerUserId,
      )
    }
  } else {
    // `effort: auto` cannot change which member leads, so the target admission
    // selected before the guard is still the one this request would use.
    if (!target) {
      rejectNoRoute(
        c,
        options,
        route.routedModel,
        input.initiator,
        input.appliedEffort,
      )
    }
    if (state.manualApprove) {
      await awaitApproval()
    }
    try {
      decision = await measurePerformanceStage(c, "routingDecisionMs", () =>
        finishGroupDecision(groupPlan, groupInput, {}),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(
        `Routing group resolution failed for "${options.model}": ${message}`,
      )
      decision = undefined
    }
    if (!decision) {
      route = buildAdmissionCandidates(
        options,
        undefined,
        targetSession.ownerUserId,
      )
    }
  }

  target = selectAdmissionTarget(
    decision,
    route.candidates,
    options,
    targetSession,
  )
  patchGroupRoutingLog(c, decision, routingGroup)
  if (!target) {
    rejectNoRoute(
      c,
      options,
      route.routedModel,
      input.initiator,
      input.appliedEffort,
    )
  }
  return { decision, route, target }
}

export async function prepareRequestAdmission(
  c: Context,
  options: PrepareRequestAdmissionOptions,
): Promise<RequestAdmission> {
  return measurePerformanceStage(c, "admissionMs", () =>
    prepareRequestAdmissionImpl(c, options),
  )
}

async function prepareRequestAdmissionImpl(
  c: Context,
  options: PrepareRequestAdmissionOptions,
): Promise<RequestAdmission> {
  const ownerUserId = c.get("userId")
  c.set("model", options.model)
  recordRequestedServiceTier(c, options.sessionPayload)
  // A wildcard lookup names no model of its own: skip the per-model allow-list,
  // which would otherwise deny the request for a model the caller never asked
  // for. Which connection serves it is still decided by routing.
  if (!options.wildcardModel) enforceUserModelAccess(c, options.model)

  const { initiator } = resolveInitiatorWithClientHeader(
    c,
    options.inferredInitiator ?? "user",
  )
  c.set("guardInitiator", initiator)

  const groupInput: GroupDecisionInput = {
    model: options.model,
    messageContent: options.messageContent,
    sessionPayload: options.sessionPayload,
    reasoningEffort: options.reasoningEffort,
    inferredInitiator: options.inferredInitiator,
    initiator,
    compact: options.compact,
    turnKey: extractSessionTurn(options.sessionPayload).turnKey || undefined,
    ownerUserId,
  }
  let groupPlan: GroupDecisionPlan | undefined
  let groupDecision: GroupDecision | undefined
  let groupOverrides: AppliedGroupOverrides | undefined
  let routingGroup: RoutingGroup | null | undefined
  try {
    groupPlan = await measurePerformanceStage(c, "routingDecisionMs", () =>
      planGroupDecision(groupInput, {}),
    )
    // Deciding the provisional lead is part of "resolve the group": members
    // and rules come from stored JSON, so an unvalidated group can throw here.
    // A broken group is an optimisation that failed, never a failed request.
    if (groupPlan)
      groupDecision = decideWithoutIntent(groupPlan, groupInput, {})
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(
      `Routing group resolution failed for "${options.model}": ${message}`,
    )
    groupPlan = undefined
    groupDecision = undefined
  }

  const intentPending =
    groupPlan !== undefined
    && groupPlan.classifier !== undefined
    && groupPlan.intents.length > 0
  // Without a rule intent the provisional lead is final, so admission can tell
  // whether `effort: auto` will actually ask the classifier. When it will not,
  // the request keeps the already-selected target and the usual check order.
  const effortPending =
    !intentPending
    && groupDecision !== undefined
    && groupPlan?.classifier !== undefined
    && groupPlan.group.effort === "auto"
    && (groupDecision.effort === undefined
      || (groupDecision.ruleIndex === undefined
        && (groupDecision.routing === "smart"
          || groupDecision.routing === "usage")))
  const classifierPending = intentPending || effortPending

  if (groupPlan) {
    try {
      routingGroup = await getRoutingGroup(
        groupDecision?.groupId ?? groupPlan.group.id,
        ownerUserId,
      )
    } catch {
      // Best effort lookup of the routing group
    }
  }
  // Keep the group fields on the trace even when the guard rejects the request.
  patchGroupRoutingLog(c, groupDecision, routingGroup)

  const sessionIds = extractSessionIds({
    headers: options.sessionHeaders,
    payload: options.sessionPayload,
  })
  const sessionTurn = extractSessionTurn(options.sessionPayload)
  const targetSession: AdmissionTargetSession = {
    c,
    sessionId: sessionIds.primaryId || undefined,
    fallbackSessionId: sessionIds.fallbackId || undefined,
    turnKey: sessionTurn.turnKey || undefined,
    ownerUserId,
  }

  let { routedModel, routing, candidates } = buildAdmissionCandidates(
    options,
    groupDecision,
    ownerUserId,
  )
  // The guard needs the selected provider. When a classifier is still going to
  // answer, preview the pick without advancing round-robin; the real selection
  // then happens once afterwards, exactly as it did before.
  const previewedDecision = groupDecision
  let target = selectAdmissionTarget(
    groupDecision,
    candidates,
    options,
    targetSession,
    classifierPending,
  )
  const guardProvider = guardProviderFor(target)
  try {
    checkProtectedRouteGuard(c, {
      routeKind: options.routeKind,
      model: options.model,
      maxTokens: options.maxTokens,
      stream: options.stream,
      messageContent: options.messageContent,
      requestPayload: options.sessionPayload,
      provider: guardProvider,
      // An intent rule can move the request to another provider, and
      // `analyzeBehavior` treats Copilot differently. Score the behavior only
      // once the classifier has picked the final target.
      deferBehavior: intentPending,
    })
  } catch (error) {
    if (error instanceof Error) {
      logger.warn(
        `Request admission guard rejected request: ${JSON.stringify({
          path: c.req.path,
          model: options.model,
          routeKind: options.routeKind,
          protocol: target?.protocol,
          maxTokens: options.maxTokens,
          stream: options.stream ?? false,
          errorName: error.name,
          errorMessage: error.message,
        })}`,
      )
    }
    throw error
  }

  let appliedEffort = options.reasoningEffort
  if (classifierPending && groupPlan) {
    const pending = await completePendingClassification({
      c,
      options,
      groupPlan,
      groupInput,
      targetSession,
      routingGroup,
      decision: previewedDecision,
      route: { routedModel, routing, candidates },
      target,
      intentPending,
      initiator,
      appliedEffort,
    })
    groupDecision = pending.decision
    ;({ routedModel, routing, candidates } = pending.route)
    target = pending.target
  } else {
    if (!target)
      rejectNoRoute(c, options, routedModel, initiator, appliedEffort)
    if (state.manualApprove) {
      await awaitApproval()
    }
  }
  // Every branch above either selected a target or rejected the request.
  if (!target) rejectNoRoute(c, options, routedModel, initiator, appliedEffort)

  // The classifier may have changed which provider leads; finish the guard's
  // provider-dependent behavior score now that the final target is known.
  if (intentPending) {
    checkDeferredProtectedRouteGuardBehavior(c, {
      routeKind: options.routeKind,
      model: options.model,
      maxTokens: options.maxTokens,
      stream: options.stream,
      messageContent: options.messageContent,
      requestPayload: options.sessionPayload,
      provider: guardProviderFor(target),
    })
  }

  const groupOverrideBaseline =
    groupDecision ?
      captureGroupOverrideBaseline(options.sessionPayload)
    : undefined
  if (groupDecision && target) {
    groupDecision = retargetGroupDecision(groupDecision, target)
    groupOverrides = applyGroupOverrides(
      options.sessionPayload,
      groupDecision,
      {
        endpoint: options.endpoint,
        baseline: groupOverrideBaseline,
      },
    )
  }
  appliedEffort = groupOverrides?.effort ?? options.reasoningEffort

  // Commit the previewed target only after all admission checks pass.
  commitAdmissionAffinity(
    target,
    sessionIds.primaryId || undefined,
    sessionTurn.turnKey || undefined,
    groupDecision,
    ownerUserId,
  )

  const sessionFields = {
    sessionId: sessionIds.primaryId || undefined,
    fallbackSessionId: sessionIds.fallbackId || undefined,
    turnKey: sessionTurn.turnKey || undefined,
  }

  // 批次 3：target.account 已删除，统一走 getProviderConnection。
  // account-derived connections 已在 stateRoot.connections 中。
  // 类型安全检查：确保 connectionId 和 credentialId 存在
  if (!target.connectionId || !target.credentialId) {
    throw new HTTPError(
      "Invalid route target: missing connection or credential ID",
      new Response("Bad Request", { status: 400 }),
    )
  }

  const connection = getProviderConnection(target.connectionId)
  const credential =
    connection && findEffectiveCredential(connection, target.credentialId)
  if (!connection || !credential) {
    throw new HTTPError(
      "Route target resolution failed",
      new Response("Service Unavailable", { status: 503 }),
    )
  }
  // 批次 3/Phase 2e：admission 不再携带 account。provider 通过
  // connectionProvider 从 connection 原生派生（account-managed 走
  // metadata.provider，plain connection 走 protocol）。
  const provider = connectionProvider(connection)
  recordRoutedServiceTier(c, options.sessionPayload)
  // Expose provider on the context so usage recording can attribute plain
  // (non-account-managed) provider connections correctly. Account-backed
  // paths derive provider from the final accountId at record time (preserving
  // failover correctness); plain connections fall back to this value.
  c.set("provider", provider)
  patchRequestLog(c, {
    modelRequested: options.model,
    modelUpstream: target.upstreamModelId,
    endpoint: target.endpoint,
    provider,
    protocol: target.protocol,
    connectionId: target.connectionId,
    connectionName: connection.name,
    credentialId: target.credentialId,
    credentialLabel: credential.label,
    upstreamBaseUrl: safeOrigin(connection.baseUrl),
    isTranslated: target.isTranslated,
    isWildcard: target.isWildcard,
    initiator,
    sessionId: sessionIds.primaryId || undefined,
    streaming: options.stream,
    reasoningEffort: appliedEffort,
    ...(groupDecision ?
      {
        failoverReason: `routing-group:${groupDecision.groupId}→${groupDecision.member}`,
        routingGroupId: groupDecision.groupId,
        routingGroupName: routingGroup?.name || groupDecision.groupId,
        routingGroupMembers: groupDecision.members,
        routingGroupSelectedMember: groupDecision.member,
        routingStrategy: routingGroup?.routing || "order",
      }
    : {}),
  })

  // Candidate paths: every route routing could have taken, so the admin trace
  // view can show the chosen one plus why the alternates were passed over.
  // Built from the *unfiltered* pool so temporarily-unavailable candidates
  // (cooldown / quota / disabled) still appear.
  const allCandidates =
    groupDecision && groupDecision.members.length > 0 ?
      buildGroupRouteTargets(groupDecision.members, {
        endpoint: options.endpoint,
        compact: options.compact,
        onlyAvailable: false,
        ownerUserId,
      })
    : buildRouteTargetsForRouting(routing, {
        endpoint: options.endpoint,
        onlyAvailable: false,
        compact: options.compact,
        ownerUserId,
      })
  patchRequestLog(c, {
    candidates: describeCandidates(allCandidates, target),
  })
  publishTraceSnapshot(c, "update")

  return {
    ownerUserId,
    target,
    connection,
    credential,
    compact: options.compact,
    initiator,
    ...sessionFields,
    ...(groupDecision ?
      {
        group: groupDecision,
        groupMembers: groupDecision.members,
        groupOverrideBaseline,
        ...(groupOverrides ? { groupOverrides } : {}),
      }
    : {}),
  }
}

/**
 * 按 endpoint 协议构造无路由的错误响应体。
 *
 * 状态码取决于「还有没有可能成功」，而不只是「上游忙不忙」：
 *
 * - `quota` / `cooldown`:还有救，只是要等。报 429 + `Retry-After`。
 *   额度耗尽本质上也是一种限流：重置时刻写在 header 里,客户端等到那时重试即可。
 *   若报成 `insufficient_quota`/`billing_error`,Codex 这类客户端会把它当终态
 *   直接结束本轮,窗口恢复后也不会自动继续。
 * - `unknown`:模型没有配置在任何一个 provider 上,重试永远不会成功。报 404,
 *   否则客户端会按限流无限退避一个不存在的模型 id。
 * - `disabled` / `auth`:路由存在但当前不可用(管理员禁用、账号全部鉴权失败)。
 *   报 503,让客户端知道是服务端状态而不是请求错。
 *
 * - Anthropic `/v1/messages`: `{ type: "error", error: { type, message } }`
 * - OpenAI(`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`):
 *   `{ error: { message, type, param, code } }`
 *
 * 参考:docs.anthropic.com/en/api/errors、platform.openai.com/docs/guides/error-codes
 */
export function buildRateLimitResponseBody(
  endpoint: ModelEndpoint,
  diagnostic: RouteFailureDiagnostic,
): string {
  const type = noRouteErrorType(diagnostic.reason, endpoint === "messages")
  if (endpoint === "messages") {
    return JSON.stringify({
      type: "error",
      error: { type, message: diagnostic.message },
    })
  }
  return JSON.stringify({
    error: {
      message: diagnostic.message,
      type,
      param: null,
      code: type,
    },
  })
}

/** HTTP status for a no-route diagnostic; see buildRateLimitResponseBody. */
function noRouteStatus(diagnostic: RouteFailureDiagnostic): number {
  switch (diagnostic.reason) {
    case "quota":
    case "cooldown":
      return 429
    case "unknown":
      return 404
    case "disabled":
    case "auth":
      return 503
  }
}

function noRouteErrorType(reason: FailureReason, anthropic: boolean): string {
  switch (reason) {
    case "quota":
    case "cooldown":
      return anthropic ? "rate_limit_error" : "rate_limit_exceeded"
    case "unknown":
      return anthropic ? "not_found_error" : "model_not_found"
    case "disabled":
    case "auth":
      return anthropic ? "api_error" : "service_unavailable"
  }
}

/**
 * 构造无路由响应。有退避时间(quota/cooldown)时带上 3 个客户端 SDK 都会读的
 * 退避 headers:
 *
 * - `Retry-After`:HTTP 标准,秒。所有 SDK 默认读取此 header。
 * - `retry-after-ms`:Anthropic 风格,毫秒。oh-my-pi 等客户端优先读取,
 *   提供更高精度(避免 0.5s 被 floor 到 0)。
 * - `x-ratelimit-reset`:OpenAI 风格,秒。oh-my-pi 等客户端作为补充信号读取。
 *
 * 不可恢复的原因(未知模型 / 全部禁用 / 全部鉴权失败)按 `noRouteStatus`
 * 返回 404/503,并且不带退避提示——重试没有意义。
 */
export function buildRateLimitResponse(
  endpoint: ModelEndpoint,
  diagnostic: RouteFailureDiagnostic,
): Response {
  const status = noRouteStatus(diagnostic)
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }
  if (status === 429 && diagnostic.retryAfterSeconds > 0) {
    const retryAfterMs = diagnostic.retryAfterSeconds * 1000
    headers["Retry-After"] = String(diagnostic.retryAfterSeconds)
    headers["retry-after-ms"] = String(retryAfterMs)
    headers["x-ratelimit-reset"] = String(diagnostic.retryAfterSeconds)
  }
  return new Response(buildRateLimitResponseBody(endpoint, diagnostic), {
    status,
    headers,
  })
}

function enforceUserModelAccess(c: Context, model: string): void {
  const user = c.get("user")
  const apiKey = c.get("apiKey")
  if (!user || isApiKeyAllowedModel(user, apiKey, model)) {
    return
  }

  throw new HTTPError(
    `Model "${model}" is not enabled for user "${user.username}"`,
    new Response("Forbidden", { status: 403 }),
  )
}
