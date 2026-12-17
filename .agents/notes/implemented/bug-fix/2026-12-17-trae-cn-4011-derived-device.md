# Agent Note: Trae CN recovers from 4011 with a derived device

Status: implemented

## Problem

Trae CN accounts stopped answering chat on 2026-12-16 with HTTP 429 and Trae
code `4011` ("your requests have exceeded the rate limit"). The stored devices
were 16/32 or older 19/32 shapes from the Magpie 0.2.64 port, while Magpie
0.2.71 changed new Trae CN sign-ins to a 15-digit device id and 64-hex machine
id, and 0.2.73 added recovery for devices already stored in the old shape.
Upstream also added an IDE 3.4.30 model list fallback (0.2.67), a 30-minute
refusal message with `Retry-After` (0.2.72), and a tool-argument merge guard
(0.2.69).

## Decision

New Trae CN sign-ins generate a 15-digit device id and 64-hex machine id.
Chat keeps using the stored device until it answers `4011`; then it retries
once with a deterministic device derived from the stored id, machine id and
uid (`sha256("trae-cn-device\0<id>\0<uid>")` mapped to 15 digits, and
`sha256("trae-cn-machine\0<mid>\0<uid>")` for 64 hex), remembers that shape
for the connection after a success, and reuses it on later requests. If the
derived device answers `1001`/401, the connection falls back to the stored
`4011` failure, stops trying the derived shape, and does not loop. A continuous
`4011` run reaching 30 minutes (or a 30-minute idle gap before it) returns the
long refusal explanation with `Retry-After: 1800`; shorter runs append
`(code 4011)`.

Model discovery for personal Trae CN accounts asks the model list as IDE
3.4.30 too, merges IDE-only models into their function lists, and persists
`askAs` in model metadata so chat requests for those models send the IDE
client headers. Native tool argument merging follows Magpie 0.2.69: a short
prefix piece or resent whole object after a complete snapshot replaces or keeps
the snapshot instead of concatenating into invalid JSON.

## Alternatives considered

**Regenerate or require re-sign-in on 4011.** Rejected: the stored old device
is what triggers 4011, and users should not lose an account to recover; the
derived device is deterministic and can be tried without touching stored
credentials.

**Retry 4011 indefinitely with different devices.** Rejected: a 1001 on the
derived device means it is rejected as a login; retrying would loop and hide
the original 4011 refusal.

**List only the regular function model lists.** Rejected: Trae CN's IDE
3.4.30 list exposes models (such as `Kuka-T`) absent from the function lists,
and those models need the IDE client headers to be accepted.

## Consequences

Derived-device and refusal state is process-local: after a restart a
connection tries its stored device once more before switching, which costs one
failed request but needs no migration. Enterprise Trae CN accounts skip the
IDE 3.4.30 list. The refresh-token end renewal (0.2.68) and request/stream
silence deadlines (0.2.74) live in separate notes.

## Verification

- `tests/trae-global.test.ts::derives a stable 15/64 device from an old stored device`
- `tests/trae-global.test.ts::retries 4011 once with the derived device and reuses it afterwards`
- `tests/trae-global.test.ts::a 1001 on the derived device surfaces the stored 4011 and stops retrying it`
- `tests/trae-global.test.ts::a 4011 run of 30 minutes says it is not a short rate limit`
- `tests/trae-global.test.ts::an IDE-only model is requested as the Trae IDE client`
- `tests/oauth-trae.test.ts::device ids have the IDE shapes`
- `tests/trae-cn-models.test.ts::Trae CN asks the IDE 3.4.30 list too and marks IDE-only models`
- `tests/trae-cn-tool-stream.test.ts::a whole argument snapshot followed by a short prefix piece is not corrupted`
- `tests/trae-cn-tool-stream.test.ts::a resent whole argument object with different punctuation replaces the partial`

Proved: with the production changes absent (worktree at `d144f6ce`), the
device-shape test received a 16-digit id instead of 15, IDE model discovery
saw `[undefined]` clients and missed the IDE-only model, both tool-merge tests
dropped the corrupted call, and the new adapter tests could not import the
added exports. The red run is saved in
`.agents/notes-evidence/trae-cn-4011-red.log`; with the changes restored the
focused suites pass.
