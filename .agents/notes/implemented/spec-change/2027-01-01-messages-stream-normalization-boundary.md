# Agent Note: Messages stream normalization converges at the consumer boundary

Status: implemented

## Problem

An Anthropic-compatible upstream that omits `content_block_start` (or sends a
`content_block_delta` for an index it never started) broke the consumer side
in two ways. `aggregateAnthropicStream` materialized a content block from a
bare delta — a block with no `type` field that downstream serialization and
strict clients reject — and silently swallowed unparseable tool-argument
JSON into `{}`, which could execute an empty-argument tool call. Translated
and pass-through Messages streams leaving the proxy had no single place
guaranteeing block structure the way the Responses registry boundary does.

## Decision

`normalizeMessagesStream` (`src/services/protocols/anthropic/normalize-stream.ts`)
is the single recovery point, mirroring the Responses registry-boundary
pattern: it synthesizes a typed `content_block_start` for text/thinking
deltas that arrive without one, drops deltas after `content_block_stop`, and
refuses argument deltas for a never-started block with HTTP 502 — arguments
carry neither the tool name nor the call id, so guessing them would invent an
executable call. It runs at the three consumers that fold or emit Messages
streams: the `dispatchMessages` route exit, the Messages→Chat IR codec, and
`aggregateAnthropicStream`. The aggregator additionally skips any delta for
a block without a type and fails loudly (502) on invalid accumulated tool
arguments instead of coercing to `{}`.

## Alternatives considered

**Repair inside each aggregator only.** Rejected: streaming clients would
still receive the malformed frames; the recovery belongs at the boundary
every consumer shares, same as the Responses side.

**Infer the tool name/id for startless argument deltas.** Rejected: the
fields are not in the stream; a guessed identity turns a visible 502 into a
wrong tool execution.

## Consequences

Clients and the non-streaming fold see one well-formed block per index even
from non-compliant upstreams. A genuinely missing tool start is now a loud
502 instead of a silent empty-argument call, which is a deliberate contract
change for upstreams that relied on the silent shape.

## Verification

- `tests/sse-aggregate.test.ts::recovers typed thinking, signature and text without phantom blocks`
- `tests/sse-aggregate.test.ts::translated Messages recover one start per missing block`
- `tests/sse-aggregate.test.ts::tool arguments without identity cannot become an executable call`
- `tests/sse-aggregate.test.ts::the empty start input is not part of streamed tool JSON`