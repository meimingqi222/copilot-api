# Agent Note: Warm idle quota windows without replaying billed requests

Status: implemented

## Problem

Clock slots and a 99% remaining threshold cannot distinguish a newly started
window from an idle one. Local traffic also misses usage through other clients.
Forced quota reads used to repeat every 30 seconds after a 429.

## Decision

`src/lib/quota/warmup.ts` checks every five minutes and when a configured local
time passes. Give a due start one hour of priority. Otherwise reserve the next
start if a new five-hour window would overlap it. `src/lib/quota/warmup-targets.ts`
checks the matching pool's fresh upstream data. Accept an expired reset, an
explicit idle Claude window, or zero usage with approximately a full span left.

Persist the attempt before sending `hi`. Suppress further attempts for five
hours even after a timeout, restart, UTC midnight or a moving idle reset. Never
replay the same expired reset. A confirmed pre-send cancellation is exempt.
`src/lib/quota/refresh.ts` backs off failed reads per connection for 1, 2, 4,
8, then 15 minutes, including forced reads.

## Alternatives considered

Sending shortly before reset spends the old window without starting the next
one. Using the reset timestamp alone can replay a request when an idle estimate
moves, and using the UTC date alone misses later windows on the same day.

## Consequences

An active window can delay or skip a configured start. The scheduler prefers a
missed warmup to duplicating a potentially billed request. Quota read backoff
is process-local and independent of the durable inference attempt.

## Verification

- `tests/account-warmup.test.ts::moving resets and UTC midnight cannot replay a warmup`
- `tests/account-warmup.test.ts::a daily start interrupts the five-minute check`
- `tests/account-warmup.test.ts::fresh external use and malformed resets block warming`
- `tests/account-warmup.test.ts::each Antigravity pool uses its own reset`
- `tests/quota-refresh.test.ts::a rate-limited read backs off even when the caller forces it`
- `tests/quota-refresh.test.ts::a successful read clears the failure backoff`

Proved: `.agents/notes-evidence/warmup-window-reset-red.log` records the original
clock-based scheduler failing the reset and prompt cases. The moving-reset,
pool isolation, polling and priority tests also failed on the first reset-based version.
