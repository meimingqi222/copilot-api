# Agent Note: Model refresh keeps the user's rename / toggle / alias layer

Status: implemented

## Problem

Renaming a model (or disabling it, or adding an alias) in the model manager
survived only until the next provider model refresh, then silently reverted to
the provider's default `publicId`. On `ccs` this showed up as the river
connection dropping out of the `deepseek-v4.1-flash` candidates: the user
renamed `deepseek-ai/deepseek-v4.1-flash-1214` to `deepseek-v4.1-flash`, the
request log listed river as `chosen` until the 10-minute `models-refresh` job
ran (`16:20:27`, `17:20:27`), and the candidate list lost it on the very next
request.

`refreshModelsForConnection` merged the "existing" layer with
`mergeProviderRefreshedModels(conn.models, models)` *after* calling the runtime,
but OAuth (`createOAuthProviderRuntime`) and Copilot runtimes already wrote the
raw provider list into `conn.models` via `setConnectionModels`. The merge
therefore compared the fresh list with itself: `renamedByUser` was gone,
`providerPublicId` was gone, `enabled: false` and `aliases` were gone. Only
providers whose runtime merges internally (wps-lingxi) escaped the bug.

## Decision

`refreshModelsForConnection` snapshots `conn.models` **before** invoking the
runtime and passes that snapshot (both success and fallback paths) to
`mergeProviderRefreshedModels`. The runtimes keep writing their raw list into
the connection (tests and direct callers depend on that), and the caller owns
the single user-layer merge.

## Alternatives considered

**Make runtimes return the list without writing `conn.models`.** Cleaner
contract, but `provider-runtime-operations.test.ts` and the wps-lingxi /
copilot suites assert `connection.models` after `runtime.refreshModels`, and
other runtime call sites would need the merge too. Snapshotting at the caller
fixes every OAuth/Copilot provider at once with no contract change.

**Drop the outer merge and let each runtime merge.** Reintroduces the
per-provider drift the shared merge exists to prevent; a runtime that forgets
to merge wipes the user layer again.

## Consequences

Every provider refresh (10-minute job, account refresh button, admin edit that
triggers a refresh) now preserves rename, disabled flag, aliases and
hiddenAliases, matching the model manager's promise. A deliberate provider
"replace" discovery (`applyDiscoveredModels(..., "replace")`) is a separate
path and still replaces the list.

## Verification

- `tests/provider-model-merge.test.ts::runtime 自己先写回新列表时,改名/开关/别名仍经刷新保留`

Proved: with `src/lib/utils.ts` restored to the old `mergeProviderRefreshedModels(conn.models, models)`,
the test failed with `Expected: "deepseek-v4.1-flash" / Received: "deepseek-ai/deepseek-v4.1-flash-1214"`;
red run saved in `.agents/notes-evidence/2027-01-01-model-refresh-user-layer-red.log`.
