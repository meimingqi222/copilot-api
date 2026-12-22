# Agent Note: A translated target uses the wire the model serves

Status: implemented

## Problem

A model that serves one wire was sent on another. The route builder falls
back to an endpoint the model does serve and marks that target
`isTranslated`, but the dispatch then picked the adapter's method for the
wire the **client** asked for rather than the one the model serves.

An adapter that implements several wires made this visible: OMP Pass
implements Chat, Messages and Responses, so a free model that serves only
Chat Completions was sent to `/v1/responses` when a client asked for
`/v1/responses`. The upstream refused it with "previous_response_id and
conversation are not supported; send the full conversation in input" — a
400 the client could not act on, on a request that had a working endpoint.

Every provider with a multi-wire adapter and per-model endpoints was
affected: CodeBuddy's models serve chat, Antigravity's serve chat and
messages, and so on.

## Decision

`executeRouteTargetCall` in `src/services/dispatch/shared.ts` — shared by HTTP
dispatch and the Responses WebSocket path — only uses the adapter's method
for the requested wire when `source === target.endpoint` and the target is
not translated. A translated target goes through IR translation onto
`target.endpoint` itself, and only that wire: when the adapter does not
implement it, the call is refused with `LocalPayloadUnsupportedError` so
failover can move to an account that can, rather than silently serving the
model on a wire it never declared.

The fallback wire (`findFallbackWireExecutor` — the first wire in
`FALLBACK_ENDPOINTS[source]` order the adapter implements) is consulted only
when the wire routing actually selected is missing on the adapter:
`target.endpoint === source`, not translated, not compact — e.g. an endpoint
connection whose model still declares `responses` while the protocol has no
Responses method. Compact requests never take it: they must stay on a native
responses wire, so a compact target with no responses method is refused
instead of being translated.

The executed target is always marked `isTranslated`, and the wire that ran
is reported back: `patchRequestLog` updates the live trace entry,
`onTargetResolved` hands the effective target to the Responses WebSocket
attempt log, and `executeWithFailover` carries the patched
endpoint/isTranslated into `recordUpstreamAttempt` so the attempt row names
the executed wire.

## Alternatives considered

**Translate only when the adapter lacks the requested wire.** That is what
the old code did implicitly, and it is why a multi-wire adapter broke: the
adapter had the method, so the request went out on the wrong wire.

**Refuse the request.** The model is reachable on another wire, and the
route builder already chose that wire on purpose.

**Let compact requests use the fallback wire.** Rejected: compact is a
Responses-wire contract (`/responses/compact` semantics); translating it
onto chat or messages would silently change what the upstream is asked to
do.

## Consequences

A client asking for a wire the model does not serve is answered through the
model's own wire, translated, instead of being refused upstream. A model that
serves the requested wire is unaffected and still goes out natively. An
adapter that lacks even the model's wire still gets served through whichever
wire it does implement — the same fallback the route builder's endpoint
resolution assumes.

## Verification

- `tests/dispatch-wire-selection.test.ts` — a translated target reaches the
  adapter's method for the endpoint the model serves, a native target still
  reaches the method for the client's own wire, an adapter missing the
  selected native wire falls back to its available wire with `isTranslated`
  (and the request log + attempt row name that wire), a translated target
  whose own endpoint the adapter lacks is refused with
  `LocalPayloadUnsupportedError` instead of being rerouted, a compact
  request refuses that fallback, and a multi-wire adapter takes the
  translated target's own endpoint method.
- `tests/dispatch-wire-selection.test.ts::WS /v1/responses honors a Messages-only model endpoint on a multi-wire connection` — the same
  selection end-to-end over a real WebSocket turn: a Messages-only model on
  a multi-wire connection is sent to `/v1/messages`.

Proved: before the fix the first case called the adapter's `createResponses`
for a target whose endpoint was `chat` and carried `isTranslated`; after it,
the call goes to `createChatCompletions`. The live failure it comes from is
in the ccs request log for 2026-12-20: two `/v1/responses` requests for
`muse-glimmer-1.5` answered with HTTP 400 "Failed to create OMP Pass
responses", on a model whose only endpoint is `chat`.
