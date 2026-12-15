# Agent Note: Gemini App requires model completion and a clean stream

Status: implemented

## Problem

HTTP 200 and a conversation handle can precede a truncated answer. Treating
iterator EOF as success let the next request continue from that partial answer.

## Decision

Check framing and stream termination in the shared gRPC transport. Require
field 9 and nonblank output only for ProcessQuery. Drain past field 9 for late
errors and handles before running the callback that saves the next head.
Completion belongs to the last text snapshot. Reject changed identities and
rewrites because emitted text cannot be replaced. A progress timeout is not EOF.
Check field 31 before testing conversation identity: a budget refusal can be
the only frame and must not trigger a second generation with the full prompt.

## Alternatives considered

Stopping on field 9 alone would miss gRPC errors in trailers and handles sent
after the final text. Waiting for EOF alone cannot detect an incomplete model turn.

## Consequences

Partial text already delivered cannot be withdrawn, but neither streaming nor
aggregated callers get a successful finish. GetUsageInfo needs no model flag.

## Verification

- `tests/gemini-app.test.ts` covers partial streaming and aggregated replies,
  late errors, incomplete frames and downgrades before conversation confirmation.
- `tests/gemini-app-transport.test.ts` covers deadlines and fragmented packets.
- `tests/gemini-app-output.test.ts` checks output before saving a continuation.

Proved: Five offline regressions failed before the fix. See `.agents/notes-evidence/2026-12-15-gemini-app-completion.txt`.
