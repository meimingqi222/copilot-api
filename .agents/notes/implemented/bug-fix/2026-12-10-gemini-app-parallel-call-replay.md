# Agent Note: Gemini App continuation tolerates parallel call reordering

Status: implemented

## Problem

Maka's AI SDK runtime retains provider tool call IDs, but concurrently records
the calls and reconstructs the next assistant message in ledger order. The
Gemini App continuation key treated array order in that echoed assistant reply as
identity, so reordering alone caused a full replay. A production request dump
contains a four-call batch with two calls to each tool; the preceding exact SSE
order was not captured. Offline replay isolates the order change.

## Decision

Compare the final assistant reply as an ID-sorted batch when its IDs are unique
and nonempty. Match each call's ID, name and canonical arguments exactly. Keep the
rest of the prefix ordered. In the delta, render each result with the original
zero-based call index from the saved head: Gemini App saw the Markdown tool
fences in provider order, not the order of the client's replayed array. This
follows the `call_index` field used by gemini-app2api's delta renderer.

## Alternatives considered

**Generate deterministic IDs or ignore them.** gemini-app2api also generates
random IDs. Keeping IDs protects the link between calls and results, and changing
their format cannot fix a permutation of the same calls.

## Consequences

An equivalent parallel batch can reuse the head without changing tool result
attribution. Changed, missing, or replaced calls still require a full replay.

## Verification

- `tests/gemini-app.test.ts`, case “reordered parallel calls reuse the head and
  keep their original result indexes”, streams a four-call reply and tests
  reorder, deletion, argument changes, ID replacement, duplicate IDs, result
  attribution, and single-use heads.

Proved: The new test failed before the fix because the reordered request found no head. The captured four-call batch matched for 1 of 24 reply orderings before and 24 of 24 after, with all result indexes matching the seeded order. See `.agents/notes-evidence/2026-12-10-gemini-app-parallel-call-replay.txt`.
