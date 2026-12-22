# Agent Note: Preserve or reject structured output across wire translations

Status: implemented

## Problem

Messages structured output introduced in the CLI integration populated an unnamed schema in RequestIR. src/services/ir/codecs/responses/request.ts forwarded it with Chat-style nesting under text.format.json_schema. Native Responses expects name and schema directly under text.format. Gemini discarded textFormat without a loss record, allowing a request for JSON to succeed as unrestricted text. Messages also cannot express schema-free json_object mode.

## Decision

Responses encoding reuses the schema normalization in src/services/ir/codecs/messages-chat/text-format.ts, supplying the default name response and preserving caller name, description and strict values, then flattens it into the native Responses format. Decoding consumes that same native shape. src/services/protocols/responses/types.ts declares the required name and schema. src/services/ir/capabilities.ts inspects structured_output, preserves supported formats, and rejects schema-free JSON mode to Messages before dispatch.

Gemini structured output is now implemented natively: `generationConfig.responseMimeType: "application/json"` maps to `json_object` (without a schema) and with `responseSchema`/`responseJsonSchema` maps to `json_schema` in IR, and the reverse writes `responseMimeType` plus `responseSchema` using `jsonSchema.schema ?? jsonSchema`. `WIRE_CAPABILITIES.gemini.structuredOutput` is true, so schema and JSON-object requests are accepted instead of rejected. Messages still rejects schema-free JSON mode; only the generic planner refusal for Gemini was superseded.

Chat → `minimax-native` is a provider-specific bridge ahead of that preflight in `src/services/protocols/wire-pairs.ts`. Hindsight sends `json_object` to MiniMax M3.1 Flash, but the Messages endpoint has no schema-free JSON mode. Append a JSON instruction without replacing caller instructions and validate the assembled final text before exposing a successful response. Invalid output is a 502; tool calls and explicit refusals remain separate from final answers. SSE is emitted only after validation. The generic planner still rejects schema-free Messages conversions without a bridge.

## Alternatives considered

Only filling name leaves invalid Responses nesting. Silently dropping a schema or falling back to a JSON prompt cannot enforce caller output constraints. Passing arbitrary JSON Schema as Gemini's older responseSchema was rejected before the native mapping existed; the current mapping writes the caller's schema to `responseSchema` (and accepts `responseJsonSchema` on decode) only after the target wire contract supports it, so Gemini structured output is no longer misreported as unsupported.

## Consequences

Messages to Responses works with a generated name; named Chat schemas retain metadata. Text-only Gemini translation remains available. Structured output now works for Gemini targets (`responseMimeType` + `responseSchema`); Messages still rejects schema-free `json_object`. Native Gemini passthrough is unaffected.

## Verification

- `tests/ir-structured-output.test.ts::Messages schema becomes a named flat Responses format`
- `tests/ir-structured-output.test.ts::Chat schema metadata survives native Responses encoding and decoding`
- `tests/ir-structured-output.test.ts::Gemini carries schemas as responseMimeType plus responseSchema`
- `tests/ir-structured-output.test.ts::JSON object mode is rejected by wires that cannot carry it`
- `tests/messages-via-responses.test.ts::POST /v1/messages sends a named schema to a responses-only connection`
- `tests/oauth-minimax.test.ts::serves only valid Chat JSON objects`

Proved: Before the fix, the first two codec assertions failed on nested json_schema and missing default name; the unsupported-wire assertions received accepted=true. Output is saved in `.agents/notes-evidence/structured-output-and-settings-red.log`. The codec cases and actual Messages route pass after the fix.

Proved: `bun test tests/oauth-minimax.test.ts -t 'serves only valid Chat JSON objects'` on `ad552adc` with the regression test gave 422 in all three cases; the bridge gives 200 for JSON and SSE responses with an object, and 502 before SSE for an array.
