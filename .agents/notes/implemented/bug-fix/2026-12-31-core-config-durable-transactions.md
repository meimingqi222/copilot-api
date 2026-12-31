# Agent Note: Core config transactions and fail-closed loading

Status: implemented

## Problem

User and guard edits changed memory before their JSON write completed. A failed
write, or concurrent failed writes, left configurations visible until restart
even though disk still held the previous value. Some loaders also converted
corruption into empty/default state, allowing a later save to replace the last
recoverable configuration merely because parsing or validation had failed.

## Decision

Serialize user and guard edits with Repository.mutate() and restore their
snapshots on every failure. Write routing groups before replacing their cache,
and commit SQLite aliases before publishing new memory state. Core JSON files
use failOnCorruption: malformed/unreadable input fails startup and leaves both
the original and .bak untouched. Caches retain recoverable loading.

Do not restore silent default loading or automatic .bak replacement merely to
make boot more forgiving. Valid legacy files may still migrate explicitly.
Runtime-only counters are not rolled back as if they were administrator edits.

## Alternatives considered

**Migrate every setting and credential into one database.** Rejected for this
change: that combines a large credential migration with the reliability fix
without improving the per-file transaction guarantees. Storage locations are
documented in docs/configuration-persistence.md; their contracts are unified.

## Consequences

The durable contract is now:

- A failed admin mutation leaves disk and memory on the previous value.
- Concurrent successful and failed mutations cannot erase another edit.
- A cold restart restores the committed configuration.
- Corrupt core JSON and alias config report their location and do not rewrite
  the original or backup during loading.

## Risks

A corrupt core file now requires manual repair before startup; this is an
intentional availability tradeoff. Operations must still be legitimate schema
migrations, not silent deletion of invalid entries. The data directory remains
single-writer. Independent files are not physically committed as one storage
transaction, but the four core repositories and alias writes share a reentrant
local configuration lock. `src/lib/configuration-transaction.ts` lets a cascade
reuse normal store transaction boundaries without deadlocking itself.

`src/lib/user-deletion.ts` checks the last-enabled-admin invariant inside that
shared lock, commits `deleteProviderConnectionsForOwner` atomically before any
other resource removal, and compensates completed writes in reverse using
whole ordered snapshots. Always await the now-asynchronous alias mutations.
Try every compensation and expose any compensation failure through an
`AggregateError`; repeated writes to a persistently unavailable file cannot be
magically recovered. Revoke sessions and cancel connection refresh/rate-limit
state only after all four stores commit.

In-memory recovery and cold-load recovery are both required. Restoring only a
user name loses model grants/API keys, and owner-only alias reconstruction
changes global ordering.

## Verification

- `tests/users-persistence.test.ts`
- `tests/guard-persistence.test.ts`
- `tests/provider-connections-store.test.ts`
- `tests/routing-groups.test.ts`
- `tests/model-aliases.test.ts`
- `tests/user-deletion-transaction.test.ts`
- `tests/system-config.test.ts`

Proved: the introduced rollback and concurrent-failure tests initially failed with uncommitted user edits remaining in memory; then the transaction queue made them pass. Red-run details: `.agents/notes-evidence/2026-12-31-user-config-transactions-red.txt`.
Green evidence: 396 passed, 1 skipped in bun run test:affected; the focused
129-test configuration pack also passed.

Cross-file proof: the initial cascade red runs showed connections disappearing
when an alias write failed, and aliases disappearing when a routing-group write
failed. Connection-first deletion then exposed the need to register compensation
only after that store's own atomic commit. The focused suite now verifies all
four save failures, successful cleanup, complete cold-load recovery, concurrent
admin protection and `AggregateError` on an injected second connection write
failure, with the original full connection retained in `.bak`.
