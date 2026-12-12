# Agent Note: ZCode gift plans arrive through the marketing feed

Status: implemented

## Problem

Claiming failed for an account whose client showed a claimable
`ZCODE WEEKEND BUILD` card. `GET /api/v1/zcode-plan/billing/preview` — the only
discovery source the claim round used — answered `{"code":0,"msg":""}` with no
`data` at all, so the round saw zero plans and did nothing. Nothing errored:
the round simply reported "no plans", and the quota fetcher then complained
"Start Plan has ended or was never started" because nothing had been granted.

The plan id lived somewhere else entirely. `GET /api/v1/marketing/touch?seq=N`
returns `data.deliveries[]`, where the banner's buttons carry
`{type:"claim_zcode_plan", args:{plan_id}}` and
`banner.background.args.zcode_plan` carries the name and entitlements. Claiming
that plan id through the unchanged `billing/claim` endpoint succeeded
immediately, so only discovery had moved.

## Decision

The claim round reads the plan list from the marketing feed. Plans are collected
by walking the whole `deliveries` payload for anything carrying a `plan_id`
(the banner repeats its plan id in `buttons[]` without details and again in
`background` with the name and entitlements; the richer copy wins), so a
reshuffled banner cannot hide a plan. `billing/preview` is not queried at all:
upstream answers it with an envelope that has no `data`, and the client bundle
no longer calls it either — `getManualClaimPlanPreviews` survives only as a
method definition with no renderer caller, while `getStartPlanPreview` (a
different, client-configs feed) is the one the UI actually calls. Claiming still
goes through `billing/claim` with the captcha header, which the client's
marketing action handler also uses.

## Alternatives considered

**Keep the billing preview as a fallback.** Rejected once the client itself
stopped calling it: the fallback would be a guaranteed-empty request on every
round, guarding against a revert nobody has signalled.

**Drive the marketing campaign's confirm action (`marketing/touch/action`).**
That records the user's UI choice; it does not grant the plan. The grant is
still `billing/claim`.

**Hard-code the plan id pattern (`…-wk`).** Guessing ids would claim whatever
the pattern matches next and hides the real feed.

## Consequences

One request per discovery instead of two, and one less dial the upstream can
turn off. If plans ever reappear in the billing feed, the round will not see
them — the log line to look for is `ZCode claim check failed` (the feed now
throws on a non-OK response instead of silently returning empty).

A feed that answers with an envelope but no `data` is recorded as
`zcodeClaim.lastDrift` and logged as a `sub=zcode` warning, so "the endpoint
moved" stops looking like "this account is ineligible". The marker clears as
soon as a payload comes back. A path-level diff of the client bundle was tried
first and dropped: the client kept the `billing/preview` string long after the
server retired it, so it reported "no drift" straight through this outage.

The marketing call is an impression touch (the same one the app makes when it
shows the card), so it is not free of side effects — but it is idempotent and
does not grant anything. A campaign that returns a plan id the claim endpoint
does not know fails as 1001, which the round already treats as a per-plan error.

`seq` is sent as `0` on every round, not from a module-level counter. The client
treats it as "how many touches this launch has made" (`seq = String(fCe++)`,
`fCe` reset per process), and a proxy that never restarts would climb into the
hundreds over a few weeks. If upstream ever reads `seq` as a delivery cursor or
a frequency cap, that drift is silent: well-formed envelope, empty `deliveries`,
no error — exactly the shape this note exists to make visible. Each round is one
touch, i.e. one client launch, so it starts over at `0`.

`zcodeClaim.lastFeed` records `{ at, deliveries, plans }` from the last pull, so
`deliveries: 0` (nothing delivered: campaign not started, or already claimed)
stays distinguishable from `deliveries: N, plans: 0` (the extractor no longer
recognises the payload). The round logs at info only when plans appear or when a
non-empty feed goes empty; empty-every-hour stays at debug.

The per-account interval is 60 minutes, dropping to 15 inside the campaign
window — Friday 18:00 to Monday 00:00 **Beijing time**, computed from a fixed
+8 offset rather than the host timezone (production runs US/Eastern). The window
comes from the plans themselves: their ids are Friday dates and they went live
around 19:18 / 19:45 CST. It is not made shorter than 15 minutes because
`marketing/touch` answers 429 when probed too fast, and a 429 carrying
`Retry-After` now sets the next attempt from that header instead of the default
backoff — retrying earlier than upstream asked only lengthens the throttle.

Diagnosing the next move does not require reading the bundle by hand:
`bun run zcode:probe` prints each candidate feed's envelope (`data: NO` marks a
retired one), what the claim round would extract, and — with `--asar` — the
plan-related endpoints the installed client still mentions.

## Verification

- `tests/zcode-claim.test.ts::the captured marketing delivery parses into the real plan` (fixture: `tests/fixtures/zcode/marketing-touch-2026-10-30.json`)
- `tests/zcode-claim.test.ts::the plan round reads that delivery over the marketing feed`
- `tests/zcode-claim.test.ts::the marketing feed gets the session JWT and the client fingerprint` (also pins `seq=0` on every call)
- `tests/zcode-claim.test.ts::a delivery without a plan is counted, not mistaken for an empty feed`
- `tests/zcode-claim.test.ts::a 429 keeps the upstream Retry-After instead of the default backoff`
- `tests/zcode-claim.test.ts::thickens the check only inside the Beijing weekend window`
- `tests/zcode-claim.test.ts::a failing feed surfaces the error`
- `tests/zcode-claim.test.ts::a payload-less feed is recorded as drift, not as 'nothing to claim'`
- `tests/zcode-claim.test.ts::carries the drift marker through metadata`
- `tests/zcode-claim.test.ts::a 1005 hold delays the next claim until the upstream recovery time` (also asserts `lastFeed`)

Proved: with `src/services/zcode/claim.ts` at the pre-marketing revision
(`14004a6d`, preview-only discovery), the marketing-feed tests and the
auto-claim round test failed (`3 fail`) while the rest passed — the round saw no
plans. Restored: 18 pass. Red-run output:
`.agents/notes-evidence/2026-10-30-zcode-marketing-feed-red-run.txt`.

Live confirmation with the real captured payload: the parser produced
`zcode-v3-start-plan-1030-wk / ZCODE WEEKEND BUILD / 500,000,000 GLM-5.3-Flash`,
and claiming that id through the admin API returned 200 with the plan `active`
in ZCode's balance response.
