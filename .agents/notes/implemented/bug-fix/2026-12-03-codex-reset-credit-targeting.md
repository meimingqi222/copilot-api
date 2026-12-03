# Agent Note: Codex reset credits are spent by explicit credit_id

Status: implemented

## Problem

`POST /wham/rate-limit-reset-credits/consume` without `credit_id` spends the
backend's pick, which is the oldest grant, not the credit about to expire. On
2026-12-02 the automatic reset on two production accounts spent a credit due
on 12-12 while the one due that day expired unused (confirmed with
`/wham/rate-limit-reset-credits/history`). The admin UI reset button had the
same gap. Separately, credits granted in one batch expire within minutes of
each other, and the one-minute quota tick redeemed one per tick, since the
already-done guard keys on a single credit ID.

## Decision

`resetCodexQuotaForConnection` (`src/lib/quota/codex-reset.ts`) is the only
path that spends a credit, and it chooses the target: the automatic tick
targets the credit expiring within five minutes (and skips ID-less credits);
a manual reset re-reads the credit list and targets the soonest-expiring
credit, falling back to the backend's pick only when the list is unreadable.
`consumeCodexRateLimitResetCredit` (`src/lib/quota/codex.ts`) takes `creditId`
as a required field so a new caller cannot silently omit it. An automatic
reset is skipped when its credit expires within ten minutes of the previous
completed automatic reset (`completedAt` in `codexAutoResetAttempt`).

## Alternatives considered

**Rely on the backend's choice.** That is what broke: grant order and expiry
order differ when credits have different lifetimes.
**Only auto-reset when quota is nearly exhausted.** It would let expiring
credits lapse, defeating the purpose of the feature.

## Consequences

Each reset costs one extra GET for the manual path. Of a batch of credits
expiring together, only the first is redeemed automatically; the rest lapse,
because redeeming them would restore only minutes of usage.

## Verification

- `tests/codex-auto-reset.test.ts` — "background scheduler consumes the
  expiring credit, not an older grant", "manual reset spends the
  soonest-expiring credit, not the oldest grant", and "credits expiring
  together are not spent one per tick". Its mock spends the first listed
  credit when `credit_id` is absent, like the real backend.

Proved: with `credit_id` omitted from the consume call, the scheduler and
manual tests failed (the older grant was spent); with the ten-minute guard
disabled, the batch test redeemed 3 credits instead of 1. Each was reverted.
