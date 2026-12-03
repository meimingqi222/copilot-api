# Agent Note: StepCode OAuth and daily activity credits

Status: implemented

## Problem

StepFun's StepCode client signs in with one browser flow that returns two
different credentials: a Step Plan inference API key and a short-lived web
session (`access_token` / `refresh_token` / `device_id` / `app_id`). The plan key
serves chat completions; the web session is what the Dashboard's daily activity
campaign (`GetCreditCampaigns` / `ClaimCreditCampaign`) requires. The proxy had
no StepCode provider, so a StepCode account could not be added and its daily
gifted credits could never be claimed or shown. The verified domestic campaign
card specifies Step Code desktop as the usage platform. Bare Step Plan API
calls for both `step-3.5-flash` and `step-5` returned HTTP 402
`insufficient_credit` with a zero subscription balance and 93.5M usable
campaign credits; neither call changed the grant balance
(`.agents/notes-evidence/2026-12-03-stepfun-campaign-not-plan-credit.txt`).

Static analysis of the StepCode desktop 1.0.2 bundle shows what the bare calls
were missing: the client sends `x-step-client: stepcode-desktop` +
`x-step-client-version` + `x-session-id` on every model request and admits
through `x-stepcode-queue-id` + `GET {api-origin}/stepcode/v1/queue`
(`.agents/notes-evidence/2026-12-03-stepcode-desktop-transport.txt`). That
client identity is what marks a request for the desktop billing domain the
campaign grants fund.

The two regions are separate products with separate hosts and credentials:
`platform.stepfun.com` + `api.stepfun.com/step_plan/v1` (CN) and
`platform.stepfun.ai` + `api.stepfun.ai/step_plan/v1` (global).

## Decision

`src/services/oauth/stepfun.ts` implements the StepCode browser flow: POST
`/api/stdhttp/v1/cli-login/init` with a one-time Bearer poll token, open
`/cli-login-remote?flow_id=…`, then poll `/cli-login/poll/<flow_id>`. The
returned `api_key` is `credential.value` / `credential.context.accessToken`
(the OpenAI-compatible plan key). The returned web session is stored separately
as `credential.context.sessionAccessToken`, `refreshToken`, `deviceId`,
`appId`, and `sessionExpiresAt`; it is lazily refreshed through
`/passport/proto.api.passport.v1.PassportService/RefreshToken` with the
composite `access...refresh` Oasis token. Keeping the session out of the
primary credential is what lets generic OAuth export/import round-trip without
overwriting the plan key.

`stepfun-native` filters `/models` to chat-capable language/router models,
rewrites the base URL from the credential's region (imported accounts can
carry the default CN host), and sends chat requests the way the desktop
client does. `src/services/stepfun/model-request.ts` mirrors the desktop
transport: `x-step-client: stepcode-desktop` + `x-step-client-version` +
`x-session-id` (fresh per call), `x-stepcode-queue-id` per logical request,
and the `/stepcode/v1/queue` wait-then-resend admission loop on
`api.stepfun.com` / `api.stepfun.ai`. User-configured `connection.headers`
still win over the identity defaults.
`src/services/providers/model-catalogs/stepfun.ts` lists the official `step-5`
and the distinct `step-5-preview` in the offline catalog. Live model discovery
stays authoritative when it returns usable models.

`src/services/stepfun/campaign.ts` reads `GetCreditCampaigns` and
`ListMyCreditGrants`, claims `ClaimCreditCampaign` only when
`has_available_activity` is true, and runs an hourly auto-claim round gated by
the `stepfunAutoClaim` system setting (default on). `GET/POST
/admin/api/stepfun/claims/:id[/claim]` expose the same check/claim manually.

Quota keeps the pools the official UI shows separately: `stepfun-activity`
(grants, `priority: true`), `stepfun-subscription` (type-1 buckets) and
`stepfun-topup` (type-2 buckets). Because requests now go out as the desktop
client, *usable* (`usable_now`, unexpired) grants are real routing credit and
take precedence — the official "优先" ordering — while only-pending grants
stay `aside` with `resetsAtMs` at `next_usable_at`. Without usable activity
credit, subscription/top-up fall back to the earliest-expiring non-empty
pool, and a grants-only account reports `not-included`.

## Alternatives considered

**Store the web session in `context.accessToken`.** The generic OAuth contract
already uses `accessToken` for the primary credential; export then conflates the
session with the plan key and imports break. A separate `sessionAccessToken`
keeps both intact.

**Treat campaign credits as non-routable display credit.** An earlier version
of this note did exactly that after bare plan-API calls returned 402 — but the
bare calls lacked the desktop identity, so the 402 only proved the *bare*
transport is refused. With the desktop headers + queue the grants are the
billing domain for `step-5`, so usable grants are routable and `aside` only
covers pending (`usable_now: false`) grants. The exact server-side classifier
and other campaigns' terms remain unestablished; the transport mirror is the
best available proxy.

**Merge subscription, top-up and activity credits into one window.** The
official client shows activity and subscription quotas as separate rows, and
the combined row produced a misleading percentage (for example 5.2% where the
UI shows 47% activity and 0% subscription). One combined routing pool cannot
render that UI, so the windows stay separate and a single active pool keeps
routing correct.

**Treat StepCode as an API-key-only provider.** Login still yields a plan key,
but the daily campaign needs the web session, so the claim and quota surfaces
would stay unavailable.

## Consequences

The plan API key never rotates; the web session can expire, so campaign and
quota reads return an honest unknown/missing-session state until the user signs
in again rather than marking the whole account as an auth error. Auto-claim is
an external write for the user's own account; the setting can turn it off, and
manual claims remain available. Global accounts imported with a stale CN base
URL are corrected at request time by the region in `credential.context.region`.

## Verification

- `tests/oauth-stepfun.test.ts::start posts the profile and opens the region's authorize page`
- `tests/oauth-stepfun.test.ts::poll returns the API key and the dashboard session`
- `tests/oauth-stepfun.test.ts::applying the bundle keeps the API key and the web session apart`
- `tests/oauth-stepfun.test.ts::refreshes the web session with the composite Oasis cookie`
- `tests/oauth-stepfun.test.ts` covers routing the exact `step-5` model when discovery fails in either region.
- `tests/stepfun-campaign.test.ts::preview reads campaigns and grants with the composite session token`
- `tests/stepfun-campaign.test.ts::claim records the grant and schedules the next check`
- `tests/stepfun-campaign.test.ts::maps activity and subscription credits as separate windows`
- `tests/stepfun-campaign.test.ts::usable campaign credits take precedence over a usable subscription`
- `tests/stepfun-campaign.test.ts::usable campaign credits alone make Step Plan available`
- `tests/stepfun-campaign.test.ts::not-yet-usable campaign credits stay aside with their start time`
- `tests/oauth-stepfun.test.ts::waits out the /stepcode/v1/queue admission before resending`
- `tests/oauth-stepfun.test.ts::a closed queue surfaces as an upstream failure`
