# Agent Note: Fireworks Nexus discovers models from /models and probes them

Status: implemented

## Problem

`fireworksNexusModels()` hardcoded a single `auto` mapping because an older
comment claimed Pro/Team plans refuse every model but `auto`. The upstream
`GET /inference/v1/models` endpoint actually lists the whole Fireworks catalog,
and most base models and non-spot routers work with the same `fw_` key. The
catalog is also not a promise: spot routers answer `403 permission_denied` and
some listed base models answer `404 NOT_FOUND`, while `EMBEDDING_MODEL` rows
set `supports_chat: true` even though this adapter has no embeddings wire.

## Decision

`fireworks-nexus-native` discovers models from `GET {baseUrl}/models` with the
connection's Bearer key and proxy. It skips `EMBEDDING_MODEL` rows and
`supports_chat: false`, then sends every remaining candidate a
`max_tokens: 1` chat probe (concurrency 16, 8 s per probe). Only explicit
`401`/`403`/`404` verdicts drop a model; `429`/5xx/timeouts stay listed because
they are transient upstream state, not model availability. Empty catalogs or
all-rejected probes fall back to the `auto` mapping.

Public IDs strip `accounts/fireworks/models/` and `accounts/fireworks/routers/`
so clients see `kimi-k3` / `glm-5p3-fast`; `upstreamId` keeps the full resource
name, and colliding short names fall back to the full ID. `context_length` and
`supports_image_input` become `contextWindow` / `inputModalities` /
`supportsVision` metadata. Every mapping advertises all three wires
(`chat`, `responses`, `messages`), which the live catalog verified for
non-auto models.

## Alternatives considered

**Trust `/models` without probing.** 25 of 56 chat entries on the real account
were unusable (23 × 403 spot routers, 2 × 404 models), so the picker would
offer models that always fail.

**Filter by name pattern (`-spot`, `gpt-oss-*`).** Patterns drift as Fireworks
publishes or retires models; the probe measures the same thing the user cares
about and costs about 4–6 s once per discovery.

**Drop a model on any non-2xx probe.** A transient 429/5xx/timeout would remove
a working model from discovery until the next refresh; only explicit
permission/not-found rejections are treated as unavailable.

## Consequences

Discovery now makes ~1 + N tiny chat requests per refresh (N = catalog chat
models), so it fits the admin refresh path but is heavier than a plain list
call. Existing connections in `merge` mode keep their current models and append
newly discovered ones disabled, per the shared discovery merge rules.

## Verification

- `tests/fireworks-nexus-provider.test.ts::discovers /models and drops models the key cannot call`
- `tests/fireworks-nexus-provider.test.ts::module discovery delegates with the connection credential`

Proved: with the previous adapter/module restored, both tests failed (`auto`
instead of `kimi-k3`, missing discovered mappings); the red run is saved in
`.agents/notes-evidence/nexus-model-discovery-probe-red.log`. Live check
against the `ccs` Nexus connection returned 29 usable models in 5.6 s.
