# Agent Note: Keep item_id on every Responses stream event

Status: implemented

## Problem

A strict Responses client (Zed) rejected a stream with `invalid Responses
event: missing field item_id` and aborted the turn. Two paths emitted per-item
events without the fields the schema requires: the IR Responses stream encoder
wrote `response.output_text.delta` and `response.reasoning_summary_text.delta`
without `item_id` or their part index, and pass-through adapters such as
`openai-responses-compatible` forwarded upstream deltas that omitted `item_id`
because `normalizeResponsesStreamIds` only rewrote an existing `item_id` and
never supplied a missing one.

## Decision

Every per-item event carrying `output_index` gets an `item_id` taken from the
item announced at that index (or a stable `item_<index>` fallback), and
`content_index` / `summary_index` default to 0 on the event types whose schema
carries them. `encodeResponsesStream` writes `item_id` and the part index on
its own text and reasoning deltas. Both Responses exit points normalize the
stream: `dispatchResponses` for HTTP and `createResponses` for WebSocket, so a
native pass-through adapter cannot leak an incomplete event either. The
normalization is idempotent, so adapters that already normalize stay safe.

## Alternatives considered

**Fix only the IR encoder.** Rejected: native pass-through streams from
relays/upstreams that omit `item_id` would still fail strict clients.

**Patch each adapter separately.** Rejected: a new adapter or translation path
would silently miss the contract; normalizing at the two route boundaries
covers all of them.

**Drop the events without `item_id`.** Rejected: strict clients would lose the
text or reasoning rather than receive the delta.

## Consequences

Responses streams leaving the proxy always name the item each delta belongs to,
at the cost of one normalization pass over streams that adapters already
normalized. The fallback id keeps orphaned events parseable instead of
inventing a mismatch with the item's own id.

## Superseded

`Partly-superseded-by: 2027-01-01-responses-normalization-registry-boundary.md`

The route-exit normalization this note introduced is replaced by the adapter
registry boundary; the item-id/part-index schema contract it established is
unchanged.

## Verification

- `tests/normalize-responses-stream.test.ts::fills missing item ids and part indexes on indexed events`
- `tests/responses-route.test.ts::POST /v1/responses fills missing item_id on a Responses-compatible stream`
- `tests/responses-ws-route.test.ts::WS /v1/responses fills missing item_id on a Responses-compatible stream`
- `tests/ir-responses.test.ts::streams reasoning, text, usage and completion incrementally`

Proved: with the production changes stashed, all five new/updated assertions
failed (`normalizeResponsesStreamIds`, the IR stream codec, the translated WS
endpoint test and both Responses-compatible stream tests). The red run is saved
in `.agents/notes-evidence/responses-stream-item-id-red.log`; with the changes
restored the focused suites pass.
