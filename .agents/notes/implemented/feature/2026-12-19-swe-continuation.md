# Agent Note: Continue one unfinished SWE tool turn

Status: implemented

## Problem

Devin sometimes returns STOP_PATTERN and a clean EOS immediately after SWE announces the next action. Those same signals normally end a complete answer. Retrying after forwarding the terminal event would give the client two answers or duplicate a tool call.

## Decision

`src/services/windsurf/swe-continuation.ts` gates continuation behind `WINDSURF_SWE_CONTINUATION` (default enabled) and only plans a follow-up after a tool result, with automatic tools, a short unfinished action announcement (up to 4 non-empty lines, excluding code fences and lists, still ending with a colon) and known remaining output budget. Explicit stops, filters, length limits and already emitted tool calls stay terminal. Only genuine confirmation/approval prompts are blocked, not incidental domain words. An automatic follow-up conveys no user approval, preserves first-turn thinking and signature, and clears `max_completion_tokens` when writing `max_tokens`.

`src/services/windsurf/create-chat-completions.ts` tracks explicit `STOP_PATTERN` presence (`sawStopPattern && !sawOtherStopReason`), defers `thinkingSignatures.rememberReply` until the final turn, streams the initial deltas while deferring the terminal chunk, and records `outcome: "continued"` before creating continuation diagnostics (`continuation: 1`). If the second turn fails before emitting any event and the client did not abort, it falls back cleanly to finishing the first turn with its original metadata and usage. A second upstream turn uses the original account and cancellation deadline, a new turn ordinal, and the remaining output budget. It can only finish, never initiate a third turn. Sum reported usage across turns rather than merging them as snapshots. Cache pings receive no continuation state.

## Alternatives considered

Retrying every short STOP_PATTERN would continue legitimate final answers. Forcing a tool call could turn a request for clarification into an action. Keep tool selection automatic and let the second turn finish with text.

## Consequences

A match can cost one extra generation and include another prompt read. The heuristic deliberately misses ambiguous endings. The proxy never executes the tool itself. The tests simulate Devin frames, not live model reliability.

## Verification

- `tests/windsurf-responses-translation.test.ts::SWE WebSocket continues a custom tool turn without duplicating calls`
- `tests/windsurf-responses-translation.test.ts::SWE resumes an unfinished tool turn once through Responses`
- `tests/windsurf-responses-translation.test.ts::SWE continuation bounds`
- `tests/windsurf-responses-translation.test.ts::SWE continuation falls back to first turn when second turn fails before output`
- `tests/windsurf-responses-translation.test.ts::SWE continuation surfaces error when second turn fails after emitting output`
- `tests/windsurf-responses-translation.test.ts::SWE continuation carries first-turn thinking and signature into the follow-up request`
- `tests/windsurf-responses-translation.test.ts::SWE continuation works through chat completions and messages endpoints`
- `tests/windsurf-responses-translation.test.ts::SWE continuation can be disabled via WINDSURF_SWE_CONTINUATION`
