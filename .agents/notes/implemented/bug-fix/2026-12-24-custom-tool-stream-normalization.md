# Agent Note: Normalize custom-tool Responses streams at the proxy boundary

Status: implemented

## Problem

Fireworks Nexus streams a custom tool call as a `custom_tool_call` item but
emits `response.function_call_arguments.delta` / `.done` events (carrying a
JSON `{"content":"..."}` envelope) instead of `response.custom_tool_call_input.*`.
Strict clients such as Maka decode the item as custom and reject the function
delta with `Responses input delta has invalid tool kind`. Because
`fireworks-nexus-native` passes the upstream Responses stream through, the
mismatch reached the client unchanged.

Separately, a Chat upstream that truncates a custom tool call at the token
limit leaves the JSON `{"input":"..."}` wrapper unfinished. The Responses
stream encoder had already sent decoded input prefixes, then compared them with
the raw wrapper at `part_end` and threw `Custom tool input changed after being
streamed`, replacing the stream with an error event.

## Decision

`src/services/protocols/responses/normalize-stream.ts` tracks each output
item's tool kind and rewrites function-argument deltas/done for
`custom_tool_call` items into `response.custom_tool_call_input.delta` / `.done`.
The decoded text comes from `CustomToolInputDecoder`, generalized to accept the
wrapper field (`content` or `input`), with a fallback that emits the complete
input at `output_item.done` when no done event arrives. Function calls are
untouched.

`src/services/ir/codecs/responses/stream.ts` reconciles a custom call's final
input with the already-streamed prefix. When the upstream JSON is truncated or
malformed, the streamed prefix becomes the final input and the part's arguments
are replaced with `customToolArguments(finalInput)`, so `custom_tool_call_input.done`,
`output_item.done` and the terminal response all agree.

## Alternatives considered

**Wait for Fireworks to emit the spec event type.** Clients keep failing until
every upstream is fixed; the proxy already normalizes Responses stream ids.

**Drop the custom tool call entirely when arguments are malformed.** The
streamed prefix is useful partial output and dropping it hides the provider
failure from the client.

**Reject the request before dispatch.** The mismatch is a response-stream quirk,
not a request capability gap; other custom-tool upstreams work.

## Consequences

Maka and other strict Responses clients receive one consistent custom-tool
event shape from Fireworks Nexus and other Responses-compatible upstreams.
Truncated custom tool calls finish with the streamed prefix instead of an
`api_error`; the terminal response remains `incomplete`. Native custom-tool
streams and function calls are unchanged.

## Verification

- `tests/normalize-responses-stream.test.ts::rewrites function_call_arguments events for custom_tool_call items`
- `tests/normalize-responses-stream.test.ts::completes custom tool input at output_item.done when no done event arrives`
- `tests/ir-responses.test.ts::truncated custom tool arguments keep the streamed prefix without an error event`

Proved: with the previous normalizer/encoder restored, the custom-delta test saw
raw `response.function_call_arguments.delta` events and the truncated test
received an `error` event. Output is saved in
`.agents/notes-evidence/custom-tool-stream-normalization-red.log`.
