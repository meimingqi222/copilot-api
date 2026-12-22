# Agent Note: Send the mapped upstream model on Responses WebSocket turns

Status: implemented

## Problem

The upstream model audit flagged `deepseek-v4.1-flash` turns on openkodo as
`model mismatch`: the log said the proxy sent `deepseek-v4.1-flash-1214` (the
route target's mapped upstream id) while the upstream reported
`deepseek-v4.1-flash-1017`. The warning was correct. `createResponses`, used by
the Responses WebSocket handler, resolved the native model id by ignoring the
route target's `upstreamModelId` for account-managed connections, and passed
adapters the public model name in the payload. Adapters that read the payload
model (copilot/codex/xai/astudio and IR translation) therefore sent the public
id, so a `publicId → upstreamId` mapping was silently dropped on WS turns
while HTTP dispatch honored it.

## Decision

`createPreparedResponses` hands the admission's `RouteTarget` to the shared
`executeRouteTargetCall` (the same entry HTTP dispatch uses), which stamps
`payload.model` with `resolveDispatchModel(target, adapter)` — the route
target's `upstreamModelId`, or the adapter's own SKU resolution — matching
HTTP dispatch's `modelPayload`. Adapters reading either
`target.upstreamModelId` or `payload.model` therefore send the mapped id on
WS turns too, and wire selection (native vs translated, fallback wire,
compact guard) is identical on both transports.

## Alternatives considered

**Whitelist openkodo's alias in the audit.** Rejected: the upstream really
served a different snapshot because the request named the public model; hiding
it would leave the wrong model in use.

**Fix only `target.upstreamModelId`.** Rejected: adapters that read
`payload.model` still sent the public model on WS turns.

## Consequences

Responses WebSocket turns honor model mappings exactly like HTTP turns, and the
model audit no longer reports a mismatch when the upstream echoes the mapped
model id. Unmapped models keep sending the same id as before.

## Verification

- `tests/responses-ws-route.test.ts::WS /v1/responses sends the mapped upstream model id for account connections`

Proved: with `src/services/copilot/create-responses.ts` reverted, the test
received `deepseek-v4.1-flash` instead of `deepseek-v4.1-flash-1214` and failed;
with the change the WS route suite passes. Red run:
`.agents/notes-evidence/responses-ws-mapped-model-red.log`.
