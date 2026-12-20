# Agent Note: OMP Pass routes each model on its own protocol

Status: implemented

## Problem

OMP Pass (Stencil Cloud, the subscription oh-my-pi signs in to) serves every
model on the protocol its vendor family uses: `openai/…` on OpenAI Responses,
`anthropic/…` on Anthropic Messages, everything else on Chat Completions. A
single connection therefore carries models of three different protocols, so the
protocol cannot be a property of the connection the way it is for every other
native provider here.

Two more shapes do not fit the usual provider contract: the upstream refuses a
model with `403 grant_client_restricted` when the sign-in is not entitled to it
(a model refusal, not an account failure), and the callback port is shared with
the OAuth module that reads it while the provider modules initialize.

## Decision

The vendor prefix of the model id picks the protocol
(`ompPassWireOf` in `src/services/protocols/omp-pass-native.ts`). The model
mapping declares exactly one endpoint, so the router sends the request on that
wire and the shared IR layer translates a client asking on another one.

`grant_client_restricted` is rewritten into a model refusal
(`model_not_available`) instead of a generic 403, so the router picks another
model or account rather than resting the account.

The callback port lives in `src/services/providers/callbacks/omp-pass.ts` and
the OAuth module imports it from there. The other way round reads a constant
before the OAuth module finished evaluating it and throws a TDZ error during
provider initialization.

The model roster is the upstream's, not ours. Cloud answers
`GET /v1/models` with the rows the account may use and marks each row's
`poolTier` (`free` or `included`). The seed catalog therefore holds only the
free default model (`meta/muse-glimmer-1.5`, omp's own `pricing-status "free"`
row), and the live roster replaces it after sign-in. Seeding every model would
list paid rows an account without a pass cannot use, and those rows fail with
`403 grant_client_restricted` when requested.

The module declares its own `discoverModels`. The OAuth runtime reads the
module's discovery, and falls back to the seed catalog when the module does
not declare one — and the seed knows no pool, so the account's models would
carry no tier and the free slice could not be told from the paid one.

An account without a pass answers the usage endpoint with `plan.status:
"none"` and no windows at all. The free pool is metered separately upstream:
a real request to a free model on such an account succeeds (verified against
Cloud), so the pass allowance must never restrain it.

The two pools are therefore kept apart in the allowance. The pass windows are
scoped to the paid models, and the free models get their own unlimited window
scoped to them. A depleted pass holds back the paid models and never the free
ones, and a free-only account reads as `known`/`available` instead of being
marked exhausted and taken out of routing.

## Alternatives considered

Serving every model on Chat Completions would break the Anthropic and OpenAI
families: Cloud routes them by family, and the vendor prefix is the only thing
that says which. Declaring all three endpoints per model would let the router
pick a wire the upstream does not serve.

Refusing the restricted model with the upstream's own 403 would cool down the
account for a model it may serve perfectly well on the next request.

## Consequences

The protocol of an OMP Pass request is decided by the model, not the
connection. A model the sign-in cannot use is refused as a model. The
callback port has one owner, and the OAuth module depends on the callback
module rather than the other way round.

## Verification

- `tests/omp-pass.test.ts::OMP Pass model families > the vendor prefix picks the protocol`
- `tests/omp-pass.test.ts::OMP Pass requests > an anthropic model goes to messages and names the session twice`
- `tests/omp-pass.test.ts::OMP Pass requests > a restricted model is refused as a model, not as the account`
- `tests/omp-pass.test.ts::OMP Pass sign-in > the callback config and the OAuth module agree on the port`
- `tests/omp-pass.test.ts::OMP Pass model families > the fallback catalog holds only the free default model, like omp's seed list`
- `tests/omp-pass.test.ts::OMP Pass model families > the roster's pool tier marks free rows apart from paid ones`
- `tests/omp-pass.test.ts::OMP Pass allowance > an account without a pass keeps its free models usable`
- `tests/omp-pass.test.ts::OMP Pass allowance > the pass allowance does not restrain a free model`
- `tests/omp-pass.test.ts::OMP Pass allowance > a free-only account reads as available`
- `tests/omp-pass.test.ts::OMP Pass sign-in > the module discovers the upstream roster, not the seed catalog`

Proved: the authorization request was sent to the real `auth.stencil.so` and
answered with a redirect to its consent page, so the public client id, the
PKCE challenge and the redirect URI are all accepted upstream. A signed-in
free-only account was read from the live Cloud: its roster holds one row
(`meta/muse-glimmer-1.5`, `poolTier: free`) and its usage answers
`plan.status: "none"` with no windows. A real chat completion to that free
model on that account returned 200 with an answer, so the pass windows do not
govern it.
