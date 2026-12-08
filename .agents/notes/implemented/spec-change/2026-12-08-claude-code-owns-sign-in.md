# Agent Note: Claude Code owns the Claude sign-in

Status: implemented

## Problem

copilot-api signed in to Claude with its own copy of Claude Code's OAuth client (authorize URL, scopes, token exchange) and refreshed tokens itself. That copy drifted from the installed Claude Code: by 2.1.339 the authorize host, scopes and redirect differed. The CLI transport received only the access token through `CLAUDE_CODE_OAUTH_TOKEN`, so the real Claude Code never refreshed anything and copilot-api was the only holder of the refresh token.

## Decision

The requirement changed on 2026-12-08 to match Magpie (`internal/provider/claude_signin.go`, `claude_dirs.go`, `keepalive.go` at main `003ea56`): Claude Code is the only party that talks to Anthropic's OAuth endpoints.

`src/services/claude/cli/sign-in.ts` signs in by running `claude auth login --claudeai` in a temporary config directory. The admin page opens the link it prints, and the pasted `code#state` goes to its stdin (OAuth flow type `paste`, no loopback server). Renewal runs `claude -p /usage` in the account's `CLAUDE_CONFIG_DIR`; Claude Code refreshes there when the token is within its 5-minute window, so `refreshLeadMs` is 5 minutes.

`src/services/claude/cli/credentials.ts` reads back what Claude Code keeps (`.credentials.json`, or the per-directory keychain item on macOS) into the connection, which the HTTP transport and quota reads use. A missing directory sign-in is written from the connection, a directory sign-in older than the connection's is replaced, and one Claude Code cleared (both tokens empty) fails with `invalid_grant` and is never written back. Login, re-authentication and import replace the directory sign-in through `afterAuthentication`.

An account without a refresh token (a `claude setup-token`, or an imported access token) keeps the old path: `CLAUDE_CODE_OAUTH_TOKEN`, no renewal.

## Alternatives considered

**Update our client constants to 2.1.339.** It fixes today's drift and drifts again with the next Claude Code release.

**Keep copilot-api refreshing and hand Claude Code the refresh token too.** Two holders of one rotating refresh token sign each other out.

**Write the connection's sign-in back over a cleared directory.** The connection holds the same refused refresh token, so every run would fail the same way; re-authentication is the way back.

## Consequences

Claude accounts need Claude Code installed on the server even under the HTTP transport. A sign-in lives in the cache directory's `claude-home/<id>/.claude`; if that directory is removed the connection's copy reseeds it. Setup-token accounts have inference scope only, so their quota card cannot be read.

## Verification

- `tests/claude-cli-sign-in.test.ts::a sign-in Claude Code cleared is lost for good, never written back`
- `tests/claude-cli-sign-in.test.ts::refresh runs Claude Code in the account's directory and reads back what it renewed`
- `tests/claude-cli-sign-in.test.ts::a directory sign-in older than the saved one is replaced, not taken`
