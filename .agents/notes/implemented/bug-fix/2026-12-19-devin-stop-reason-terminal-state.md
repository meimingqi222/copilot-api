# Agent Note: Never report a truncated Devin turn as a normal stop

Status: implemented

## Problem

The Windsurf/Devin stream parser collapsed different upstream `StopReason`
values into a normal `stop`: `1` (`INCOMPLETE`) and `2` (`STOP_PATTERN`) both
became `stop`, `MAX_NEWLINES`/`PARTIAL` fell through the default, and `13`
(`ERROR`) was ignored. Any stream without a field-5 stop reason also defaulted
to `stop`. Separately, the shared Messages stream decoder stamped every
`message_stop` as `status: "completed"` even when `message_delta` reported
`max_tokens`.

On the Responses route (Responses -> Messages -> Devin), a half answer ending
in `：` could therefore be delivered as `response.completed` even though the
upstream had truncated or failed the turn. The client had no signal to continue
or retry.

## Decision

`src/services/windsurf/response-parsers.ts` maps every value of the pinned
`exa.codeium_common_pb.StopReason` enum: `1`/`3`/`5`/`9` -> `length`, `11` ->
`content_filter`, `10` -> tool calls, `2`/`4`/`6`/`7`/`8`/`12` (and `0`) ->
`stop`. Values `13` and out-of-range values are carried raw for the stream
consumer.

`src/services/windsurf/create-chat-completions.ts` throws a
`WindsurfUpstreamError` for `STOP_REASON_ERROR`, unknown stop reasons, and for
any stream that delivered payload deltas without a field-5 stop reason. A clean
EOS trailer proves only that the RPC completed; the model's turn is not complete
without a `StopReason`. Tool-call turns keep `tool_calls` unless a
`length`/`content_filter` stop takes precedence.

`src/services/ir/codecs/messages-chat/stream.ts` sets `message_end.status` to
`incomplete` when the Messages `message_delta` reported `max_tokens`, both with
and without `message_stop`, so the Responses encoder emits
`response.incomplete` instead of `response.completed`.

## Alternatives considered

**Default a missing stop reason to `stop`.** This is the old behavior that let a
partial answer enter the transcript as a completed turn; the reference decoder
treats clean EOF without a stop reason as truncation.

**Also throw when the EOS trailer is missing.** Left as a warning: the observed
premature stops had `sawEos: true`, and a stop reason is the authoritative
completion signal. Missing EOS plus payload and no stop reason already throws.

**Map `STOP_REASON_ERROR` to `content_filter` or `length`.** Neither describes
a server error. Throwing lets the Responses stream produce `response.failed`
(or an error event) rather than a completed or merely incomplete answer.

## Consequences

Truncated/partial/error turns surface as `response.incomplete` or an error
terminal instead of `response.completed`; Chat clients see
`finish_reason: "length"` or an error. Payload streams must carry a stop reason,
so synthetic fixtures now include one. Empty streams with no payload and no stop
reason still complete as an empty stop. Missing EOS without payload still only
logs a warning.

## Verification

- `tests/windsurf-usage-parser.test.ts::maps every StopReason enum value without hiding truncation or errors`
- `tests/windsurf-collect-parity.test.ts::maps INCOMPLETE and PARTIAL stop reasons to length`
- `tests/windsurf-collect-parity.test.ts::rejects a payload stream without a stop reason`
- `tests/windsurf-collect-parity.test.ts::rejects STOP_REASON_ERROR instead of completing`
- `tests/windsurf-responses-translation.test.ts::Responses reports an INCOMPLETE stop reason as incomplete instead of completed`
- `tests/windsurf-responses-translation.test.ts::Responses fails a payload stream that ends without a stop reason`
- `.agents/notes-evidence/devin-stop-reason-red.log`

Proved: The same tests ran against the unchanged sources in
`.agents/notes-evidence/devin-stop-reason-red.log`: 15 failed, including
`INCOMPLETE` reporting `stop`/`response.completed`, a payload stream with no
stop reason completing normally, `STOP_REASON_ERROR` completing normally, and
the native Messages effort/reasoning assertions. After the fix the windsurf
and IR suites pass.
