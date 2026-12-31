# Configuration persistence

The service is a **single-writer local deployment**. Configuration is split by
its ownership and access pattern; there is deliberately no runtime migration
between JSON and SQLite. The shared contract is more important than the file
format: a failed save never appears successful, and corrupt core configuration
never silently becomes defaults.

## What lives where

| Configuration                                                                        | Durable store                                         |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Provider accounts, endpoint credentials, model selection and per-model names/aliases | `provider-connections.json`                           |
| Users, password hashes, per-user API keys and model grants                           | `users.json`                                          |
| Custom routing groups and routing policy                                             | `routing-groups.json`                                 |
| Client blacklist, UA allowlist and guard thresholds                                  | `guard.json`                                          |
| Global model aliases                                                                 | SQLite `stats.db`, `app_config.model_aliases`         |
| Logging, redaction, warmup, default proxy and concurrency settings                   | SQLite `stats.db`, `app_config.system-diagnostics-v1` |
| Global administrator password hash, TOTP secret and current admin session            | SQLite `stats.db`, `app_config`                       |
| Custom model prices                                                                  | SQLite `stats.db`, `model_pricing`                    |

`stats.db` therefore contains **required configuration as well as usage
statistics**. It is not a disposable cache. The provider credentials and
upstream tokens stay in the provider file; user API-key hashes stay in the user
file; only the global dashboard authentication state is in `app_config`.

CLI flags and environment variables are deployment inputs, not Web UI state.
OAuth/device-flow pending files and model/catalog caches are recoverable runtime
data, not configuration backups.

## Write and recovery contract

- JSON writes use a temporary file and atomic rename, with a `.bak` copy.
- Provider, user and guard edits serialize the **whole mutation and write**.
  A failure restores their previous in-memory snapshot.
- Routing groups write the next list before swapping the read cache.
- SQLite writes are synchronous. System settings and global aliases commit the
  database value before updating memory or emitting invalidation events.
- Periodic token counts and expired-block cleanup use the same repository write
  lock but do not pretend those derived counters are an admin edit transaction.
- User deletion holds a shared reentrant configuration lock across connection,
  alias, routing-group and user mutations. The last-enabled-admin check happens
  under that same lock. Each store commits independently before deletion proceeds;
  a later failure runs compensations in reverse using the complete ordered
  snapshots, including credentials, model grants and API keys. Sessions and
  connection refresh/rate-limit state are cleared only after all commits succeed.
  Compensations are still attempted after one compensation fails, and any such
  failures are exposed in an `AggregateError` rather than reporting success.
  Repairs restricted to a single process cannot compensate for a disk that
  continues rejecting writes; this is not a cross-process or cross-file atomic
  storage transaction.

For the four core JSON stores, an unreadable, malformed or semantically invalid
file rejects loading and states the original path and `.bak` recovery path. The
loader leaves both files unchanged and does **not** automatically overwrite the
corrupt file from backup. Fix the original deliberately or stop the service and
manually restore a trusted backup. Missing files still mean an uninitialized
installation and are not errors. Model aliases stored in SQLite similarly throw
on a malformed value instead of replacing it with an empty alias list.

## Backup and recovery

Back up all four core JSON files and `stats.db`; JSON-only backups omit global
aliases and dashboard authentication. The data directory contains credentials,
so backups need the same access control as the source data.

For a live SQLite copy, use a consistent SQLite backup/checkpoint procedure
rather than treating a plain file copy as a cross-process transaction. Run only
one service process against a data directory; the process lock is intentional,
not a distributed-storage mechanism.

`tests/users-persistence.test.ts` and `tests/guard-persistence.test.ts` exercise
restart, save-failure, concurrent-write and corruption contracts. The existing
provider, routing-group, model-alias and system-config suites cover the same
contracts for their respective stores.
