# Agent Note: Trae requests retry and silent streams have deadlines

Status: implemented

## Problem

Trae's `llm_utils_chat` endpoint could answer 502/503/504 or leave the
connection open without sending a response header, and its SSE body could
stay open with no bytes after the first event. The adapter made one attempt
with no header or stream deadline, so a gateway blip failed a turn that a
retry would have served, and a dead socket kept the client waiting forever.

## Decision

`src/services/trae-cn/transport.ts` ports Magpie 0.2.74's waits. A request is
retried up to `TRAE_ASK_TRIES` (default 3) times when the fetch throws before
headers, when the first event stays silent, or when the gateway answers
502/503/504. Retries reuse the same body and session id, wait 400 ms then
1200 ms plus jitter, and honor caller cancellation. Only a stream that wrote
no event before going quiet is retried; a stream that started and then went
idle is never replayed.

Header wait and the first body byte wait are bounded by `TRAE_STREAM_HEAD_MS`
(default 300 s); bytes after the first are bounded by `TRAE_STREAM_IDLE_MS`
(default 120 s). Zero disables either wait. A silent stream raises a 504
`TraeQuietError` that says whether no answer started or the answer stopped,
and `traeTimedStream` cancels the reader when a deadline fires or a consumer
stops early so the upstream connection is released.

## Alternatives considered

**Retry after partial output.** Rejected: replaying a stream that already
emitted text or tool calls can duplicate content and side effects.

**Use one total-duration limit.** Rejected: long valid reasoning/tool turns
would be cut even while bytes keep arriving; the idle deadline bounds silence
instead.

**Keep waiting for the upstream to close.** Rejected: that is the unbounded
hang this change removes.

## Consequences

A stalled upstream now fails with a retryable 504 after the configured wait,
and gateway/header/head failures can be absorbed by retries before dispatch
failover. The environment overrides use the project's `TRAE_` prefix rather
than Magpie's `MAGPIE_TRAE_` names.

## Verification

- `tests/trae-global.test.ts::retries a gateway 502 and succeeds`
- `tests/trae-global.test.ts::retries a silent first event and succeeds`
- `tests/trae-global.test.ts::stops an idle stream with 504 without replaying it`

Proved: with the new retry/deadline behavior disabled (head and idle waits 0,
one ask attempt), the 502 case threw immediately instead of retrying and both
silent-stream cases timed out at the test's 1 s limit. The red run is saved in
`.agents/notes-evidence/trae-cn-transport-red.log`; with the behavior restored
the focused suites pass.
