# Agent Note: Responses stream normalization converges at the adapter registry

Status: implemented

## Problem

Terminal-output reconciliation logic (repairing `response.completed` arrays
whose streamed items were compacted, reordered or renamed) had grown five
divergent copies: the stream normalizer, the SSE collector, the stateless
transcript snoop, the WS transcript recorder and the IR stream codec. Each
provider that wanted reconciled data had to remember to run
`normalizeResponsesStreamIds` itself, and a new adapter that forgot it served
clients misaligned or duplicated tool calls (`completeTerminalParts` matched
the terminal array by position, so a left-shifted `function_call` re-emitted
as a duplicate or threw on the arguments prefix check). Route-exit
normalization (HTTP `dispatchResponses`, WS `createResponses`) stacked a
second full JSON parse per event on every stream, and providers that
normalized internally plus the registry boundary parsed streaming paths two
to three times.

## Decision

The adapter registry owns normalization. `registerProtocolAdapter` wraps
every `createResponses` in a boundary that normalizes streams exactly once
and aggregates unary SSE into a terminal response, so a new provider inherits
the repair without knowing about it; the adapter contract in
`src/services/protocols/types.ts` states that providers must not normalize
for the client and must keep identity-changing transforms sequence-consistent
while semantic rewrites may run afterwards.

`ResponsesOutput` (`src/services/responses/output-item.ts`) is the single
reconciliation implementation shared by the normalizer, the collector, both
transcript paths, the replay wrappers and the IR codec
(`decodeResponsesStream` finishes the terminal array internally as a second
line of defense for non-registry callers).

Observers ride the normalizer, they never keep their own state: an earlier
attempt gave each cache a private partial reconciliation (observe done
events, finish only when the terminal carried an `output` array). That
recorded empty histories when a terminal omitted the field entirely and raw
done ids when a terminal renamed an item — caches diverged from what the
client received. `normalizeResponsesStreamIds` now accepts an observer that
sees every event AFTER full normalization (identity anchored, terminal
reconciled even when `output` is missing, response id pinned), and the WS
transcript recorder, the stateless snoop, the Codex/xAI replay caches and
the Codex/xAI transcript taps all consume it. Codex/xAI client streams are
parsed once; the unary collection paths keep their internal pass because a
collected object leaves as JSON the registry can no longer normalize. An
adapter that normalizes internally must return that iterable as-is when no
post-normalization transform remains, so the registry reuses the pass
instead of parsing a second time; marker propagation across wrappers was
rejected.

Three invariants fall out of sharing one state machine and are pinned by
tests: transcript dedupe keys tool entries on `call_id` before `id` (a
normalization fallback id must not outrank the identity the client resends,
or duplicates replay upstream and fake ids leak into the next request),
`encodeResponsesStream` mints item ids with the terminal snapshot's scheme
(`msg_/fc_/ctc_/tsc_<resp>_<index>`, reasoning keeping its sealed/upstream
id) and builds the terminal snapshot from the per-part items it already
announced (`buildResponsesTerminalOutput`) — never `encodeResponsesResult`
over all parts, which merges adjacent text and re-derives indexes into a
history shape the client never saw — and `ResponsesOutput.finish()` resolves tool identities before merging.
A known call ID outranks a unique alias or item ID. Array offsets cannot
identify tools after compaction, and a reused item ID must never transfer
another parallel call's arguments to an execution.

Observers are appendable, not first-wins: the normalizer keeps a
WeakMap from iterable to observer list and reads it per event, so a caller
that normalizes first and registers a cache afterwards joins the same pass
(what it cannot get back are events yielded before registration). Wrapping
the normalized iterable in anything — even a passthrough generator — loses
that registry reuse and costs a second parse per event, which is why the
Codex adapter skips `wrapCodexStream` entirely while identity confuse is
off. Codex attaches its service-tier observer to the same pass. Registration
normalizes before binding diagnostic and redaction contexts and collects
unary SSE after those bindings. Observers receive the emitted events,
including custom tool replacements and synthesized completions.

## Superseded

Partly supersedes `implemented/bug-fix/2026-12-16-responses-stream-item-id.md`:
its "normalize at both route exits" decision is replaced by the registry
boundary, while its item-id/part-index schema contract and the IR encoder
behavior still hold.

## Alternatives considered

**Symbol markers passed through stream wrappers.** Rejected: every new
wrapper would have to remember to forward the mark, recreating the
forget-a-provider failure mode this change removes.

**Per-adapter `normalizesInternally` flags.** Rejected: a provider setting
the flag without normalizing would silently skip the repair; the boundary
cannot be wrong the way a flag can.

**Keeping route-exit normalization as belt-and-braces.** Rejected after
measurement: it was a second full parse/serialize pass per event on every
Responses stream for zero correctness gain once the registry covers all
adapters and the translation encoder is self-consistent.

## Consequences

Unmodified adapter streams use one normalization pass. Transport diagnostics
and error detection may still parse frames independently. A provider that adds semantic transforms must still keep
identity fields (`id`, `call_id`, `output_index`) consistent across the whole
event sequence — the contract is documented on `createResponses` and pinned
by the registered-raw-adapter test.

## Verification

- `tests/river-provider.test.ts::registered Responses adapters inherit terminal reconciliation`
- `tests/codex-ws-transcript-cache.test.ts::reconciles a compacted terminal snapshot from done items`
- `tests/codex-ws-transcript-cache.test.ts` (terminal omitting/emptying the output field; done renaming an item; recorder attached after normalization)
- `tests/ir-responses.test.ts::a translated stream keeps one item id from added through the terminal snapshot`
- `tests/ir-responses.test.ts::keeps adjacent text blocks separate in the terminal snapshot`
- `tests/ir-responses.test.ts::keeps one Responses item id from added through the terminal snapshot`
- `tests/normalize-responses-stream.test.ts` (renamed call_id/id collapsing in a non-empty terminal; idempotence and terminal hydration unchanged)
- `tests/codex-responses-fallback.test.ts::returns the normalized stream unwrapped so the registry reuses it`
- `tests/openai-responses-strip-previous.test.ts` (pinned-id and DeepSeek overlapping-replay dedupe)
- `tests/responses-route.test.ts`, `tests/responses-ws-route.test.ts` (route exits still deliver normalized streams via the registry)

The recorder test failed against the pre-change terminal-only recorder
(`.agents/notes-evidence/transcript-recorder-reconcile-red.log`).