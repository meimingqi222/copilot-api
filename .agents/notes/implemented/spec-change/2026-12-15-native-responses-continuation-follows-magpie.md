# Agent Note: Native Responses continuation follows Magpie

Status: implemented

## Problem

The passthrough mode forwarded `previous_response_id` untouched. A continuation
that landed on another account or key of the same upstream, or on a relay that
drops the id (DeepSeek's Responses API answers 200 without the conversation),
returned an answer built from the new input alone, or a 400 the client could not
recover from. History was also keyed by connection, so a failover turn could
never find it.

## Decision

Record every answered turn's whole conversation under the response id the
client saw, scoped to the caller (`native:<scope>`), with the account and
credential that answered it and whether that upstream keeps responses.
`src/services/protocols/openai-responses-continuation.ts` decides, and the
adapter only sends:

- OpenAI's API, Azure OpenAI and a relay whose deltas have not lapsed get the
  client's delta after the same id, but only from the account that answered
  the named response.
- Any other account, or a relay that lapsed, gets the conversation whole
  without the id; earlier items made elsewhere drop the ids only their maker
  can resolve, and a reasoning item without `encrypted_content` is dropped.
- A delta refused with a `previous_response` 400/404/422, or a relay reply that
  does not name the response it followed, is sent again whole once; the relay
  then goes whole for 24 hours.
- A miss still returns `previous_response_not_found`. Over HTTP `store: false`
  keeps nothing; a WebSocket turn is kept whatever `store` says (Codex sends
  `store: false` on every socket request, as Magpie's `responses_ws.go`
  notes), scoped `:ws:<execution session>` so only that socket resolves it.
  `create-responses.ts` must pass the socket and session ids into the
  translated branch's ctx, or the socket turn is dropped again.
- A translated turn whose Chat upstream names no response is minted
  `resp_<uuid>` instead of a shared `resp_unknown`, so each turn's id resolves
  only to itself. Without it every translated turn shared one id and no
  continuation ever hit.

## Alternatives considered

**Trust a relay's 200.** Rejected: DeepSeek's Responses API drops the id and
answers from the new input alone, which silently loses the conversation.

**Send the delta to any account.** Rejected: a response id resolves only where
it was made; another resource answers 400 or nothing.

**Key history by connection.** Rejected: failover to a second account would
lose every continuation, which is the failure this fixes.

## Consequences

History is shared within one caller across accounts of any Responses upstream,
so a failover turn keeps its context. That deliberately reverses "other
connections cannot borrow a cached transcript" from
`2026-11-12-responses-cache-miss-requires-replay.md`; the miss still rejects.
The store is bounded (256 MiB, six hours), so a long idle gap still ends with a
replay request.

## Verification

- `tests/openai-responses-strip-previous.test.ts::OpenAI gets the delta; another account gets the whole conversation`
- `tests/openai-responses-strip-previous.test.ts::a refused delta is sent again whole`
- `tests/openai-responses-strip-previous.test.ts::a relay that does not echo the id is sent whole, then whole for a day`
- `tests/openai-responses-strip-previous.test.ts::a relay that echoes the id keeps getting deltas`
- `tests/ir-responses.test.ts::a translated turn whose upstream names no response still gets its own id and continues`
- `tests/ir-responses.test.ts::a streamed translation mints its id when the upstream names none`
- `tests/ir-responses.test.ts::a socket keeps its turns despite store false, scoped to that socket`
- `tests/windsurf-responses-translation.test.ts::a socket continues a store:false turn by previous_response_id`

Proved: With the adapter change stashed, 3 of the 4 failed; the echoing-relay
case passes without it because passthrough already forwards the id. Both
socket tests fail with the `wire-pairs.ts`/`create-responses.ts` change
stashed.
