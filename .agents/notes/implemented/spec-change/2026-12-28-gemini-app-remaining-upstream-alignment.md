# Agent Note: Gemini App aligns the remaining gemini-app2api v1.21.0 request and frame contract

Status: implemented

## Problem

After the v1.16.1→v1.21.0 sync and tool hardening, the Chat-only Gemini App
adapter still differed from gemini-app2api on the request contract and native
reply validation: `store: true` was silently accepted, `thinking_level` and
conflicting thinking hints were not validated, structured output used Ajv
instead of the bounded upstream schema subset, tool declarations kept schema
annotations, native tool reports/operations and refusal frames were ignored,
terms preconditions only surfaced a generic gRPC error, request gzip was
missing, quota rows kept upstream order, and attachment/upload bounds were
incomplete.

## Decision

- Reject `store: true` with `400 UNSUPPORTED_STORE` (`param: "store"`);
  `store: false` still uses the ephemeral RAM continuation cursor.
- Support `thinking_level` (0/1/2/4), reject level 3 with `422
  NATIVE_DEEP_THINK_UNSUPPORTED`, reject conflicting or unknown effort values
  with `400`, and keep Auto ignoring caller thinking hints.
- Validate Chat `response_format` against the bounded output JSON Schema
  subset (strip annotations, reject unsupported keywords with `400
  UNSUPPORTED_OUTPUT_SCHEMA`, validate the final JSON with bounded JSON and
  return `502 INVALID_STRUCTURED_OUTPUT_JSON` /
  `STRUCTURED_OUTPUT_SCHEMA_MISMATCH`). `{type:"text"}` behaves like no
  response format and may continue.
- Strip JSON Schema annotations from prompt tool declarations (and from the
  continuation policy hash). Cap attachments at 256 files and 256 MB decoded;
  upload at concurrency 8 with a token-fingerprinted blob cache key.
- Harden native frames: reject duplicate/wrong-wire scalar fields, invalid
  UTF-8, and ambiguous model/response fields with `502 INVALID_NATIVE_RESPONSE`;
  reject field-7 tool operations with `502 UNSUPPORTED_NATIVE_TOOL_EVENT`;
  tolerate only typed read-only `google` grounding status reports with zero
  mutations and reject other tool invocations, mutations, unverified reports
  and over-limit/invalid reports with `502 UNSUPPORTED_NATIVE_TOOL_REPORT`
  (`unexpected_tool` / `unverified_report` / `report_limit` /
  `invalid_report`); fail refusal frames (13/17) with `422
  NATIVE_RESPONSE_REFUSED`, structured/thought-only empty turns with
  `422 NATIVE_OUTPUT_NOT_TEXT` / `502 EMPTY_NATIVE_RESPONSE`, and the async
  Deep Think placeholder with `422 NATIVE_ASYNC_RESPONSE_UNSUPPORTED`.
- Map gRPC 9 / Terms-of-Service messages to `502 NATIVE_PRECONDITION_REQUIRED`
  with an explicit instruction to accept Gemini's Terms in the Gemini App.
  (Auto-accepting Google terms remains deliberately unsupported: it needs
  explicit consent.)
- Add opt-in outbound gRPC gzip (`GEMINI_REQUEST_GZIP=1`, frames >= 1 KiB,
  `grpc-encoding: gzip`) and compressed-frame decoding, and sort quota rows
  deterministically (Current usage, Weekly limit, then original order).

## Alternatives considered

**Port automatic recovery / request resumption / thought streaming.**
Upstream keeps automatic recovery off by default (`GATEWAY_AUTOMATIC_RECOVERY=1`)
and thought streaming off by default; copilot-api keeps its host failover and
IR reasoning pipeline instead. Native media/MCP/admin/multi-account gateway
features remain out of scope for the same architectural reason.

**Auto-accept Google Terms during login or a request.** That would accept a
legal agreement on the user's behalf; only the actionable error hint is added.

**Keep Ajv for structured output.** The bounded upstream subset rejects
unsupported assertion keywords up front and never executes caller regexes or
loads remote refs, which the existing tool validator already implements.

## Consequences

Invalid Gemini App requests fail fast with OpenAI-style `error.code` values
before any upstream turn. Native tool attempts and refusals no longer pass
through as generic empty replies or text. Requests can opt into gzip without
changing defaults. Uploads are scoped to the current token and bounded by
attachment count/bytes. Upstream-only features that copilot-api replaces at
the host layer (native search/YouTube, media generation, MCP, admin, automatic
recovery, thought streaming) remain intentionally unported.

## Verification

- `tests/gemini-app.test.ts::validates thinking settings and rejects unsupported request fields`
- `tests/gemini-app.test.ts::rejects native tool operations and classifies status reports`
- `tests/gemini-app.test.ts::rejects ambiguous fields and refusal frames`
- `tests/gemini-app.test.ts::distinguishes non-text, thought-only and deep-think placeholder replies`
- `tests/gemini-app.test.ts::a gRPC precondition maps to an actionable terms hint`
- `tests/gemini-app.test.ts::opt-in request gzip compresses large frames and the reader accepts them`
- `tests/gemini-app.test.ts::strips schema annotations from prompt tools and caps attachments`
- `tests/gemini-app-transport.test.ts::native tool operations fail with their protocol code`

Proved: Temporarily disabling the `store: true` rejection, field-7 tool
operation rejection and thinking-level 3 rejection failed the corresponding
tests (see
`.agents/notes-evidence/2026-12-28-gemini-app-remaining-alignment.txt`), then
the guards were restored.
