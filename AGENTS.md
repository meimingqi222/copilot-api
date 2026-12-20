# AGENTS.md

## Project Overview

**copilot-api** is a reverse-engineered proxy for the GitHub Copilot API that exposes it as an OpenAI and Anthropic compatible service. Built with Bun, Hono, and TypeScript.

**Key features:**

- OpenAI-compatible endpoints (`/v1/chat/completions`, `/v1/models`, `/v1/embeddings`)

- Anthropic-compatible endpoints (`/v1/messages`, `/v1/messages/count_tokens`)

- Multi-account support for load balancing

- Adaptive rate limiter that handles upstream 429s

- Admin dashboard for monitoring usage

- Manual request approval mode

## Build, Lint, and Test Commands

- **Build:**\
  `bun run build` (uses tsdown)

- **Dev:**\
  `bun run dev` (uses `bun --watch`)

- **Lint:**\
  `bun run lint` (oxlint, ~100ms; config in `.oxlintrc.json`)

- **Lint all files:**\
  `bun run lint:all` (same oxlint run; kept as the CI gate's name, ESLint is gone)

- **Lint & Fix staged files:**\
  `bunx lint-staged`

- **Test all:**\
  `bun test`

- **Test all (parallel):**\
  `bun run test:parallel` (`bun test --parallel=6 --no-isolate`)

- **Test single file:**\
  `bun test tests/anthropic-request.test.ts`

- **Type check:**\
  `bun run typecheck`

- **Start (prod):**\
  `bun run start`

- **Release:**\
  `bun run release` (runs bumpp + publish)

## Regression Notes

A change that alters behavior others rely on gets a regression test — prefer one more assertion in an existing test over a new test file. Write a regression note in `.agents/notes` only when the decision is one a later change could plausibly undo: the fixed code looks redundant or wrong, a tempting alternative was rejected, the change spans files, or the requirement itself changed. A reason that fits in one line goes in a code comment at the fix instead. Defects introduced and fixed inside the same uncommitted change need neither. One note per mechanism, not per incident: if a change updates a test a note already binds, update that note or archive it with `Superseded-by`; record a deliberately changed requirement as `spec-change`, not another `bug-fix`. `new-note.py` refuses a duplicate owner unless `--allow-duplicate "<why>"` is explicit.

Before editing a file, run
`python3 regression-notes/scripts/verify-notes.py --notes-dir .agents/notes --for-path <paths>`
and read the listed notes that bear on your change — the reverse lookup is what makes the notes tripwires instead of an archive. Before writing a note, search for the owner with `--find`. Red-run evidence goes in `.agents/notes-evidence`.

`--metrics` reports note debt (hot files, unbound bug-fix notes, supersede usage); `--bound-changes` lists notes whose bound test changed without the note. `python3 regression-notes/scripts/verify-notes.py --notes-dir .agents/notes` must pass before any related change is merged; CI runs it.

## Testing Policy

The full suite takes ~85s serially (`bun run test:parallel` cuts wall time
on multi-core machines) and CI runs it on every push — do **not** run
`bun test` after every local change. Verify incrementally instead:

- **Default:** `bun run test:affected` — picks the tests touched by the
  uncommitted diff (import edges + filename heuristics; shared infra
  upgrades to a small core pack). Add `--print` to preview the selection.
- **Small edits:** running the specific `tests/<name>.test.ts` file
  directly is fine too.
- **Always cheap:** `bun run lint` (~100ms) and `bun run typecheck` —
  run these whenever code changed.
- **Full `bun test` only when:** finishing a multi-file refactor, adding
  a provider/protocol, touching `src/lib/provider-connections`,
  `src/services/oauth/flows.ts`, or `src/server.ts`, or when the affected
  run reports zero hits and behavior can't be checked locally.

## Code Organization

```
src/
├── main.ts                 # CLI entry point (citty subcommands)
├── start.ts                # Start command implementation
├── auth.ts                 # Auth command implementation
├── debug.ts                # Debug command implementation
├── server.ts               # Hono server setup + routes
├── lib/                    # Core utilities and middleware
│   ├── api-config.ts       # API configuration (copilotHeadersForConnection)
│   ├── approval.ts         # Manual approval logic
│   ├── error.ts            # HTTPError class + forwardError handler
│   ├── guard.ts            # Client guard barrel (split into client-guard/)
│   ├── client-guard/       # Client guard modules (UA whitelist, blacklist, abuse scoring)
│   ├── gemini-schema.ts    # Gemini schema barrel (split into gemini-schema/)
│   ├── gemini-schema/      # Gemini schema repair/constraint/union modules
│   ├── id-sanitizer.ts     # Request ID sanitization
│   ├── initiator-header.ts # Copilot API headers
│   ├── logger.ts           # Logger
│   ├── log-middleware.ts   # Request logging
│   ├── log-store.ts        # Log storage
│   ├── model-aliases.ts    # Model alias mappings
│   ├── paths.ts            # File paths (data directory)
│   ├── provider-config.ts  # ProviderId, ProviderProtocol, OAuthProviderId definitions
│   ├── provider-connections/ # Provider Connection system (truth source)
│   │   ├── types.ts        # ProviderConnection, ApiCredential, RouteTarget types
│   │   ├── state.ts        # stateRoot.connections + mutation helpers
│   │   ├── store.ts        # Disk persistence (provider-connections.json, v2 schema)
│   │   ├── boot.ts         # Startup load + one-time repairs + shutdown flush
│   │   ├── managed-connection.ts # Account-managed connection creation/public view/export
│   │   ├── selection.ts    # getFirstAvailableAccountManagedConnection
│   │   ├── connection-accessors.ts # Connection-native credential accessors
│   │   ├── connection-metadata.ts   # ConnectionMetadata typed readers/writers
│   │   ├── protocol-provider.ts     # Protocol ↔ Provider mapping
│   │   ├── account-managed.ts       # isAccountManagedConnection/Protocol
│   │   ├── availability.ts # Credential availability checks
│   │   ├── credential-refresher.ts  # Credential refresher registry (impls wired in services/)
│   │   ├── discovery.ts    # Model discovery helpers
│   │   └── index.ts        # Public barrel
│   ├── provider-defaults.ts # Managed default connections (Codebuff/Windsurf)
│   ├── provider-presets/   # Built-in provider preset catalog
│   │   ├── types.ts        # PresetModel, ProviderPreset interfaces
│   │   ├── commandcode.ts  # Command Code dual presets (openai + anthropic, model families are endpoint-locked)
│   │   ├── domestic-primary.ts   # DeepSeek/SiliconFlow/Moonshot/Zhipu/MiniMax/Z.AI
│   │   ├── domestic-secondary.ts # Doubao/Bailian/Xiaomi/ModelScope/Qiniu/etc.
│   │   ├── others.ts       # OpenAI/Anthropic/Gemini/xAI/Groq/OpenRouter/vLLM/Ollama
│   │   └── index.ts        # BUILTIN_PROVIDER_PRESETS + mergePresets + readUserPresets
│   ├── proxy.ts            # Proxy configuration
│   ├── model-catalog.ts    # App-wide model catalog types (state.models) + getPublicModelData
│   ├── quota/              # Quota subsystem: per-provider fetchers + refresh scheduler
│   │   ├── fetchers/       # Quota fetchers per provider (copilot/claude/codex/xai/etc.)
│   │   └── scheduler.ts    # refreshQuotaForConnection + periodic re-probe
│   ├── rate-limit.ts       # Adaptive rate limiter (connection-native cooldown)
│   ├── request-admission.ts # Route target resolution + admission
│   ├── request-auth.ts     # API key authentication
│   ├── route-target/       # RouteTarget building + selection
│   │   ├── build.ts        # buildRouteTargets (connections only)
│   │   ├── select.ts       # selectRouteTarget (priority/weight selection)
│   │   └── model-reference.ts # canonicalModelId/canonicalNativeModelId
│   ├── routing/            # Routing helpers
│   ├── shell.ts            # Shell script generation
│   ├── state.ts            # Global state (no state.accounts)
│   ├── stats/              # Usage stats modules
│   ├── stats-store.ts      # Usage statistics store
│   ├── token.ts            # GitHub token management
│   ├── tokenizer.ts        # Token counting
│   ├── users.ts            # User management
│   └── utils.ts            # Shared utilities (refreshModelsForConnection)
├── services/               # External API clients
│   ├── ir/                 # Translation IR: types, capabilities, loss records
│   │   └── codecs/         # Chat/Messages/Responses/Gemini wire codecs
│   │       ├── messages-chat/  # Chat <-> Messages codec (request/response/stream)
│   │       ├── responses/      # Responses codec (request/result/stream)
│   │       └── gemini/         # Gemini generateContent codec (request/result/stream)
│   ├── protocols/          # Protocol wire adapters + cross-endpoint translators
│   │   ├── registry.ts     # Protocol adapter registry (wire adapters)
│   │   ├── wire-pairs.ts   # Table-driven pair translator (messages↔responses + Gemini directions)
│   │   ├── cast-*/…-via-*.ts # Cross-endpoint wrappers with per-wire behavior
│   │   ├── chat/, responses/  # OpenAI wire types (moved out of services/copilot)
│   │   ├── gemini/         # Gemini generateContent wire types
│   │   └── anthropic/      # Anthropic wire types + stop-reason/error helpers
│   ├── search/             # Proxy-side web search orchestration
│   │   ├── searcher.ts     # Ranked searcher accounts (codex first, then claude/anthropic/responses)
│   │   ├── execute.ts      # Runs one search via a search-capable account
│   │   └── orchestrate.ts  # Wire-agnostic search loop (max 6 rounds) + result shaping
│   ├── web-login/          # 内置网页扫码登录（厂商只有网页会话、没有 OAuth 的提供方）
│   │   ├── browser.ts      # 临时无头 Chromium：复用 zcode 的定位/安装与极简 CDP 客户端；
│   │   │                   # 带 `captureCode` 的提供方在导航后武装 Fetch 拦截（端砚的 uaa::code::）
│   │   ├── flow.ts         # 扫码流程编排（起浏览器 → 出二维码 → 拦截登录码兑换 / 轮询会话 → 兑换）
│   │   ├── providers/      # 各提供方的登录页 / 二维码选择器 / 域名白名单 / 会话提取 / 登录码兑换
│   │   └── index.ts        # WEB_LOGIN_PROVIDERS 注册表
│   ├── copilot/            # Copilot API calls (token-refresh: connection-native)
│   ├── dispatch/           # Request dispatch + failover
│   ├── oauth/              # OAuth flows (provider-strategies: connection-native)
│   ├── providers/          # Provider runtime registry + delegation
│   │   ├── registry.ts     # Provider runtime registry (lifecycle: refreshAuth/Quota/Models)
│   │   ├── runtime.ts      # ProviderRuntime interface (takes ProviderConnection)
│   │   ├── copilot.ts      # Copilot runtime
│   │   ├── oauth.ts        # OAuth runtime (Claude/Codex/xAI/Kimi/Antigravity)
│   │   ├── windsurf.ts     # Windsurf runtime
│   │   ├── credential-refreshers.ts # Wires per-provider refreshers into the lib registry
│   │   ├── codebuff.ts     # Codebuff runtime
│   │   └── mimo.ts         # Mimo runtime
│   ├── antigravity/        # Antigravity API client
│   ├── claude/             # Claude API client
│   │   ├── cch.ts, headers.ts, fingerprint.ts, …  # v1: OAuth HTTP replay + CC wire fingerprint
│   │   └── cli/            # v2: drives the real `claude` binary (default transport)
│   │       ├── bridge.ts       # spawn / park / resume orchestration (one process per turn)
│   │       ├── transport.ts    # cli vs http selection (metadata + env kill-switch)
│   │       ├── prompt.ts       # caller transcript → one CLI user message
│   │       ├── translate.ts    # stream-json → Anthropic SSE (+ non-streaming fold)
│   │       ├── mcp-helper.ts   # stdio MCP server spawned by Claude Code
│   │       ├── mcp-callback.ts # HTTP side: park a tools/call until the caller answers
│   │       ├── run-registry.ts # live runs by token / tool_use id (connection-scoped)
│   │       ├── env.ts, args.ts, binary.ts, errors.ts, tools.ts, stream-json.ts
│   │       └── server-address.ts # callback base URL, injected by start.ts
│   ├── codebuff/           # Codebuff API client
│   ├── codex/              # Codex API client
│   ├── github/             # GitHub API client
│   ├── kimi/               # Kimi API client
│   ├── mimo/               # Mimo API client
│   ├── qoder/              # Qoder protocol primitives (HTTP only): endpoints,
│   │                       # body codec, COSY signing, envelope, model list,
│   │                       # embedded <tool_call> splitter
│   ├── windsurf/           # Windsurf API client
│   └── xai/                # xAI API client
└── routes/                 # API route handlers
    ├── claude-mcp/         # Internal MCP callback for the Claude CLI transport (loopback-only)
    ├── chat-completions/   # OpenAI-compatible chat (split: handler/usage/non-streaming/streaming)
    ├── messages/           # Anthropic-compatible messages
    ├── gemini/             # Gemini-compatible generateContent / streamGenerateContent
    ├── models/             # Model listing
    ├── embeddings/         # Embeddings endpoint
    ├── responses/          # OpenAI Responses API
    └── admin/              # Admin dashboard API
        └── api/            # Admin REST API
            ├── accounts.ts       # Account routes (connection-backed)
            ├── account-views.ts  # publicAccountFromConnection
            ├── account-update.ts # applyConnectionPatchToConnection
            ├── account-create.ts # Account creation
            ├── account-import.ts # Account import (CPA + standard)
            ├── account-models.ts # Account model mgmt (rename/toggle/aliases; upstreamId/endpoints provider-driven)
            ├── provider-connections.ts # Provider connection CRUD (split into sub-modules)
            ├── provider-connections-crud.ts       # CRUD routes
            ├── provider-connections-models.ts     # Model management routes
            ├── provider-connections-credentials.ts # Credential sub-resource routes
            ├── provider-connections-test.ts       # Connectivity test
            ├── provider-connections-fetch-models.ts # Model fetch
            ├── provider-presets.ts # Thin route for preset catalog (logic in ~/lib/provider-presets)
            ├── quota.ts          # Quota management
            ├── dashboard.ts      # Dashboard stats
            ├── usage.ts          # Usage stats
            ├── oauth.ts          # OAuth flow (connection-native finalize)
            └── device-flow.ts    # Device flow polling
```

### Provider Connection Architecture

The codebase uses a **Provider Connection-centric** architecture.
`ProviderConnection` is the runtime and persistence source of truth.

- **ProviderConnection**: The truth source for upstream service configuration.
  Stored in `provider-connections.json` (schema v2). Each connection has
  protocol, credentials, models, baseUrl, proxyUrl, modelPrefix, etc.

- **ApiCredential**: Stores active credentials, status, cooldown, quota,
  refresh context. T5.2.5 promoted `quota`, `exhaustedAt`,
  `lastRateLimitReason` from metadata to typed credential fields.

- **Account-managed connections**: `listAccountManagedConnections()` returns the
  connections owned by the accounts admin surface (protocols in
  `PROVIDER_PROTOCOL_MAP`). Create/import/device-flow build them with
  `managedConnectionFromInput()` (`provider-connections/managed-connection.ts`)
  and persist via `upsertProviderConnection` + `persistProviderConnections`.
  All mutations go through connection helpers (`upsertProviderConnection`,
  `removeProviderConnection`, `getMutableProviderConnection`).

- **RouteTarget**: The dispatch unit. `RouteTarget.account` field was deleted
  in T5.2.3. Protocol adapters operate directly on `ProviderConnection` /
  `ApiCredential` (Phase 2 complete).

- **ConnectionMetadata**: Stored in `connection.metadata`, holds
  provider-specific fields (provider, quotaState, settings, credentialExtras,
  OAuth routing keys). Typed readers/writers in `connection-metadata.ts`
  prefer typed connection/credential fields (v2) and fall back to metadata
  (v1 compat).

- **Admin API** (`src/routes/admin/api/`): Account routes operate on
  connections directly via `publicAccountFromConnection(conn)` and
  `applyConnectionPatchToConnection(conn, patch)`. JSON response shape is
  frozen (G1) — identical to pre-refactor.

- **Persistence**: `persistProviderConnections()` writes
  `provider-connections.json` (threaded through the connection mutation
  queue). `accounts.json` is retired — the legacy Account compat layer
  (`src/lib/legacy-accounts/`, `src/lib/account-store.ts`) and the
  accounts.json migration path were removed; `provider-connections.json` is
  the only truth source.

- **Schema v2** (T5.2.5): `provider-connections.json` version bumped from
  1 to 2. V1 files are lazily upgraded on load via
  `upgradeConnectionV1ToV2()`. Promoted fields:
  - `metadata.quotaInfo` → `credential.quota`
  - `metadata.quotaExhaustedAt`/`exhaustedAt` → `credential.exhaustedAt`
  - `metadata.lastRateLimitReason` → `credential.lastRateLimitReason`
  - `metadata.proxyUrl` → `connection.proxyUrl`
  - `metadata.modelPrefix` → `connection.modelPrefix`

## CLI Structure

The CLI uses `citty` with subcommands:

```bash
copilot-api start     # Start the server (default)
copilot-api auth      # Run auth flow without starting server
copilot-api debug     # Show diagnostic info
```

### Start command options

| Option                 | Description                                   | Default    |
| ---------------------- | --------------------------------------------- | ---------- |
| `--port`, `-p`         | Port to listen on                             | 4141       |
| `--verbose`, `-v`      | Enable verbose logging                        | false      |
| `--account-type`, `-a` | Account type (individual/business/enterprise) | individual |
| `--manual`             | Enable manual request approval                | false      |
| `--github-token`, `-g` | Provide GitHub token directly                 | -          |
| `--github-tokens`      | Comma-separated list of tokens                | -          |
| `--tokens-file`        | Path to file with tokens (one per line)       | -          |
| `--claude-code`, `-c`  | Generate Claude Code command                  | false      |
| `--show-token`         | Show tokens in logs                           | false      |
| `--api-key`            | Require Bearer token auth                     | -          |
| `--admin-password`     | Admin dashboard password                      | API_KEY    |
| `--proxy-env`          | Use proxy from environment                    | false      |

## Code Style Guidelines

- **Imports:**\
  Use ESNext syntax. **Always** use absolute imports via `~/*` for `src/*` (configured in `tsconfig.json`).

  ```typescript
  // ✅ Good
  import { state } from "~/lib/state"
  import { HTTPError } from "~/lib/error"

  // ❌ Bad
  import { state } from "./lib/state"
  ```

- **Formatting:**\
  Prettier owns formatting (with `prettier-plugin-packagejson`); `.prettierrc` is the single source of truth. oxlint does not format — it is a correctness linter only, so the two never fight. Use `bun run format` to auto-fix formatting and `bun run lint` to auto-fix lint issues; CI enforces both `lint:all` and `format:check`. Do not add formatting rules to `.oxlintrc.json` — they would duplicate `.prettierrc` and silently diverge from it.

- **Types:**\
  Strict TypeScript (`strict: true`). **Avoid** **`any`** — use explicit types and interfaces.

- **Naming:**\
  `camelCase` for variables/functions, `PascalCase` for types/classes/interfaces.

- **Error Handling:**\
  Use explicit error classes (see `src/lib/error.ts`). Never swallow errors silently.

- **Unused:**\
  Unused imports/variables are errors (`noUnusedLocals`, `noUnusedParameters`).

- **Switches:**\
  No fallthrough in switch statements.

- **Modules:**\
  Use ESNext modules, **no CommonJS** (`require`/`module.exports`).

- **Functions:**\
  Keep params ≤5 (oxlint rule `max-params`). Extract options into an object if needed.

- **Function length:**\
  Lint enforces reasonable line limits (except in tests).

- **Temporary scripts files:**\
  Write all temporary/scratch scripts and files to the `temp/` directory (already gitignored), never to the repository root. Do not create root-level `.tmp_*`, `temp_*`, or similar scratch files. This keeps the working tree clean and avoids polluting `git status`.

- **Private server operations:**\
  Keep server investigation reports, deployment validation documents, and command output logs in ignored `temp/`; do not commit them. Do not upload documentation or scratch files to servers. Deploy only files needed to run the service, and remove any necessary temporary deployment payload after use. Never commit credentials, private infrastructure addresses, or personal filesystem paths. Keep automated regression tests in the repository.

## Testing Patterns

- **Test runner:** Bun's built-in test runner

- **Location:** `tests/*.test.ts`

- **Naming:** `*.test.ts`

- **Imports:** Use `~/*` for src imports

- **Patterns:**
  - Use `describe`/`test`/`expect` from `bun:test`

  - Test edge cases and error conditions

  - Use Zod schemas for validation tests (see `tests/anthropic-request.test.ts`)

  - Test both streaming and non-streaming paths

```typescript
import { describe, test, expect } from "bun:test"

describe("feature name", () => {
  test("should do something", () => {
    expect(result).toBe(expected)
  })
})
```

## Key Patterns & Conventions

### State Management

Global state is stored in `src/lib/state.ts` using a singleton pattern. Access via `state` import:

```typescript
import { state } from "~/lib/state"

// Read
const token = state.githubToken
const models = state.models

// Write
state.manualApprove = true
```

### Error Handling

Use `HTTPError` for upstream errors and `forwardError` for responses:

```typescript
import { HTTPError, forwardError } from "~/lib/error"

try {
  const response = await fetch(url)
  if (!response.ok) {
    throw new HTTPError("Request failed", response, await response.text())
  }
} catch (error) {
  return forwardError(c, error)
}
```

### Rate Limiting

The adaptive rate limiter in `src/lib/rate-limit.ts`:

- Allows burst of 8 requests

- Spaces requests 250ms apart

- Increases backoff exponentially on 429s (max 60s)

- Respects `Retry-After` headers

```typescript
import {
  checkRateLimit,
  reportUpstreamRateLimit,
  reportUpstreamSuccess,
} from "~/lib/rate-limit"

await checkRateLimit(signal)
// ... make request ...
if (response.status === 429) {
  await reportUpstreamRateLimit(response)
} else {
  await reportUpstreamSuccess()
}
```

### Authentication

API key auth is handled in `src/lib/request-auth.ts` as Hono middleware:

```typescript
import { requireApiKey } from "~/lib/request-auth"

server.use("*", requireApiKey)
```

### Multi-account Support

Accounts are managed as **Provider Connections** in
`src/lib/provider-connections/`. Each account-managed connection has:

- `protocol`: Native protocol (e.g. `copilot-native`, `windsurf-native`)
- `credentials[0].value`: Active token (Copilot JWT, API key, etc.)
- `credentials[0].context`: Refresh context (githubToken, refreshToken, etc.)
- `name`: Display name

```typescript
import {
  getFirstAvailableAccountManagedConnection,
  listAccountManagedConnections,
} from "~/lib/provider-connections"

// List account-managed connections
const accounts = listAccountManagedConnections()

// Active account selection (first enabled connection by priority)
const connection = getFirstAvailableAccountManagedConnection()
```

### Request Translation

Same-endpoint requests use their existing protocol adapter. Cross-endpoint
requests use the typed request/result IR and incremental stream events in
`src/services/ir/`; Chat Completions is an external wire format, not the
translation hub. See `docs/translation-conventions.md` for the current rules.

- `src/services/ir/` — shared semantic types, feature inspection, capability
  preflight, loss records and incremental stream events

- `src/services/ir/codecs/` — Chat, Messages, Responses and Gemini wire codecs

- `src/services/protocols/` — upstream adapters and the cross-endpoint wrappers

- `src/routes/chat-completions/normalize.ts` — OpenAI payload normalization

- `src/services/protocols/{chat-via-messages,chat-via-responses,messages-via-chat,responses-via-chat}.ts`
  — cross-protocol adapters with prompt-cache breakpoints, structured stream
  twins or memory traces; `chat-via-responses` also binds the Codex/xAI native
  adapters' Chat method to the shared Responses translation

- `src/services/protocols/wire-pairs.ts` — the table-driven path for the
  remaining combinations (messages↔responses and all Gemini directions). Each wire contributes one
  decode/encode codec; `createTranslatedCall` is the single place that plans
  the translation, runs the capability preflight and dispatches. Prefer adding
  a `WireSpec` entry over writing another hand-rolled wrapper

- `src/routes/gemini/` — Gemini `generateContent` / `streamGenerateContent`
  (`POST /v1beta/models/{model}:{action}`). The method name, not a body field,
  selects streaming; `stream` is synthesized before dispatch

- `src/services/search/` — proxy-side web search. When the client asks for
  search and the target wire cannot carry it (only `chat` cannot), the proxy
  injects its own `web_search` tool, executes each call through a
  search-capable account (codex first) and loops up to 6 rounds. Native
  search on a messages/responses/gemini target is passed through untouched.
  `SEARCH_ORCHESTRATION=0` disables it. Read
  `docs/protocol-translation-pitfalls.md` §6 before changing it

> **Before touching any of these, read
> [`docs/protocol-translation-pitfalls.md`](docs/protocol-translation-pitfalls.md).**
> It records semantic boundaries and regressions for the Chat, Messages and
> Responses matrix. Preserve those behaviors or explicitly revise their
> capability and loss contracts with tests.

## Important Gotchas

### 1. Billing Header Stripping

Anthropic requests may include `x-anthropic-billing-header` in the system message. This **must** be stripped before forwarding to Copilot:

```typescript
// Applied by the Messages request codec before forwarding to Copilot
if (system.includes("x-anthropic-billing-header:")) {
  system = system.split("\n\n").slice(1).join("\n\n")
}
```

### 2. Thinking Blocks

Anthropic's `thinking` blocks in assistant messages must be:

- Retained as separate IR blocks; a target requiring signed thinking receives
  only blocks with a signature valid for the unchanged text and issuer

- New response blocks are preserved for client output

- Converted to OpenAI's `reasoning_text` field

Reasoning arrives under three spellings — `reasoning_text`, `reasoning_content`,
`reasoning` — and streaming and non-streaming paths must accept the same set.
Only signed thinking can round-trip back to an Anthropic upstream, and a
signature is only valid for the exact text it was issued for, so a turn with
several thinking blocks must keep them separate (`reasoning_details`). See
[`docs/protocol-translation-pitfalls.md`](docs/protocol-translation-pitfalls.md)
§2.2, §3.4 and §3.5.

### 3. Model Name Normalization

Claude model names with numeric snapshot suffixes are normalized:

- `claude-sonnet-4-20250514` → `claude-sonnet-4`

- `claude-sonnet-4-6` → stays as-is (minor version)

- `claude-sonnet-4-x` → stays as-is (non-numeric)

### 4. Token Refresh

Copilot tokens expire and must be refreshed. The refresh logic is
connection-native:

- `src/services/copilot/token-refresh.ts`: `refreshCopilotTokenForConnection(conn)`
  and `scheduleConnectionTokenRefresh(connId, seconds)` operate directly on
  `ProviderConnection`.
- `src/services/providers/credential-refreshers.ts`: wires the per-provider
  refreshers into the lib registry (`lib/provider-connections/credential-refresher`).
  They resolve the connection ID from `credential.context.accountId` or
  `credential.id`, then call connection-native refresh functions.
- `src/lib/initiator-header.ts`: initiator inference (client request → agent/user)
  lives here, not in a provider — every route needs it.
- `src/services/oauth/refresh-scheduler.ts`: `scheduleOAuthRefreshForConnection(conn)`
  schedules OAuth token refresh by connection.
- Handles refresh failures gracefully (sets `credential.status = "auth_error"`)
- Startup iterates account-managed connections for Copilot initialization

### 5. Signal Propagation

Always pass `AbortSignal` through async operations:

- Allows request cancellation

- Prevents memory leaks

- Required for rate limiter

```typescript
async function doSomething(signal?: AbortSignal) {
  await checkRateLimit(signal)
  const response = await fetch(url, { signal })
}
```

### 6. Path Aliases

**Always** use `~/*` for imports from `src/`. Relative imports are discouraged:

```typescript
// ✅ Good
import { PATHS } from "~/lib/paths"

// ❌ Avoid
import { PATHS } from "../../lib/paths"
```

### 7. Environment Variables

Key environment variables (see `.env.example`):

- `PORT` — Server port (default: 4141)

- `API_KEY` — Bearer token for API auth

- `ADMIN_PASSWORD` — Admin dashboard password

- `GITHUB_TOKEN` — Skip auth with provided token

- `ACCOUNT_TYPE` — individual/business/enterprise

- `HTTP_PROXY`/`HTTPS_PROXY` — Proxy configuration

### 8. Data Directory

User data (tokens, logs, stats) is stored in:

- **Linux/macOS:** `~/.local/share/copilot-api`

- **Windows:** `%APPDATA%/copilot-api`

Paths are defined in `src/lib/paths.ts`.

### 9. Connection-Level Proxy (Bun)

The runtime is Bun, and only two proxy switches actually take effect:

- the process-wide `HTTPS_PROXY` / `HTTP_PROXY` environment variables, and
- an explicit `proxy` field in the `fetch` init (a Bun extension).

`initProxyFromEnv()` in `src/lib/proxy.ts` installs an undici global dispatcher,
which is a no-op under Bun — so a connection-level proxy must be threaded into
every upstream call. Use `connectionFetchInit(connection, init)`
(`src/services/protocols/shared.ts`) for protocol adapters, or `oauthFetch` /
`withProxyUrl` (`src/services/oauth/fetch.ts`) elsewhere. Both read
`getConnectionProxyUrl(connection)` (`connection.proxyUrl`, falling back to
`metadata.proxyUrl`).

The failure mode is silent: a forgotten proxy still succeeds by connecting
directly, so `tests/connection-proxy-wiring.test.ts` asserts the outgoing
`init.proxy` for every adapter and statically fails any file under
`src/services/protocols/` that calls bare `fetch` without a proxy helper.
Endpoint connections set the field
through `POST/PUT /admin/api/provider-connections` (the `proxyUrl` field is also
honoured by `/fetch-models`, the connectivity test and export/import);
account-managed connections get it from the sign-in flow or a
`settings.proxyUrl` account patch.

### 10. Vendor Client Whitelists (Kimi Coding)

Some vendors serve a subscription's key only to clients they recognize, by the
request's `User-Agent` (Kimi Code's `/coding` endpoint: Kimi CLI, Claude Code,
Roo Code, Kilo Code …; anything else gets `403 agent not allowed` or a `429`
that only looks like a rate limit). A preset states the headers its vendor asks
for in `ProviderPreset.headers` (`src/lib/provider-presets/types.ts`), the
connection editor fills its editable "custom headers" rows from them, and the
connection stores them in `connection.headers`, which every adapter sends
through `buildBaseHeaders`.

The probes must send the same headers as the saved connection — otherwise
"Fetch models" and the connectivity test disagree with real traffic. Both
`/admin/api/provider-connections/fetch-models` and `probeModelsEndpoint`
(`src/routes/admin/api/provider-connections-helpers.ts`) put the connection's
headers on their probe. Device fingerprints (`X-Msh-Device-*`) are per-machine
and are deliberately not preset values.

Preset model lists are vendor data that drifts: Kimi retired the whole
`kimi-k2` series and `kimi-latest`, so a preset listing them hands a new
connection models the upstream answers `model not found` for. The vendor's own
current lists are `platform.kimi.ai/docs/models` (open platform) and
`kimi.com/code/docs/en` (Kimi Code's four IDs);
`tests/kimi-preset-models.test.ts` fails when a first-party Kimi preset lists a
retired ID, and its `RETIRED_KIMI_IDS` needs the new ID added when the vendor
retires another.

## CI/CD

The CI workflow (`.github/workflows/ci.yml`) runs on push/PR:

1. Install dependencies (`bun install`)
2. Lint (`bun run lint:all`)
3. Type check (`bun run typecheck`)
4. Test (`bun test`)
5. Build (`bun run build`)

## Common Tasks

### Add a provider

Read [`docs/provider-modules.md`](docs/provider-modules.md). Providers are
internal modules assembled by `src/services/providers/builtins.ts`.

1. Declare pure metadata (descriptor, protocol and OAuth account classification)
   in `src/lib/provider-descriptors/<id>.ts`, then add its contribution to
   `src/lib/provider-metadata.ts`. ID/protocol types and descriptor indexes derive
   from this single catalog; do not add a second identity or descriptor list.
2. Add `src/services/providers/modules/<id>.ts` with its adapter, runtime factory,
   login strategy and refresh hooks, then register its factory in `builtins.ts`.
3. Add the account descriptor/UI fields and provider-specific tests. OAuth runtimes
   can receive model discovery, fallback and quota operations directly.

The admin UI needs no edit for a standard provider: its icon comes from
`descriptor.icon` (a brand name in `BRAND_ICON_MAP` or a Lucide name), its quota
card from the typed `allowance.windows` the fetcher returns, and OAuth callback
text falls back to the shared wording. Add `pages/js/i18n.js` keys only for
wording that really differs, and a `quota.window.<id>` label for a new window id.
How an upstream must be treated during cross-wire translation goes in its
adapter's `translation` traits, never a protocol check in `wire-pairs.ts`.

Do not add provider-specific branches to the runtime/protocol initialization
functions or OAuth login/refresh dispatch tables. Shared IR translation remains
outside provider modules. Fixed callback servers and other special capabilities
may still require explicit integration; see the module guide.

OAuth exchange returns a detached connection; host finalization owns registration,
identity merging and persistence. Module refreshAuth returns ProviderAuthUpdate.
Use prepareOAuthRefresh to adapt existing bundle decoders on an isolated draft;
never replace a live Connection with a refresh snapshot. Declare shared login and
credential-creation completion work through afterAuthentication.

### Add a new route

1. Create handler in `src/routes/your-feature/handler.ts`
2. Create route file in `src/routes/your-feature/route.ts`
3. Register in `src/server.ts`
4. Add tests in `tests/your-feature.test.ts`
5. If the route needs admin authentication, mount under `adminApiRoutes` in `src/routes/admin/api/`

### Add a new CLI option

1. Add to `args` object in `src/start.ts`
2. Pass to `runServer()` function
3. Use in server logic
4. Update README.md

### Add error handling

1. Create error class in `src/lib/error.ts` (if needed)
2. Throw with context
3. Handle in route with `forwardError(c, error)`

### Modify rate limiting

Edit `src/lib/rate-limit.ts`:

- `DEFAULT_INTERVAL_MS` — Time between requests

- `DEFAULT_BURST` — Allowed burst size

- `MAX_BACKOFF_MS` — Maximum backoff duration

## Testing Checklist

Before committing changes:

- [ ] Run `bun test` — all tests pass

- [ ] Run `bun run typecheck` — no type errors

- [ ] Run `bun run lint` — no lint errors

- [ ] Run `bun run format:check` — formatting is Prettier-clean (enforced in CI)

- [ ] Run `bun run knip` — no unused exports or dependencies (enforced in CI)

- [ ] Update tests for new functionality

- [ ] Check for breaking changes in translation logic

## Debugging Tips

1. **Enable verbose logging:** `bun run dev -- --verbose`
2. **Show tokens:** Add `--show-token` flag
3. **Check debug info:** `bun run debug` or `bun run debug --json`
4. **Inspect state:** Import `state` from `~/lib/state` and log it
5. **Test rate limiter:** Use `resetAdaptiveRateLimiterForTest()` in tests
