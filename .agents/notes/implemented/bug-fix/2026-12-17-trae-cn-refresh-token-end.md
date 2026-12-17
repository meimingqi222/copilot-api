# Agent Note: Trae CN renews before its refresh token ends

Status: implemented

## Problem

Trae's sign-in and renewal answers can name the refresh token's own end
(`RefreshExpireAt` / `refreshExpireAt`). The Trae port tracked only the access
token's `expiresAt`, so a refresh token that ended before the JWT was left
unused until a request finally failed to renew it. A terminal refusal from
that renewal then marked the whole connection `auth_error` even while the
access token still had life, taking a working account out of rotation.

## Decision

Trae CN parses `RefreshExpireAt` from the callback JWT, the callback query
(`refreshExpireAt`) and token-exchange responses, rejecting values that are
not in the future. The sign-in stores `refreshExpiresAt` and a per-token
`refreshLead` equal to `min(24h, floor(life / 2))` in `credential.context`,
plus `refreshEndSettled` for a device-bound renewal that keeps the same
refresh token without moving its end.

`ensureOAuthConnectionAccessToken` treats a connection as due when either the
access token is near its end or the refresh token is within its stored lead
(24h when absent) and its end has not been settled or refused. A renewal due
only for the refresh-token end preserves the valid access token if renewal
fails, and remembers a terminal refusal per connection/refresh token so later
requests do not spend the refused token again. Forced refreshes (401 recovery)
and access-token expiry keep the existing terminal-error behavior.

A device-bound renewal that returns the same refresh token without a new end
keeps the previous `refreshExpiresAt`/`refreshLead` and marks the end settled;
a rotated token or a later end clears that flag. Sign-ins and renewals clear
stale fields when the new token names no end.

## Alternatives considered

**Wait for the access token's end only.** Rejected: a refresh token can end
first, leaving the account unable to renew before the JWT lapses.

**Renew on every request while the refresh token is near its end.** Rejected:
short-lived tokens would renew on every request and sign Trae's other clients
out; the half-life lead renews once near the midpoint instead.

**Mark the account `auth_error` on any refused renewal.** Rejected while the
access token is still valid: the JWT can serve requests until its own end, as
Magpie 0.2.68 does.

## Consequences

Old connections without the new context fields behave as before. The refused
token set is process-local, so a restart may try the refused refresh once
more. `setCredentialContextField` now accepts booleans so
`refreshEndSettled` can be stored as a boolean.

## Verification

- `tests/oauth-trae.test.ts::callback code parses userJwt + userInfo`
- `tests/oauth-trae.test.ts::applyTraeCnOAuthBundle stores tokens and device material`
- `tests/oauth-trae.test.ts::renews before the refresh token end while the access token still lives`
- `tests/oauth-trae.test.ts::a device-bound renewal that keeps the refresh token settles its end`
- `tests/oauth-trae.test.ts::a refresh refused only for its end keeps the valid access token`
- `tests/oauth-callback-input.test.ts::Trae CN callback keeps refreshExpireAt in the extra segment`

Proved: with the changes absent (worktree at `d144f6ce`), the callback and
bundle tests received `undefined` instead of the refresh-token end, the
request-time renewal returned `old-access` without calling the token endpoint,
the device-bound test never refreshed, and the refusal test made zero calls.
The red run is saved in `.agents/notes-evidence/trae-cn-refresh-end-red.log`;
with the changes restored the focused suites pass.
