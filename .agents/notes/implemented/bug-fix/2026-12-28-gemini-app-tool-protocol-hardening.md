# Agent Note: Gemini App prompt tools use bounded JSON, schema checks and caller-result suppression

Status: implemented

## Problem

Gemini App has no native function channel; tools are declared in the prompt and
the model emits ```tool_call JSON fences. copilot-api's splitter used JSON.parse
and only checked that a tool name was declared. Duplicate keys silently
overwrote arguments, non-finite numbers and deep or oversized payloads were
accepted, arguments were never checked against the declared JSON Schema,
invalid declarations reached upstream, and a model that echoed a fake
`[Caller tool result]\n{"tool_call_id":...}` block could pass it off as real
tool output.

## Decision

- New `src/services/gemini-app/tool-protocol.ts` ports gemini-app2api's prompt
  protocol hardening: strict bounded JSON (256 KiB, depth 16, 4096 nodes;
  rejects duplicate keys, raw newlines/control characters, invalid
  escapes/surrogates, trailing commas, multiple roots and non-finite numbers),
  tool declaration limits (256 tools / 512 KiB by default; per-tool 4096
  nodes, 256 KiB, depth 16; `GATEWAY_MAX_TOOLS` and
  `GATEWAY_MAX_TOOL_DECLARATION_BYTES` overrides), and a bounded JSON Schema
  subset validator supporting local `$defs`/`definitions` refs,
  `anyOf`/`oneOf`/`allOf`/`not`, `const`/`enum`, lengths, numeric bounds and
  exact `multipleOf`, arrays (`prefixItems`/`items`/`additionalItems`/
  `uniqueItems`) and objects (`required`/`properties`/`additionalProperties`/
  `patternProperties` restricted to `^(.*)$`/`^.*$`). Caller regexes and remote
  refs are never executed or loaded.
- `buildGeminiAppPrompt`, `buildGeminiAppDeltaPrompt` and
  `validatedGeminiAppFragments` compile the policy up front, so invalid
  declarations, limits and `tool_choice` fail with HTTP 400 before the upstream
  turn. Emitted tool calls fail with HTTP 502 for malformed JSON,
  undeclared/malformed calls, more than 32 calls or arguments that do not match
  the declared schema. String-encoded arguments remain accepted.
- The splitter suppresses an unquoted `[Caller tool result]` +
  `{"tool_call_id":` wire block: leading blocks (before any visible content)
  fail 502 as hallucinated; blocks after visible prose or real tool calls are
  suppressed with all trailing text. Detection holds partial prefixes across
  chunks and leaves inline-code and backslash-escaped markers as ordinary text.
- Structured output JSON uses the same bounded parser, so duplicate keys and
  oversized answers are rejected.

## Alternatives considered

**Keep JSON.parse and name-only checks.** Duplicate keys make the model's
intended arguments ambiguous, and accepting a forged caller result lets the
model fabricate tool output to itself; both are cheap to reject locally.

**Port gemini-app2api's full 895-line splitter and tool-error recovery
instructions.** Out of scope for this change: copilot-api keeps its smaller
Markdown splitter and existing behavior, adding only the requested bounded
JSON, schema checks and spoof suppression.

**Validate tool declarations only when the model calls a tool.** Invalid
declarations should fail as a client 400 before spending an upstream turn,
matching upstream's preflight.

## Consequences

Requests with invalid or oversized tool schemas fail with 400; malformed or
schema-mismatched tool calls fail with 502 instead of reaching the client. A
model that emits a simulated caller result is either rejected (leading) or
truncated at the spoof (trailing). String arguments still work. Tool schemas
using arbitrary `patternProperties` patterns are accepted but those patterns
are not enforced, matching upstream.

## Verification

- `tests/gemini-app.test.ts::rejects duplicate keys, raw newlines and other malformed tool JSON`
- `tests/gemini-app.test.ts::checks tool arguments against the declared JSON Schema`
- `tests/gemini-app.test.ts::rejects invalid tool declarations, limits and choices before prompting`
- `tests/gemini-app.test.ts::rejects leading and suppresses trailing simulated caller results`
- `tests/gemini-app-output.test.ts::validates tool declarations and arguments through the output layer`
- `tests/gemini-app-output.test.ts::rejects leading and suppresses trailing simulated caller results`

Proved: Running the hardening cases against HEAD's prompt/output (with only the
new tool-protocol module copied in) failed all 5 representative checks
(duplicate-key JSON accepted, schema-mismatched args accepted, leading spoof
passed through, duplicate-key structured output accepted, invalid tool schema
prompted upstream). See
`.agents/notes-evidence/2026-12-28-gemini-app-tool-protocol-hardening.txt`.
