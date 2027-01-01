# Agent Note: Subscription providers price models by canonical author quote

Status: implemented

## Problem

After channel-scoped pricing, every account-managed subscription provider
(River, CodeBuddy, Trae, …) was "unmatched": its provider id is not a models.dev
billing channel, so the strict channel lookup failed and the resolver refused
the global fallback. `deepseek-v4.1-flash`, served mostly by River/CodeBuddy,
has shown a zero price since 2026-10-13 even though models.dev lists the model
under its author (`deepseek` → `deepseek-flash`, canonical
`deepseek/deepseek-v4.1-flash-1214`). Two supporting defects made it worse: the
admin pricing hint used disabled connections (a banned `astudio` account
outranked live connections), and compatible connections could not match catalog
providers whose entry omits `api` (Vercel AI Gateway).

## Decision

`canonical_model_id` from models.dev is indexed (`byCanonicalId`,
`canonicalIdsByModel`). Within an explicit billing channel, a candidate can
match the same channel's entry in the same canonical group; differing entries
in one canonical group stay unmatched because SKU variants can share a
canonical id.

A provider hint that is an account-managed ProviderId with no catalog entry
and no `MODELS_DEV_PROVIDER_PRIORITY` mapping is a subscription plan, not a
billing channel: the hint no longer blocks the global lookup, which resolves
the canonical model to its author's quote (the canonical namespace provider)
or, without one, to agreeing channel quotes. Mapped and explicit channels keep
strict scoping and never borrow another channel's quote.

Pricing hints mirror the exposed catalog: only enabled connections with an
enabled credential and enabled, non-hidden models own a public model id;
account-managed connections in priority order first, then other exposed ids.
`connectionPricingProvider` identifies a catalog provider without `api` via a
built-in preset whose id is that catalog provider (Vercel, Groq, OpenAI, …).

## Alternatives considered

**Manual prices for every subscription model.** Most exposed models were
unmatched, so every new model would need manual entry. **Re-enabling arbitrary
global fallback.** Insertion order and disagreeing channels misprice the model;
the canonical author quote is deterministic. **Letting disabled connections
hint.** Banned or paused accounts labelled and priced live models.

## Consequences

Subscription traffic records API-equivalent estimates (DeepSeek official
$0.15/$0.60/$0.003 per 1M for V4.1 Flash), not plan-credit bills. Unknown
compatible endpoints and explicit reseller channels still require manual
pricing. Catalog freshness matters: providers without canonical ids remain
unmatched.

## Verification

- `tests/pricing-channel-safety.test.ts::subscription providers value a model at its canonical author quote`
- `tests/connection-pricing.test.ts::compatible connection prices through a built-in preset when the catalog omits api`
- `tests/models-dev-pricing.test.ts::a disabled higher-priority connection never owns the pricing hint`
