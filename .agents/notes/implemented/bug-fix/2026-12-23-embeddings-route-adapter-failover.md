# Agent Note: Embeddings route serves every adapter with failover

Status: implemented

## Problem

`/v1/embeddings` rejected any connection that was not account-managed with 501,
even though `openai-compatible` (including the built-in Jina preset) implements
`createEmbeddings`. Endpoint connections with an `embeddings` model therefore
could not call the route at all, and the route skipped `executeWithFailover`,
so an upstream failure never moved to another candidate. The
`openai-responses-compatible` adapter also classified `*embed*` models as
embeddings while lacking a `createEmbeddings` method.

## Decision

`src/services/dispatch/embeddings.ts` runs `executeWithFailover` with
`routeKind: "embeddings"` and calls the selected adapter's `createEmbeddings`
with the resolved upstream model id. Protocols without an embeddings method
throw `LocalPayloadUnsupportedError`, which lets failover try the next
candidate without cooling any credential. The route now calls this dispatcher
after `prepareRequestAdmission` and no longer checks
`isAccountManagedConnection`. `openai-responses-compatible` delegates
`createEmbeddings` to the OpenAI-compatible adapter, matching the embeddings
classification its discovery already exposes.

## Alternatives considered

**Keep the account-managed gate and add a separate embeddings route for
endpoint connections.** The route already uses admission and route targets;
one dispatcher serves both connection kinds and preserves failover behavior.

**Remove the discovered embeddings classification from
`openai-responses-compatible`.** That would hide models the same upstream
serves on `/embeddings`; delegating to the OpenAI-compatible HTTP path keeps
discovery and execution consistent.

## Consequences

Endpoint connections and account-managed connections share the same embeddings
candidate pool and failover path. A connection whose protocol lacks
`createEmbeddings` is skipped when another candidate exists, and returns a
local unsupported error when it is the only candidate.

## Verification

- `tests/embeddings-route.test.ts::embeddings route fails over past a protocol without embeddings`
- `tests/embeddings-route.test.ts::embeddings route serves an endpoint connection instead of returning 501`
- `tests/provider-connections.test.ts::createEmbeddings serves discovered embedding models on the OpenAI wire`

Proved: reinstating the account-managed protocol gate in the route made
`tests/embeddings-route.test.ts::embeddings route serves an endpoint connection instead of returning 501`
fail with 500 instead of 200; the temporary gate was removed and the test
passed. Output is saved in `.agents/notes-evidence/embeddings-route-red.log`.
