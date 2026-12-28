# Agent Note: Gemini App follows gemini-app2api's explicit-mode and Auto wire policy

Status: implemented

## Problem

copilot-api's Gemini App port matched gemini-app2api v1.16.1: it always sent
Robin field 31 (`isTemporaryChat=1`) together with an explicit ModeCategory.
Upstream changed behavior in v1.18.0: temporary chat makes Google resolve every
turn as Auto and ignore the requested mode, so explicit models (neon, carbon,
helium) were downgraded and rejected as a model mismatch. The port also lacked
later wire and behavior updates: field 39 personal-context guard, granted-scope
refresh, non-linear thinking levels, a stable per-account client instance id,
the 15s continuation post-complete grace, configurable prefix-cache limits, and
structural image validation.

## Decision

- Explicit models send ModeCategory (47) and thinking level (48) without field
  31; Auto omits 47/48, sets field 56=1, and keeps temporary chat. Every turn
  sends field 39 (`isPersonalContextDisabled=1`).
- Model catalog is neon/carbon/helium/auto; `gemini-argon`, `gemini-hydrogen`,
  `gemini-helium-low` and `gemini-flash-lite` remain aliases. Neon and Carbon
  are excluded for confirmed Free/Plus accounts; Helium is excluded for Free.
- Thinking levels map none/minimal→0, low→1, medium→4, high/xhigh/max→2; Auto
  sends no thinking level.
- Continuation turns use a 15s post-complete grace for late handles/trailers;
  prefix cache defaults to 128 entries / 8 per owner / 60m idle / 180m max age
  and reads gemini-app2api's env names.
- OAuth stores the concrete granted scopes returned at login and refreshes with
  their intersection with the profile scopes; an empty intersection fails fast.
- One client instance id (field 23) stays stable per account runtime; the
  HTTP/2 transport adds a separate connect timeout, idle-gated keepalive PING,
  and GOAWAY/RST provenance in truncation errors; images are structurally
  validated (PNG/JPEG/WebP/GIF) and trailing vendor metadata is stripped.

## Alternatives considered

**Keep temporary chat for explicit modes.** Upstream now resolves those as Auto
and the adapter rejects the mismatch, so explicit models stop working.

**Port gemini-app2api's full gateway, media and multi-account stack.** Out of
scope: copilot-api keeps its Chat-only adapter, host translation, connection
pool and quota polling.

## Consequences

Explicit model turns now persist in Gemini history and require Gemini Apps
Activity (History) ON, matching upstream; Auto stays history-free. Malformed or
animated PNG/WebP image inputs are rejected locally with 422 instead of being
uploaded.

## Verification

- `tests/gemini-app.test.ts::explicit modes persist, while Auto uses temporary chat and smart selection`
- `tests/gemini-app.test.ts::a turn matches gemini-app2api's encoder byte for byte`
- `tests/gemini-app-transport.test.ts::continuation turns keep a 15s post-complete grace for late handles`

Proved: Restoring field 31 for explicit modes, dropping field 39, and shortening
the continuation grace to 2s failed the wire tests and the grace test as
expected (see `.agents/notes-evidence/2026-12-28-gemini-app-upstream-wire-sync.txt`),
then the changes were restored.
