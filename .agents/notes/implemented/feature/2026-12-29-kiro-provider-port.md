# Agent Note: Kiro provider ported from Magpie's kiro plugin

Status: implemented

## Problem

copilot-api had no Kiro provider: no protocol adapter, OAuth sign-in, token
refresh, local sign-in import, quota fetcher, model discovery or admin UI
wiring. Magpie serves Kiro through `@magpie-community/opencode-kiro-auth`,
whose behavior includes Kiro-specific request shaping, streaming, dual-region
Identity Center routing and hosted web search that cannot be replaced by a
generic OpenAI/Anthropic-compatible connection.

## Decision

Kiro ships as a normal provider module (`src/services/providers/modules/kiro.ts`)
backed by `src/services/kiro/*` and the `kiro-native` Messages adapter:

- **Sign-in and credentials**: paste-flow OAuth packs the full pasted callback
  query into the `code` field; Google/GitHub finish in one paste, while Builder
  ID / IAM Identity Center / Internal register an AWS OIDC client in
  `advanceKiroOAuth` and finish the second paste in `exchangeKiroOAuth`.
  Display identity is `email (Google)` / `email (GitHub)` / `email (Builder ID)`
  / `email (IAM Identity Center)`, stored in both `email` and `oauthAccountId`
  so the same email signed in different ways stays distinct under
  copilot-api's email-first connection dedupe.
- **Import and refresh**: JSON import walks Kiro Account Manager, kiro2api, CPA
  and IDE shapes; a single client registration is shared with Identity Center
  entries lacking one. During import, token-endpoint 400/401/403 responses map
  to the explicit "Kiro/AWS refused its refresh token" messages
  (`renewKiroForImport`), while live refreshes throw `KIRO_EXPIRED_CLI`.
  kiro-cli SQLite and Kiro IDE sign-ins are read from disk and refreshed tokens
  are written back best-effort.
- **Dual-region Identity Center**: `resolveKiroAuth` selects a non-spent,
  non-overage region, probes profiles at most every 10 minutes and persists
  `profileArnUsEast1`/`profileArnEuCentral1`. A 403 refreshes/retries once, then
  marks the region refused and retries the other region; a usage-limit response
  marks the region spent; exhausting both regions returns a 429 naming them.
  Spent/refused/overage state is also saved to the credential context
  (`kiroRegionState`) and hydrated on the next resolve, so restarts keep
  avoiding an exhausted region.
- **Device identity and pacing**: runtime requests use a per-connection IDE
  machine id (`kiroMachineId(connection.id)`) in the IDE and SDK user agents,
  and request starts for one account are spaced by `KIRO_GAP_MS` (override with
  `KIRO_MIN_INTERVAL_MS`) so successful traffic is throttled per account too.
- **Request shaping**: strips Claude Code's billing header, puts instructions
  in their own acknowledged turn, maps caller cache marks to at most four
  `cachePoint`s, shortens tool names to 64 chars with a stable hash suffix and
  keeps `tool_use_id`s in Kiro's shape, normalizes tool schema roots to
  `"object"`, tells structured-output schemas in the system prompt, seals
  reasoning as `kiro:<scope>:<base64url>` scoped by connection/login/profile/
  region/model, and estimates prompt tokens as 4 ASCII chars/token, 1 token per
  other code point and 1600 per image.
- **Streaming and errors**: AWS event-stream and CreateResponse SSE readers
  emit semantic events; pre-answer failures map to 429/502/400 (too-long),
  unreported cache counts are omitted rather than reported as 0, credits are
  summed into `usage.credit`, and Kiro's featureConfiguration selects the
  CreateResponse arm with a 15-minute cache. Kiro's fetch timeout covers only
  the wait for response headers (`KIRO_CHAT_TIMEOUT`, 120s); a long stream
  such as a compaction summary must not be cut off at a fixed total duration.
- **Hosted web search**: a declared `web_search_20250305` becomes Kiro's own
  `web_search` tool; each call runs through InvokeMCP, strips
  `__tool_use_purpose`, loops at most `uses + 2` turns and returns
  `server_tool_use` / `web_search_tool_result` blocks.
- **Quota and models**: usage windows preserve free-trial, plan-credit,
  overage, bonus and per-region credits; discovery lists Kiro's models with
  context/output/image/rate/native-effort metadata and keeps the previous list
  on failure.

## Alternatives considered

**Expose Kiro as an Anthropic-compatible connection.** Kiro has no
Anthropic-compatible API; it needs its own event-stream parser, tool naming,
reasoning sealing, dual-region routing and hosted search loop.

**Use a loopback callback server for Kiro OAuth.** Kiro's browser flow returns
to one of the IDE's fixed ports, which may already be occupied; the existing
paste flow matches other manual-callback providers and works remotely.

**Report cache tokens as 0 when Kiro omits them.** Kiro often sends no token
usage while still billing credits; reporting 0 showed 0% cache on every
request, so unreported cache fields are omitted and input is estimated from
the prompt sent.

**Keep the first region on every 403/usage-limit response.** Identity Center
accounts have two independent credit regions; refusing or spending one must
rotate to the other instead of failing the request.

**Mimic a browser/Kiro TLS fingerprint.** Bun's fetch exposes no ClientHello or
HTTP/2 settings, and Magpie's plugin uses plain fetch as well; TLS impersonation
would need an external impersonation binary. The port keeps header-level IDE
identity, per-account machine ids and per-account pacing instead.

## Consequences

Kiro accounts work through `/v1/messages`, admin account creation/import and
quota polling without touching shared protocol code. Reasoning signatures are
bound to the exact account/profile/region/model scope, so switching any of
those invalidates replay instead of sending another account's signature.
Region refusals, spent and overage state persist on the connection and reload
after a restart; profile probes persist discovered ARNs back to the connection.
Hosted search consumes Kiro-side searches through InvokeMCP and never exposes
`web_search` as a client `tool_use`.

## Verification

The local sign-in test restores PATH and APPDATA after probing executable
lookup. APPDATA is redirected because Windows prioritizes it over HOME for the
CLI database; the test must not read or write the real user credentials. The
fixture finalizes its prepared INSERT statement before closing SQLite on Bun,
which otherwise retains the file lock on Windows.
Otherwise subsequent ACP launchers using `/usr/bin/env bun` exit 127 in
the serial suite, and the Claude startup diagnostic cannot find its probe.

- `tests/kiro.test.ts` — module/strategy/callback wiring; request shaping
  (system turn, cache points, tool names, split tool results, schemas, images,
  structured output, reasoning sealing, prompt tokens); event-stream and
  CreateResponse parsing/error mapping; transport/feature configuration/pacing;
  kiroFetch headers-only timeout; per-connection machine ids; persisted region
  rotation state; model catalog;
  usage/quota windows; hosted search parsing/execution; OAuth
  start/advance/exchange, import/refresh refusal mapping, local kiro-cli/IDE
  read+write-back, dual-region selection/failover and adapter stream/buffered
  paths.

Proved: added `kiroSearchAnswer`'s non-JSON failure path after the ported test
for MCP error handling exposed it; the full parallel suite then passed
(4873 pass, 1 skip, 0 fail).
