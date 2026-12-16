# Agent Note: Responses WebSocket queues turns instead of rejecting a busy connection

Status: implemented

## Problem

The Responses WebSocket session rejected any `response.create` that arrived
while another turn was streaming with a local 409 `busy` error. Upstream's
WebSocket mode treats a connection's default lane as FIFO: a turn waits behind
the active one, and Codex never sends `stream_id`, so it only ever uses that
lane. The rejection also fired after a turn's terminal frame was already sent
but before its log settlement and context restore finished, so a client that
sent its next turn as soon as it saw `response.completed` could hit the 409
even with strictly sequential traffic.

## Decision

A session now holds a FIFO queue of parsed turns and runs one at a time.
Validation (frame size, JSON, type, payload) still answers immediately with an
error frame. A valid turn received while another is active (or queued) is
pushed to the queue and marked `queued` in its memory trace; the next turn
starts only in the active turn's `finally`, after its terminal frame, log
settlement, trace publication and context restore all ran. Client close or
error aborts the active turn and discards every queued turn without starting
it. A queue depth of 16 still answers with the existing 409 `busy` error so a
stuck retry loop cannot grow the queue without bound.

## Alternatives considered

**Keep the 409 busy rejection.** Rejected: it contradicts upstream default-lane
semantics and limits one client to a single turn at a time for no upstream
reason.

**Run turns on one socket concurrently.** Rejected for now: the detached
request-log context is bound on the shared Hono context, upstream WebSocket
sessions and transcripts are keyed by execution session, and frames from two
pumps on the same socket would interleave. True parallel lanes need
per-turn isolation first; Codex does not send `stream_id` so it would not use
them.

**Unbounded queue.** Rejected: each queued turn holds its parsed payload, and a
client that never reads terminal frames would grow memory indefinitely.

## Consequences

Clients that pipeline `response.create` frames get the same ordered result
stream they would get from upstream's default lane, and the terminal-frame /
cleanup race disappears because the queue drains only after cleanup. The
active turn still monopolizes the connection: overlapping turns on one socket
wait rather than run in parallel. The 409 `busy` frame remains only as queue
overflow protection.

## Verification

- `tests/responses-ws-route.test.ts::WS /v1/responses queues concurrent response.create requests in order`
- `tests/responses-ws-route.test.ts::WS /v1/responses logs an active turn as cancelled on client close`
