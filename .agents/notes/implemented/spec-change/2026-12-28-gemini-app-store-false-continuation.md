# Agent Note: Gemini App store:false keeps the ephemeral continuation cursor

Status: implemented

## Problem

copilot-api's Gemini App prefix reuse skipped both continuation lookup and
storage for requests carrying `store: false`, matching gemini-app2api before
v1.21.0. Upstream now treats `store: false` as declining only OpenAI-style
stored responses, which this gateway never offers; the RAM-only continuation
cursor still applies and `store` is not part of the prefix key. Skipping the
cursor on `store: false` forced a full prompt replay and lost the account
preference for a conversation whenever a client sent `store: false`.

## Decision

`planGeminiAppPrefix` no longer returns early for `payload.store === false`,
and the `disableContinuation` execution-context flag (set only by
`store: false` in `buildExecutionContext`, read only by Gemini App) is
removed. A `store: false` request can seed the ephemeral cursor, continue a
head seeded with any `store` value, and be continued by a later request that
omits `store`. Nothing is persisted; the cursor stays in RAM and bounded.

## Alternatives considered

**Keep `store: false` as an opt-out.** That made clients that send
`store: false` (the default for OpenAI Chat Completions) replay the whole
prompt every turn and lose continuation account affinity, diverging from
gemini-app2api v1.21.0.

**Reject `store: true` with `UNSUPPORTED_STORE` as upstream does.** Out of
scope for this change: copilot-api ignores `store` across providers and does
not enforce OpenAI stored-response semantics.

## Consequences

Requests with `store: false` reuse Gemini App continuation handles like
requests without `store`, including cached-token accounting and admission
preference for the account holding the head. No response state is stored for
them beyond the existing bounded RAM cursor.

## Verification

- `tests/gemini-app.test.ts::store opt-out keeps the ephemeral cursor and owner quotas apply separately from session isolation`
- `tests/gemini-app.test.ts::Chat admission prefers a live continuation only for its caller, session and eligible account`

Proved: Restoring the `payload.store === false` early return failed both
tests (see `.agents/notes-evidence/2026-12-28-gemini-app-store-false-continuation.txt`),
then the fix was restored.
