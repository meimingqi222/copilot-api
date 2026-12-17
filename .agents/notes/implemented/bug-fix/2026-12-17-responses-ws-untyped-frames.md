# Agent Note: Never forward untyped Responses WebSocket frames

Status: implemented

## Problem

Clients reported `Model adapter failed: Responses WebSocket event has no type`.
Production logs tied the failures to `openkodo-native` `/v1/responses` turns for
`deepseek-v4.1-flash`: the upstream OpenAI-compatible relay returned a single
bare `{"error":{...}}` SSE frame without the Responses `type` wrapper, then
closed the stream. `detectResponsesStreamError` only recognized typed
`error`/`response.failed` events, so the WS pump treated the frame as an
untyped event, committed the downstream turn and forwarded it raw. Strict
clients rejected that frame; the stream then ended without a terminal event
and the already-committed turn could not rotate or fail over.

## Decision

`detectResponsesStreamError` recognizes a bare top-level `error` object when
no Responses `type` is present. It preserves the existing
`usage_limit_reached` 429 + `Retry-After` promotion and otherwise delegates to
`detectOpenAIStreamError` so status and message come from the upstream error
payload.

`pumpWithLeadingBuffer` validates every upstream frame before forwarding it.
Empty `{}` keepalives are dropped. Any other untyped JSON frame, bare error
frame or non-JSON frame throws an `HTTPError` (status from the error detector
when available, otherwise 502) before commit, so the Responses WebSocket
handler can rotate accounts or recover over HTTP; after commit the existing
error path serializes a standard typed `error` event. The old
`untyped_frame` commit reason is removed.

## Alternatives considered

**Forward the untyped frame and let the client decide.** Rejected: strict
Responses clients reject the frame, and committing before the error prevents
the proxy from failing over.

**Wrap every untyped object as a guessed Responses event.** Rejected: the
proxy cannot infer whether an untyped frame is an error, content or a whole
response.

**Silently drop all untyped frames.** Rejected: a bare error would turn into a
generic missing-terminal failure with no diagnostic.

## Consequences

Responses WebSocket clients only receive JSON events with a string `type`.
OpenKodo-style bare error frames now surface as retryable typed errors or
trigger failover instead of poisoning the turn. Empty JSON keepalives are
ignored.

## Verification

- `tests/stream-error-frame.test.ts::recognizes a bare error object without a Responses type`
- `tests/responses-ws-pump.test.ts::throws on untyped frames instead of forwarding them`
- `tests/responses-ws-pump.test.ts::ignores empty untyped keepalive frames`
- `tests/responses-ws-route.test.ts::WS /v1/responses turns an untyped bare error frame into a typed error event`

Proved: with the changes absent (worktree at `4505a4f3`), the detector returned
`null`, the pump forwarded and committed the bare frame, the keepalive test
sent two frames instead of one, and the WS route's first frame had
`type: undefined`. The red run is saved in
`.agents/notes-evidence/responses-ws-untyped-frame-red.log`; with the changes
restored the focused suites pass.
