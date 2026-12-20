# Agent Note: Continue one unfinished SWE tool turn

Status: implemented

## Problem

Devin sometimes returns STOP_PATTERN and a clean EOS immediately after SWE announces the next action. Those same signals normally end a complete answer. Retrying after forwarding the terminal event would give the client two answers or duplicate a tool call.

## Decision

`src/services/windsurf/swe-continuation.ts` only plans a follow-up after a tool result, with automatic tools, a short unfinished action announcement and known remaining output budget. Keep explicit stops, filters, length limits and already emitted tool calls terminal. An automatic follow-up conveys no user approval.

`src/services/windsurf/create-chat-completions.ts` streams the initial deltas but defers the terminal chunk. A second upstream turn uses the original account and cancellation deadline, a new turn ordinal, and the remaining output budget. It can only finish, never initiate a third turn. Sum reported usage across turns rather than merging them as snapshots. Cache pings receive no continuation state.

## Alternatives considered

Retrying every short STOP_PATTERN would continue legitimate final answers. Forcing a tool call could turn a request for clarification into an action. Keep tool selection automatic and let the second turn finish with text.

## Consequences

A match can cost one extra generation and include another prompt read. The heuristic deliberately misses ambiguous endings. The proxy never executes the tool itself. The tests simulate Devin frames, not live model reliability.

## Verification

- `tests/windsurf-responses-translation.test.ts::SWE WebSocket continues a custom tool turn without duplicating calls`
- `tests/windsurf-responses-translation.test.ts::SWE resumes an unfinished tool turn once through Responses`
- `tests/windsurf-responses-translation.test.ts::SWE continuation bounds`
