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
client saw, scoped to the caller (`responses:<scope>`), with the account and
credential that answered it and whether that upstream keeps responses. Native
and translated turns share that one scope: a conversation that moves from a
Chat/Messages upstream to a Responses one (or back) still resolves the
previous id, and a record without the current route is replayed whole with
foreign ids stripped. Separate `native:`/`translated:` scopes made every
cross-provider turn answer `previous_response_not_found`.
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
- A local cache miss returns `previous_response_not_found` on stripped
  connections and relays. Official OpenAI/Azure connections with stripping
  disabled retain passthrough on a miss, over HTTP or WebSocket: the upstream
  can resolve a response it stored independently of the proxy.
- A delta the relay refuses is resent whole exactly once and is no longer
  echo-checked as a delta. On an accepted streamed delta, release the upstream
  iterator if the downstream consumer stops before the stream is exhausted.
- Over HTTP `store: false` keeps nothing locally; a WebSocket turn is kept
  whatever `store` says (Codex sends
  `store: false` on every socket request, as Magpie's `responses_ws.go`
  notes). `src/lib/request-scope.ts::continuationScope` builds both native and
  translated cache scopes as `<owner>:ws:<execution session>` when
  `ctx.downstreamWebsocket` is set, and rejects a socket context without an
  execution session id instead of sharing an empty `:ws:` bucket. Both
  `openai-responses-continuation.ts` and `wire-pairs.ts` use it, so
  `store: false` no longer drops a socket turn on a native Responses target
  either, and two sockets of one caller never share a local transcript.
  A native upstream that was told `store: false` is not believed to keep the
  response: the next turn replays the locally kept transcript whole instead of
  sending it a delta by the id.
  `create-responses.ts` must pass the socket and session ids into the
  translated branch's ctx, or the socket turn is dropped again.
- Streaming passthrough records the transcript under the response id the
  client saw: the registry boundary pins `response.id` to the first id seen,
  so `snoopResponsesStreamForTranscript` pins the same id and records even
  when the terminal frame renames or omits it. Keying by the raw terminal id
  would strand the turn and make the next `previous_response_id` a false
  miss (`previous_response_not_found` on stripped connections).
- The proxy's local HTTP and socket caches do not resolve each other's IDs.
  Closing a socket drops its local transcripts
  (`clearStatelessTranscriptsByExecutionId` alongside the codex/xAI transcript
  clear); it cannot delete or isolate responses stored at the upstream.
- Every translated result gets its own proxy-issued `resp_<uuid>`, including
  when the upstream supplies an id. A Chat completion can name a thread or
  repeat a placeholder across replies. Reusing it overwrites earlier branches.
  Keep the same id from creation through the terminal snapshot and cache.
- WebSocket history gets up to 64 MiB per snapshot within the 256 MiB store.
  The HTTP limit of 8 MiB would discard a legal 32 MiB socket input before
  the next tool result. Keep no partial transcript.
- A local miss never redials the upstream. The socket remembers its last
  acknowledged id separately, without content. Losing that baseline returns
  retryable 503 with `previous_response_not_found` so clients can retry in
  full. Unknown ids still get 400. Neither permits dispatching a delta alone.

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
`2026-11-12-responses-cache-miss-requires-replay.md`; strip/relay misses still
require replay. The local store is bounded (256 MiB, six hours); after expiry,
only official upstream passthrough can still resolve a missing ID.

## Verification

- `tests/responses-ws-route.test.ts::WS translated tool turns keep distinct replayable histories`
- `tests/ws-failure.test.ts::a local history miss cannot recover over upstream HTTP`

Before the change three turns with one vendor id yielded one replay key.
The socket test also reproduced a 400 on the first continuation over 8 MiB.

- `tests/openai-responses-strip-previous.test.ts::OpenAI gets the delta; another account gets the whole conversation`
- `tests/openai-responses-strip-previous.test.ts::a refused delta is sent again whole`
- `tests/openai-responses-strip-previous.test.ts::a relay that does not echo the id is sent whole, then whole for a day`
- `tests/openai-responses-strip-previous.test.ts::a relay that echoes the id keeps getting deltas`
- `tests/ir-responses.test.ts::a translated turn whose upstream names no response still gets its own id and continues`
- `tests/ir-responses.test.ts::a streamed translation mints its id when the upstream names none`
- `tests/ir-responses.test.ts::a socket keeps its turns despite store false, scoped to that socket`
- `tests/openai-responses-strip-previous.test.ts::a WebSocket turn keeps store:false and stays scoped to its socket`
- `tests/openai-responses-strip-previous.test.ts::a store:false WebSocket turn replays whole when the vendor was told not to store`
- `tests/openai-responses-strip-previous.test.ts::closing a socket drops its stateless Responses transcripts`
- `tests/openai-responses-strip-previous.test.ts::a relay cache miss rejects instead of passing an id it cannot resolve`
- `tests/openai-responses-strip-previous.test.ts::a relay-refused delta is resent whole exactly once (stream=%s)`
- `tests/windsurf-responses-translation.test.ts::a socket continues a store:false turn by previous_response_id`
- `tests/ir-responses.test.ts::a native Responses turn continues a turn a translated upstream answered`
- `tests/openai-responses-strip-previous.test.ts::an early break cancels an echoing relay's SSE body`
- `tests/ir-responses.test.ts::uses the minted Responses ID for all derived output item IDs`
- `tests/openai-responses-strip-previous.test.ts::A renamed terminal id still records under the id the client saw`
- `tests/openai-responses-strip-previous.test.ts::An omitted terminal id still records under the id the client saw`

The two final regressions failed against the prior code; see
`.agents/notes-evidence/responses-relay-cleanup-and-item-ids-red.log`.
The two pinned-id regressions failed against the terminal-id keying; see
`.agents/notes-evidence/transcript-pinned-id-red.log`.

Proved: With the adapter change stashed, 3 of the 4 failed; the echoing-relay
case passes without it because passthrough already forwards the id. Both
socket tests fail with the `wire-pairs.ts`/`create-responses.ts` change
stashed.
