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

`src/services/dispatch/shared.ts` only uses the adapter's method for the
requested wire when the target is not translated. A translated target goes
through the IR translation onto `target.endpoint`, which is the endpoint the
model actually serves.

## Alternatives considered

**Translate only when the adapter lacks the requested wire.** That is what
the old code did implicitly, and it is why a multi-wire adapter broke: the
adapter had the method, so the request went out on the wrong wire.

**Refuse the request.** The model is reachable on another wire, and the
route builder already chose that wire on purpose.

## Consequences

A client asking for a wire the model does not serve is answered through the
model's own wire, translated, instead of being refused upstream. A model that
serves the requested wire is unaffected and still goes out natively.

## Verification

- `tests/dispatch-wire-selection.test.ts` — a translated target reaches the
  adapter's method for the endpoint the model serves, and a native target
  still reaches the method for the client's own wire.

Proved: before the fix the first case called the adapter's `createResponses`
for a target whose endpoint was `chat` and carried `isTranslated`; after it,
the call goes to `createChatCompletions`. The live failure it comes from is
in the ccs request log for 2026-12-20: two `/v1/responses` requests for
`muse-glimmer-1.5` answered with HTTP 400 "Failed to create OMP Pass
responses", on a model whose only endpoint is `chat`.
