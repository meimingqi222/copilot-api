# Agent Note: Decode TPS drops whole-block bursts by generation window, not a fixed speed cap

Status: implemented

## Problem

The admin performance views treated any post-first-output sample faster than
800 tok/s as a whole-block burst and excluded it from decode TPS. Fireworks
Nexus ultrafast models genuinely stream 1000–2700 tok/s over hundreds of
milliseconds, so 51 of 56 streaming samples were dropped and only the slow
minority remained. The aggregate decode TPS (142) then fell below the
end-to-end TPS (424), even though every request's decode TPS is necessarily at
least its end-to-end TPS.

## Decision

`src/lib/stats/performance-generation.ts` excludes a decode sample only when
its generation window is shorter than 100ms (a whole-block burst has no
measurable decode interval), and keeps a 10,000 tok/s outlier ceiling for
short-window flushes. There is no fixed tok/s ceiling that removes genuine
fast streams. `pages/js/views/performance.js` raises its display/channel
fallback clamp to the same 10,000 tok/s ceiling, and the performance tooltips
state the 100ms window.

## Alternatives considered

**Keep the 800 tok/s ceiling.** Fast providers lose every sample, biasing
decode TPS downward below end-to-end TPS.

**Clamp burst samples to their end-to-end TPS.** This preserves the invariant
but mixes TTFT back into decode speed and understates the provider, which is
why the ceiling replaced the clamp.

**Exclude bursts from end-to-end TPS as well.** End-to-end TPS covers all
streaming requests; dropping fast bursts there changes its coverage and hides
real latency.

## Consequences

Fast streams now count toward decode TPS and the aggregate stays at or above
end-to-end TPS. Short answers whose generation window is under 100ms remain
ineligible for decode TPS, so the decode column can report fewer samples than
the end-to-end column; the sample tooltip shows that coverage.

## Verification

- `tests/admin-performance.test.ts::GET /admin/api/usage/performance keeps fast post-output streams above end-to-end TPS`

Proved: restoring the 800 tok/s ceiling made the test fail (`decodeSamples`
0 instead of 2, `avgDecodeTps` null instead of 2000); reverting kept it green.
Output is saved in `.agents/notes-evidence/decode-tps-burst-filter-red.log`.
