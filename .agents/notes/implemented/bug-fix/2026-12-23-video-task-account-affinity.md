# Agent Note: Video task lookups stay on the account that created them

Status: implemented

## Problem

`GET /v1/videos/{requestId}` asked admission for any connection serving the
`videos` endpoint (`wildcardModel: true`). An xAI video request id belongs to the
account and credential that created it, so with two or more xAI video accounts a
lookup could land on a different account and answer 404 for a task that exists.

## Decision

`src/services/xai/video-affinity.ts` remembers `requestId -> { connectionId,
credentialId }` in a bounded, 24-hour process-local map (4096 entries / 2 MiB,
oldest evicted first). `POST /v1/videos/generations` records the owner after a
successful create. The retrieval route resolves the recorded owner first, reuses
it only while the connection and credential still exist, are enabled, and the
connection is still `xai-native`, and otherwise falls back to the existing
wildcard admission. The usage row and log name the connection that actually ran.

## Alternatives considered

**Route by the model name.** The request id carries no model, and any literal
model would be denied by model allow-lists and disabled-model checks.

**Persist the mapping in the stats store.** Lookups are transient polling and the
mapping only needs to survive the process that created the task; a bounded
in-memory map matches `opaque-provenance` and needs no schema change.

**Pin the connection in the request id returned to the client.** That leaks
infrastructure ids to callers and breaks clients that pass the id back verbatim.

## Consequences

A lookup on the same process reaches the creating account even when routing
preferences changed. After a restart, after the 24-hour TTL, or when the
creating account is disabled, the request falls back to wildcard selection — the
previous behavior — rather than failing.

## Verification

- `tests/video-route.test.ts::video retrieval stays on the account that created the task`

Proved: bypassing the recorded owner (passing `undefined` instead of the lookup
result) made the test retrieve with `Bearer token-xai-b`; restoring the lookup
kept it on `Bearer token-xai-a`. Output is saved in
`.agents/notes-evidence/video-affinity-red.log`.
