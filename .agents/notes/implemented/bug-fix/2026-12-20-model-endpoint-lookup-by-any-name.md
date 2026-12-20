# Agent Note: A model is looked up by every name it answers to

Status: implemented

## Problem

The endpoint lookup matched a connection's model mapping by its public id
only. A client that asks for a model by a different name lost the mapping, and
the lookup fell through to the global catalog — which may list the model on a
wire this connection does not serve it on.

OMP Pass's models carry a vendor prefix in their public id
(`meta/muse-glimmer-1.5`) while the client sends the bare model
(`muse-glimmer-1.5`). The lookup missed, the global catalog answered, and the
request went out on `/v1/responses` for a model the connection serves only on
Chat Completions. The upstream refused it with "previous_response_id and
conversation are not supported; send the full conversation in input" — a 400
on a WebSocket turn that continued an existing conversation, while a new
conversation on the same model worked.

## Decision

`src/lib/route-target/model-support.ts` finds the mapping in two passes: first
`matchesConnectionModel` — the same matcher `buildRouteTargets` uses, covering
public id, `aliases`, `hiddenAliases`, and (for account-managed connections)
the prefix alias set — then a canonicalized fallback on `publicId`,
`upstreamId`, and the bare name of a vendor-prefixed public id. Disabled
mappings (`enabled: false`) are filtered out before matching, mirroring
`buildRouteTargets`: a disabled model's declared endpoints answer `[]`, not
even the `["chat"]` default an empty `endpoints` array would produce.

`connectionModelEndpoints` then trusts the mapping completely: its declared
`endpoints` (empty meaning chat) are returned as-is, with no `native_responses`
merge on top. Only an unloaded catalog (`connection.models` undefined/null)
consults the global `state.models` catalog and the OAuth `native_responses`
feature; a loaded catalog that lacks the model answers `[]` — it does not
inherit the global catalog's wires.

OMP Pass also stops declaring the connection-level `native_responses`
feature. That flag says every model of the provider is served on Responses, and
it is true for Codex, xAI and Copilot — but an OMP Pass connection carries one
model per vendor family, each on its own wire, so the flag cannot answer for
it.

## Alternatives considered

**Add a per-model native-responses declaration.** The mapping already carries
the endpoints it is served on; the flag only ever needed to cover providers
whose models do not declare endpoints per model.

**Normalize the client's model name at the route.** The name is the client's
business; the lookup is where the question "which mapping is this" is asked.

## Consequences

A model asked for by any of the names it answers to keeps its own endpoints —
including names declared in `aliases`/`hiddenAliases` and the account-managed
prefix aliases. A model the connection does not have stays unknown rather
than inheriting the global catalog's wires, and a provider-level
`native_responses` flag can no longer widen a model's declared endpoints.

## Verification

- `tests/model-endpoint-lookup.test.ts` — a vendor-prefixed model answers to
  its bare name, each family keeps its own endpoint, an absent model stays
  unknown, an upstream id that differs from the public id is found, aliases
  and hidden aliases resolve, a disabled model is ignored, a loaded catalog
  does not fall through to the global catalog, and `native_responses` does
  not override declared endpoints.

Proved: a WebSocket turn against the live Cloud reproduced the failure before
the fix — the first turn answered, the second turn (same model, carrying
`previous_response_id` and `conversation`) was refused by the upstream with
"previous_response_id and conversation are not supported". The HTTP route on
the same model succeeded, because it reached the upstream through the
translated chat wire.
