# Agent Note: OpenKodo's refusals are model answers, and a cut stream is not a finished one

Status: implemented

## Problem

OpenKodo refuses in two shapes the dispatcher did not understand, so both
ended the turn instead of rotating to another provider.

**A model the account does not have.** It answers 404 with
`{"error":{"code":"model_not_found","message":"Model \"…\" not found"}}`. A 404
lands in `client_error`, which `shouldFailover` does not rotate on, so the
client got a 404 it could not act on. Live counts: 90 such failures.

**A concurrent request limit.** It answers 429 with
`{"error":{"code":"concurrency_limit",…}}`. The account still has allowance;
only its concurrent request budget is spent.

**A stream cut short.** The upstream opens the stream (200), sends some
content, and then closes the connection — no finish reason, no `[DONE]`. The
proxy sent its own `[DONE]` anyway, so the client took a truncated answer as
a complete one. The log recorded `outcome: incomplete` and
`protocolTerminal: missing`, but the client was never told.

## Decision

`src/services/openkodo/model-errors.ts` recognizes both answers.
`src/services/protocols/openkodo-native.ts` turns a missing model into
`UpstreamModelUnavailableError` (the signal the dispatcher rotates on) and
records a cooldown for **that model only** — the account is healthy, its
other models still work. A concurrency limit becomes a 429, which the
dispatcher already rotates on.

`src/routes/chat-completions/streaming.ts` no longer ends a cut stream with
`[DONE]`. Without a finish reason and without the upstream's terminator, the
turn ends with an `event: error` frame (`upstream_stream_incomplete`), so the
client knows the answer is incomplete. A stream that ends after a finish
reason is complete even without the terminator — some upstreams close the
connection instead of sending it.

For OpenKodo Chat streams, the adapter waits for meaningful output before
handing the stream to the caller. Role-only and usage frames cannot commit an
attempt. An empty end or an upstream error after those frames can still rotate
to an eligible fallback, under the same startup deadline as a silent stream.
Once output arrives, preserve the existing no-replay behavior. After a
truncated OpenKodo stream, briefly cool that credential and model pair so a
client retry can start on another provider. A disconnect does not cool it.

## Alternatives considered

**Treat every 404 as a model refusal.** A 404 that is not about the model is
still a request problem, and rotating on it would hide the real error.

**Retry the cut stream on another provider.** The client already received
part of the answer, so a retry would duplicate content. Ending the turn as an
error leaves the retry to the client, which knows what it received.

## Consequences

A missing model or a spent concurrency budget rotates to another provider
instead of surfacing as a failure. A cut stream reaches the client as an
error rather than a short answer.

## Verification

- `tests/openkodo-model-errors.test.ts` — both answers are recognized, other
  failures are not mistaken for them, and a missing model becomes the
  model-unavailable error the dispatcher rotates on.
- `tests/chat-stream-truncation.test.ts` — a cut stream ends with an error
  frame and no `[DONE]`, a finished stream ends with `[DONE]`, and a stream
  that ends after a finish reason is complete without the terminator.
- `tests/chat-stream-truncation.test.ts::OpenKodo chat stream` — exercises the
  public Chat route with two upstreams. Before the startup check, role-only
  streams and a late startup error all stayed on OpenKodo. A partial answer
  stays on its original upstream even with a healthy fallback, and a new
  request uses the fallback rather than hitting the truncated model again.

Proved: the live request log for 2026-12-22 shows 90 openkodo requests
failed with `model_not_found` and 3 ended with `outcome: incomplete` and
`protocolTerminal: missing` after content had been forwarded. A direct
request to the upstream showed its normal stream is well formed — 15 frames
separated by blank lines, ending with `finish_reason: "stop"` and `[DONE]` —
so the cut streams are the upstream's, not a framing problem on our side.
