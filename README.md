# Copilot API Proxy

> [!WARNING]
> This is a reverse-engineered proxy of GitHub Copilot API. It is not supported by GitHub, and may break unexpectedly. Use at your own risk.

> [!WARNING]
> **GitHub Security Notice:**  
> Excessive automated or scripted use of Copilot (including rapid or bulk requests, such as via automated tools) may trigger GitHub's abuse-detection systems.  
> You may receive a warning from GitHub Security, and further anomalous activity could result in temporary suspension of your Copilot access.
>
> GitHub prohibits use of their servers for excessive automated bulk activity or any activity that places undue burden on their infrastructure.
>
> Please review:
>
> - [GitHub Acceptable Use Policies](https://docs.github.com/site-policy/acceptable-use-policies/github-acceptable-use-policies#4-spam-and-inauthentic-activity-on-github)
> - [GitHub Copilot Terms](https://docs.github.com/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot)
>
> Use this proxy responsibly to avoid account restrictions.

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/E1E519XS7W)

---

**Note:** If you are using [opencode](https://github.com/sst/opencode), you do not need this project. Opencode supports GitHub Copilot provider out of the box.

---

## Project Overview

A reverse-engineered proxy for the GitHub Copilot API that exposes it as an OpenAI and Anthropic compatible service. This allows you to use GitHub Copilot with any tool that supports the OpenAI Chat Completions API or the Anthropic Messages API, including to power [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview).

## Features

- **OpenAI & Anthropic Compatibility**: Exposes GitHub Copilot as an OpenAI-compatible (`/v1/chat/completions`, `/v1/models`, `/v1/embeddings`) and Anthropic-compatible (`/v1/messages`) API.
- **Claude Code Integration**: Easily configure and launch [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview) to use Copilot as its backend with a simple command-line flag (`--claude-code`).
- **Usage Dashboard**: A web-based dashboard to monitor your Copilot API usage, view quotas, and see detailed statistics.
- **Adaptive Rate Limiter**: Built-in concurrent-friendly limiter that automatically smooths bursts and adapts to upstream `429` responses.
- **Manual Request Approval**: Manually approve or deny each API request for fine-grained control over usage (`--manual`).
- **Token Visibility**: Option to display GitHub and Copilot tokens during authentication and refresh for debugging (`--show-token`).
- **Flexible Authentication**: Authenticate interactively or provide a GitHub token directly, suitable for CI/CD environments.
- **Support for Different Account Types**: Works with individual, business, and enterprise GitHub Copilot plans.

### Google AI Studio (experimental)

In **Account Connections → Add Account**, choose **Google AI Studio**. This
provider uses the signed-in Playground, not a Gemini API key. Sign in at
`aistudio.google.com`, open Developer Tools → Network, send a message, and copy
the **complete Cookie request header** from `GenerateContent`. Paste that value
into the account's Cookie field; a single cookie or the Authorization header is
not sufficient. The default Google account (`authuser=0`) is used. Treat this
Cookie as an account password; never share it. Global Google Cookie rotations
returned by upstream responses are saved automatically, including on error
responses. The existing ten-minute model refresh also provides opportunities
to receive these updates; this cannot guarantee that Google renews the session.
Expired or revoked logins still require fresh cookies: Cookie-only credentials
cannot perform Chrome OAuth login recovery. An optional per-account proxy applies
to all upstream requests, including verification images.

The implementation is pure Bun: no Go executable, installed browser, or helper
service is needed. It discovers the account's full Playground model catalog,
including paid models, upstream aliases, capabilities and access requirements.
GenerateContent text models are enabled according to the account's Free / Pro /
Ultra / Plus entitlement; paid status alone does not hide a model. Other routes
and models requiring unavailable entitlements remain in the account model list,
disabled and without callable endpoints. Refresh the account's models to update
the catalog; existing manual disables are preserved, so re-enable a newly eligible
model if necessary. No model IDs (including future Gemini versions) are injected
into the catalog. Generation rechecks entitlement and sends the upstream tier
header. The provider speaks native Gemini; the shared translation layer also serves Chat Completions,
Messages, and Responses, both streaming and non-streaming. Text, inline/file
media, function calls/results, search, and signed thinking have wire codecs.
Live, generated images/audio/video, Interactions, uploads, strict tool choice,
and schema keywords outside the supported Gemini subset are not implemented;
unsupported request fields fail explicitly rather than being silently dropped.

Each generation initializes Google's WAA verification and adds about three
seconds of settling time, plus network latency. Free quotas and account/region
eligibility still apply; this provider does not bypass a `429` or guarantee every
challenge will pass. The runtime incorporates MIT-licensed assets from
[AIStudio2API](https://github.com/Mag1cFall/AIStudio2API) (attribution bundled with
the assets). It executes Google's hash-checked interpreter in `node:vm` for
compatibility; **`node:vm` is not a security sandbox**. This reverse-engineered
integration may break when the website changes.

### Additional account providers

Use **Account Connections → Add Account** for the native integrations below.
The existing endpoint presets remain available for key-only connections. Native
connectors read quota where the upstream exposes it; they do not claim login
rewards or perform daily check-ins.

For a remote server, authorize WorkBuddy in your own browser via its device
flow. Raccoon, CodeArts, Meoo and Trae use browser authorization with a pasted
callback: if the loopback page cannot load, copy the **full callback URL** from
the address bar back into the dashboard. No server callback port needs to be
published. Use HTTPS for the admin dashboard when providing callback URLs,
cookies or keys. Providers whose upstream only offers a web session (DuMate,
InkStone, Astron Studio, WPS Lingxi) can instead be signed in with the built-in
**scan sign-in**: the proxy opens the vendor login page in a temporary headless
Chromium on the proxy host, shows the QR code in the dashboard, and stores the
captured session. Pasting the cookie by hand stays available as a fallback.

| Provider              | How to connect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SenseTime Raccoon     | Browser OAuth or manual callback. A read-only desktop credential import is also available via the admin API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Huawei CodeArts       | Huawei Cloud OAuth; the connector refreshes the STS credential and signs requests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Baidu DuMate          | Scan sign-in in the dashboard, or paste your signed-in console Cookie; the connector exchanges it for a short-lived model token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| InkStone Token Plan   | Provide a plan API key, a console session for quota, or both. Key creation is opt-in at account setup; keys are never deleted. Scan sign-in supplies the console session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| iFlytek Astron Studio | Scan sign-in, a model bearer, or the Cookie request header from `agent.xfyun.cn` (`account_id` and `token` or `ssoSessionId`). Reading a desktop credential on the proxy host is optional. Uses native Responses.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| WPS Lingxi            | Scan sign-in, or paste your `wps_sid` cookie. Requests use Lingxi's session/run protocol, not a generic Chat Completions URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Amazon Quick          | Unofficial. Browser sign-in with two pasted addresses (`/callback?nonce=…`, then `/?code=…`), or tick "Import the Amazon Quick desktop sign-in" to use the desktop app on the server (Windows Credential Manager tokens, written back on refresh; elsewhere the app's `quickwork-agent` backend). Models are Quick's modes (`quick-fast`, `quick-balanced`, `quick-smart`, `quick-advanced`). Client tools ride a streamed text convention; native tool calls, cut-off calls and bad arguments are recovered. A follow-up continues the account's Quick thread and sends only the new messages: exact prefix, then our last reply plus the three messages before it, then a session header (`x-session-id`, `session_id`, …) whose tool results answer this thread's calls; entries (hashes and ids only) persist in `aws-quick-threads.json` for 24 h. Large images go through Quick's attachment upload; Claude Code permission reviews keep their full policy; a usage limit fails fast with 429 + `Retry-After` until the buckets refill; `quick-advanced` falls back to smart on plans without it. Adapted from magpie-aws-quick (MIT, `dist/MAGPIE-AWS-QUICK-LICENSE.txt`). |
| Meoo Project Gateway  | Use Meoo OAuth or an existing project AK. This is the model gateway, not the separate Meoo Agent product.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Doubao Work           | The desktop integration is temporarily disabled. Saved accounts are retained. Volcengine Ark / Doubao API connections are unaffected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

WorkBuddy uses the existing CodeBuddy CN / international account cards. API keys
belong to one region. Refresh the account's models to discover image generators
and their paired editors, then use `/v1/images/generations` or `/v1/images/edits`.
ModelScope continues to use its endpoint connection and access token.
For browser and desktop credentials, only use accounts and profiles you control;
the connectors and upstream capabilities may change independently.

### Reversible upstream redaction

Optional content redaction replaces recognized credentials, home-directory prefixes
and configured literal words before provider execution. Client responses and tool
arguments are restored, including placeholders split across streaming chunks.
For example, `/home/alice/project/src` becomes `/home/user0_…/project/src`: the
project-relative path is preserved, and `alice` in ordinary prose is unchanged.
When a username contains spaces, quote the path itself or list its exact home
prefix in `homePrefixes`. In bare text without a path boundary, words after the
first segment may be prose, so they are left unchanged.

```bash
UPSTREAM_REDACTION='{"enabled":true,"words":["internal.example"],"homePrefixes":["/srv/private-user"]}' bun run start
```

All options are optional: `enabled` defaults to `false`, `secrets`, `homePaths` and `wordsEnabled`
default to `true`, and `words`/`homePrefixes` default to empty lists. Extra entries
are exact, case-sensitive strings, not user-supplied regular expressions. The
same configuration is available as `settings.redaction` in the system-config
admin API. Open **Access & Security → Content Redaction** (`/admin#redaction`)
for the dedicated Rules (default), Preview and Diagnostics tabs. The flow's
endpoints show inferred client applications and actual upstream connection/model
metadata from retained requests, independently of unsaved rule drafts. Select
either endpoint to filter requests, or expand additional endpoints. Moving dots
illustrate the masking boundary; they are not per-request traffic pulses.
The animation supports manual pause and reduced-motion preferences, stops when
redaction is disabled and pauses when hidden. No local inference model is loaded.
The Rules tab's master switch
controls `enabled`, with independent Credentials (`secrets`), Home directories
(`homePaths`, including extra prefixes) and Custom literal words (`wordsEnabled`)
switches. Edit the words and extra directory prefixes in the multiline fields,
one entry per line. Blank lines and surrounding whitespace are ignored; commas
and regex symbols remain literal text. Each list allows up to 100 entries of
2–1024 characters. Fields remain editable while redaction is off. Turning off
a switch does not clear its configured lists. Save to apply
to new requests. Persisted settings override environment defaults. Do not combine it
with the legacy, irreversible `SENSITIVE_WORDS` filter.

The Preview tab processes text or JSON with unsaved rules on explicit submission
to the authenticated admin backend, without calling a provider, saving the input
or changing settings. Preview input and results clear on navigation. Recent
diagnostics retain only the latest 100 finished, redaction-enabled requests in
memory: unique-value counts by category/source, cumulative text-masking time,
restoration replacements, canonical client labels and attempted upstream names,
protocols and models. Raw user agents, IPs and caller identifiers are not retained.
Restart clears them. Metadata refreshes every 2.5 seconds while
the redaction page is visible, without resetting unsaved rules. The totals cover
only the retained window, not all-time usage. Preview calls do not enter these diagnostics. Rule-based
protection is not a guarantee that every sensitive value will be recognized.
Saving rules changes only redaction settings and does not reset diagnostic expiry
or overwrite other system preferences; System Settings links to this page.

Streaming anomaly diagnostics are always-on and separate from temporary debug
sessions. Chat, Messages, Responses, Gemini and Responses WebSocket turns keep
bounded in-memory evidence; only suspected repetition, malformed/broken streams
and other anomalies produce short-lived private incident files. Normal turns
are discarded, and forwarding is never modified. Set `STREAM_DIAGNOSTICS=0` to
disable this recorder. See [stream diagnostics](docs/stream-diagnostics.md) for
privacy boundaries, limits and administrator-only retrieval endpoints.

Actual request inspection is a separate, administrator-only, **default-off**
five-minute opt-in session. It keeps at most 100 captures in memory with an
8 MiB total and 128 KiB per-record retained-text budget (UTF-16 bytes, excluding
JavaScript object overhead); oversized content is explicitly marked truncated.
No inspection content is persisted. Requests show masked outbound bodies and
placeholder categories by default, focused on changed text with JSON locations
and message roles. Unchanged text parts are folded; text longer than 600
characters shows merged windows of 120 characters on each side of known
placeholders. Expand any text or the complete retained payload on demand.
A separate explicit Reveal request fetches
the received input and original mapping values. The input is the received
pretranslation payload, not a reconstruction of the outbound wire request.
After Reveal, the side-by-side view reconstructs outbound excerpts using the
retained mappings; it is explicitly NOT the pretranslation client request.
Confirmed HTTP sends are distinguished from adapter-stage fallbacks (including
CLI/binary transports); retries and failover attempts remain separate. Clear,
disable and expiry also revoke captures still in flight. Leaving or hiding the
page clears browser detail, not the server opt-in session. Unrecognized secrets
may remain in captured bodies: enable only while troubleshooting and clear after use.

Mappings are isolated by authenticated user (a shared legacy API key is one
caller). Anonymous requests have request-local mappings only. Responses restore
only mappings admitted by their current request or inherited from that caller's
`previous_response_id`. Completed Responses retain their mapping references so
chained turns can restore paths from upstream history even when the new input
does not repeat them. Unresolved placeholders in tool inputs are rejected with
an explicit error asking for the original context, rather than passed to the
agent for execution; unknown placeholders in ordinary text remain opaque.
Signed reasoning that was
restored to the client is cached alongside its exact upstream content and issuer:
later requests replay the original bytes rather than invalidating the signature.
Edited signed content, missing restoration context or a different issuer is
rejected instead of being sent unsafely. State is memory-only, with a one-hour
idle lifetime. The recovery-cache budget is 16 MiB globally and 2 MiB / 1024
items per caller (placeholders, response references and signed replay combined). Least-recently-used
history may expire earlier under pressure; entries used by in-flight requests
are protected from eviction. If protected state alone exceeds capacity, the
request fails explicitly rather than leaking content. After restart or expiry, replay original
input or start a new conversation if signed restored history cannot be replayed.
Multi-instance deployments need sticky routing for this feature.

Claude Code CLI remains supported: caller content is masked before stdin,
MCP tool definitions, continuation messages and resumed tool results are built.
This is **content protection, not an egress firewall**. It does not inspect the
CLI's internally generated system context/telemetry, redact upstream authentication
headers, OCR images, transcribe audio, or sanitize local logs. Built-in credential
patterns are deliberately conservative and do not identify every possible secret;
use explicit `words` for sensitive values they do not recognize.

Masking uses deterministic rules, not a local inference model. Recognized formats
include Google API keys, AWS temporary access key IDs, xAI, Hugging Face, Groq,
npm, PyPI and Stripe live keys, in addition to the existing credential patterns.
Unquoted code calls and colon-delimited type/field references are not treated as
literal passwords; quoted credential literals and `.env` assignments remain covered.
Protocol identifiers (including tool namespaces/MCP server names), tool selection
and stream settings are preserved. In tool and structured-output definitions,
only description text is masked: schema property names, enums, constants,
defaults, examples and grammars stay unchanged. Do not put real secrets in those
structural literals. Actual tool arguments and results are still content, even
when their fields have protocol-like names such as `namespace` or `stream_options`.

## Demo

https://github.com/user-attachments/assets/7654b383-669d-4eb9-b23c-06d7aefee8c5

## Prerequisites

- Bun (>= 1.2.x)
- GitHub account with Copilot subscription (individual, business, or enterprise)

## Installation

To install dependencies, run:

```sh
bun install
```

## Using with Docker

Build image

```sh
docker build -t copilot-api .
```

Run the container

```sh
# Create a directory on your host to persist the GitHub token and related data
mkdir -p ./copilot-data

# Run the container with a bind mount to persist the token
# This ensures your authentication survives container restarts

docker run -p 4141:4141 -v $(pwd)/copilot-data:/root/.local/share/copilot-api copilot-api
```

> **Note:**
> The GitHub token and related data will be stored in `copilot-data` on your host. This is mapped to `/root/.local/share/copilot-api` inside the container, ensuring persistence across restarts.

### Docker with Environment Variables

You can pass the GitHub token directly to the container using environment variables:

```sh
# Build with GitHub token
docker build --build-arg GH_TOKEN=your_github_token_here -t copilot-api .

# Run with GitHub token
docker run -p 4141:4141 -e GH_TOKEN=your_github_token_here copilot-api

# Run with additional options
docker run -p 4141:4141 -e GH_TOKEN=your_token copilot-api start --verbose --port 4141
```

### Docker Compose Example

```yaml
version: "3.8"
services:
  copilot-api:
    build: .
    ports:
      - "4141:4141"
    environment:
      - GH_TOKEN=your_github_token_here
    restart: unless-stopped
```

The Docker image includes:

- Multi-stage build for optimized image size
- Non-root user for enhanced security
- Health check for container monitoring
- Pinned base image version for reproducible builds

## Using with npx

You can run the project directly using npx:

```sh
npx copilot-api@latest start
```

With options:

```sh
npx copilot-api@latest start --port 8080
```

For authentication only:

```sh
npx copilot-api@latest auth
```

## Command Structure

Copilot API now uses a subcommand structure with these main commands:

- `start`: Start the Copilot API server. This command will also handle authentication if needed.
- `auth`: Run GitHub authentication flow without starting the server. This is typically used if you need to generate a token for use with the `--github-token` option, especially in non-interactive environments.
- `check-usage`: Show your current GitHub Copilot usage and quota information directly in the terminal (no server required).
- `debug`: Display diagnostic information including version, runtime details, file paths, and authentication status. Useful for troubleshooting and support.

## Command Line Options

### Start Command Options

The following command line options are available for the `start` command:

| Option         | Description                                                                   | Default    | Alias |
| -------------- | ----------------------------------------------------------------------------- | ---------- | ----- |
| --port         | Port to listen on                                                             | 4141       | -p    |
| --verbose      | Enable verbose logging                                                        | false      | -v    |
| --account-type | Account type to use (individual, business, enterprise)                        | individual | -a    |
| --manual       | Enable manual request approval                                                | false      | none  |
| --github-token | Provide GitHub token directly (must be generated using the `auth` subcommand) | none       | -g    |
| --claude-code  | Generate a command to launch Claude Code with Copilot API config              | false      | -c    |
| --show-token   | Show GitHub and Copilot tokens on fetch and refresh                           | false      | none  |
| --proxy-env    | Initialize proxy from environment variables                                   | false      | none  |

### Auth Command Options

| Option       | Description               | Default | Alias |
| ------------ | ------------------------- | ------- | ----- |
| --verbose    | Enable verbose logging    | false   | -v    |
| --show-token | Show GitHub token on auth | false   | none  |

### Debug Command Options

| Option | Description               | Default | Alias |
| ------ | ------------------------- | ------- | ----- |
| --json | Output debug info as JSON | false   | none  |

## API Endpoints

The server exposes several endpoints to interact with the Copilot API. It provides OpenAI-compatible endpoints and now also includes support for Anthropic-compatible endpoints, allowing for greater flexibility with different tools and services.

### OpenAI Compatible Endpoints

These endpoints mimic the OpenAI API structure.

| Endpoint                    | Method | Description                                               |
| --------------------------- | ------ | --------------------------------------------------------- |
| `POST /v1/chat/completions` | `POST` | Creates a model response for the given chat conversation. |
| `GET /v1/models`            | `GET`  | Lists the currently available models.                     |
| `POST /v1/embeddings`       | `POST` | Creates an embedding vector representing the input text.  |

### Anthropic Compatible Endpoints

These endpoints are designed to be compatible with the Anthropic Messages API.

| Endpoint                         | Method | Description                                                  |
| -------------------------------- | ------ | ------------------------------------------------------------ |
| `POST /v1/messages`              | `POST` | Creates a model response for a given conversation.           |
| `POST /v1/messages/count_tokens` | `POST` | Calculates the number of tokens for a given set of messages. |

### Cross-Protocol Translation

The proxy transparently converts between protocols when the upstream connection
does not natively speak the requested API — both directions are supported:

| Request route          | Native (passthrough)    | Fallback (auto-translated)                          |
| ---------------------- | ----------------------- | --------------------------------------------------- |
| `/v1/messages`         | `createMessages`        | Anthropic → Chat Completions (`messages-via-chat`)  |
| `/v1/chat/completions` | `createChatCompletions` | Chat Completions → Anthropic (`chat-via-messages`)  |
| `/v1/responses`        | `createResponses`       | Responses → Chat Completions (`responses-via-chat`) |

Native passthrough is always preferred when the upstream implements the
matching protocol; translation only kicks in as a fallback (e.g. a
`claude-native`/`anthropic-compatible` connection serving `/v1/chat/completions`,
or an `openai-compatible` connection serving `/v1/messages`).

Notes on translation fidelity:

- **Thinking/reasoning** is carried across both directions. Historical
  assistant thinking is preserved for non-Copilot upstreams (DeepSeek thinking
  mode + tool calls requires the `reasoning_content` round-trip); Copilot's
  native path keeps stripping it. `reasoning_effort` maps to Anthropic
  `thinking: adaptive` + `output_config.effort` (narrowed to low/medium/high),
  and Anthropic `thinking` maps to `reasoning_effort`.
- **Dropped with no equivalent** (documented loss): `n`, `seed`, `logprobs`,
  `logit_bias`, `frequency/presence_penalty`, `response_format`
  (`json_object`/`json_schema`), `stream_options`.
- **Historical unsigned reasoning** is stripped in the chat → messages
  direction (Claude rejects unsigned thinking blocks); only signed reasoning
  round-trips.
- **Remote image URLs** are not translated (Anthropic only accepts base64);
  base64 `data:` URLs are.
- Anthropic `max_tokens` is required; when the client omits it the proxy
  defaults to 64000.

### Claude Accounts as an Upstream

A `claude-native` connection is a signed-in Claude subscription (Pro/Max), not
an API key. It has two transports:

| Transport       | How it works                                                                                                                                                                  | When it is used                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `cli` (default) | Drives the genuine local `claude` binary: the turn is rendered into a user message, the caller's tools are bridged in over MCP, and tool results resume the same CLI process. | Automatically, when a `claude` binary is on `PATH` (or in `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`). |
| `http`          | Replays the OAuth token against `api.anthropic.com` with a Claude Code wire fingerprint.                                                                                      | When explicitly selected in the account settings or global override.                                              |

**Why the CLI is the default.** Anthropic applies subscription eligibility
checks to request _content_, not only to credentials and the attestation hash.
A request that carries another harness's system prompt is classified as
third-party traffic and routed to Extra Usage, however perfect the wire
fingerprint is. Driving the real binary keeps the request genuinely Claude
Code's own.

Claude accounts need Claude Code installed on the server, whichever transport
they use: adding an account runs `claude auth login --claudeai` there (paste
the code the page shows), and Claude Code renews each account's sign-in in that
account's own config directory. A `claude setup-token` can be added instead;
it is used as is and never renewed. Overrides:

```bash
# force the legacy HTTP transport globally (also a rollback switch)
COPILOT_API_CLAUDE_TRANSPORT=http copilot-api start
```

The Claude account card in the admin dashboard switches each connection between
Claude Code CLI and legacy HTTP. CLI is the fixed default; a missing binary is
an error and does not silently switch to HTTP. You can also set
`metadata.claudeTransport` to `"cli"` or `"http"` in
`provider-connections.json`. The global HTTP override above takes precedence.

Under CLI, the account card also selects **Print (-p)** or **Interactive TUI**.
Interactive is the default for new accounts and for existing accounts with no
saved choice, matching Magpie. The choice is stored as
`metadata.claudeCliMode` (`"print"` or `"interactive"`) and applies to new requests;
runs from another mode are not reused. HTTP ignores this choice.

Interactive mode runs the real Claude Code in a PTY (ConPTY on Windows), with
only the proxy's MCP tools enabled. It preserves the existing tool callback,
conversation reuse, proxy and cancellation paths. A Bun preload captures main
response streams where the installed Claude version exposes them; otherwise
the session transcript supplies complete content blocks. Transcripts stay in
the service-owned account config directory and are removed when the run ends.
Interactive mode never falls back to `-p`. Native search, JSON Schema and prompts
over 400 KB are rejected before startup; select Print explicitly for those
requests. Startup failures fail the request and leave the saved mode unchanged.
Inline images and public HTTP(S) image URLs are pasted as temporary image files.
Downloads validate every destination (including DNS and redirects), inspect image
bytes and cap each image at 5 MB. URL images use a direct, unauthenticated fetch,
with a per-run cache bounded to 32 entries / 20 MB; image files are deleted once
Claude Code accepts the message. Client cache marks use Claude Code's own caching.
Claude-native `safeguards` are passed in the isolated startup environment; changing
them starts a fresh run so an older safety context cannot be reused.

The optional `node-pty` dependency supplies the PTY. Windows and macOS use its
prebuilt binaries; Linux needs a working native build toolchain (Python, make
and a C++ compiler) when installing dependencies. If the native module is
unavailable, interactive startup reports an error. The stream tap is adapted
from magpie under its MIT license, shipped in `dist/MAGPIE-LICENSE.txt`.

Other knobs:

| Environment variable                 | Default | Meaning                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `COPILOT_API_CLAUDE_MAX_RUNS`        | `4`     | Live `claude` processes per connection (each run is one process).                                                                                                                                                                                                                                                              |
| `COPILOT_API_CLAUDE_MAX_PROCESSES`   | memory  | Live `claude` processes on this machine, all connections together. Default: (memory limit − 256 MiB) ÷ 128 MiB, at least 1, where the limit is the least of physical memory and the process's cgroup limits. When full, an idle run is let go first; otherwise the request gets a 503 and failover moves to the next provider. |
| `COPILOT_API_CLAUDE_MCP_PATIENCE_MS` | `55000` | Tool-call wait in milliseconds, capped at 55 seconds; shorter overrides are supported.                                                                                                                                                                                                                                         |

Because the CLI transport never touches the credential store, the OAuth refresh
chain in the proxy stays the single holder of the rotating refresh token. See
[`docs/todo-claude-cli-transport.md`](docs/todo-claude-cli-transport.md) for the
full design.

Normal conversation turns reuse a live CLI process when the account, model,
configuration and complete history match. Only new user messages are sent on
continuation; changed history or configuration starts a fresh process. Idle
sessions expire after one hour, are bounded to six globally, and can be evicted
to admit new work within the per-connection process limit. CLI transcripts are
disabled with `--no-session-persistence`.

Claude CLI connections support native `web_search` server tools and JSON schema
output via `output_config.format`. OpenAI `response_format: {type:
"json_schema", json_schema: {schema: ...}}` also carries its schema through the
IR conversion to Messages. Search rounds produce one response with server-tool
results, and structured replies contain only the CLI's validated JSON. Native
search domain filters and `max_uses` are enforced through the CLI's stdio
permission protocol. Effort changes update the existing process after a CLI
acknowledgment; unsupported updates fall back to a fresh process. Parked tool
continuations can add client tools without restarting; existing definitions
and complete history must remain unchanged.

Tool-result continuations containing new text or images replay the full
transcript in a fresh process. Search queries and results are preserved during
replay, and parallel search results are matched by their tool call IDs.

### Usage Monitoring Endpoints

New endpoints for monitoring your Copilot usage and quotas.

| Endpoint     | Method | Description                                                  |
| ------------ | ------ | ------------------------------------------------------------ |
| `GET /usage` | `GET`  | Get detailed Copilot usage statistics and quota information. |
| `GET /token` | `GET`  | Get the current Copilot token being used by the API.         |

## Example Usage

Using with npx:

```sh
# Basic usage with start command
npx copilot-api@latest start

# Run on custom port with verbose logging
npx copilot-api@latest start --port 8080 --verbose

# Use with a business plan GitHub account
npx copilot-api@latest start --account-type business

# Use with an enterprise plan GitHub account
npx copilot-api@latest start --account-type enterprise

# Enable manual approval for each request
npx copilot-api@latest start --manual

# Provide GitHub token directly
npx copilot-api@latest start --github-token ghp_YOUR_TOKEN_HERE

# Run only the auth flow
npx copilot-api@latest auth

# Run auth flow with verbose logging
npx copilot-api@latest auth --verbose

# Show your Copilot usage/quota in the terminal (no server needed)
npx copilot-api@latest check-usage

# Display debug information for troubleshooting
npx copilot-api@latest debug

# Display debug information in JSON format
npx copilot-api@latest debug --json

# Initialize proxy from environment variables (HTTP_PROXY, HTTPS_PROXY, etc.)
npx copilot-api@latest start --proxy-env
```

## Using the Usage Viewer

After starting the server, a URL to the Copilot Usage Dashboard will be displayed in your console. This dashboard is a web interface for monitoring your API usage.

1.  Start the server. For example, using npx:
    ```sh
    npx copilot-api@latest start
    ```
2.  The server will output a URL to the usage viewer. Copy and paste this URL into your browser. It will look something like this:
    `https://ericc-ch.github.io/copilot-api?endpoint=http://localhost:4141/usage`
    - If you use the `start.bat` script on Windows, this page will open automatically.

The dashboard provides a user-friendly interface to view your Copilot usage data:

- **API Endpoint URL**: The dashboard is pre-configured to fetch data from your local server endpoint via the URL query parameter. You can change this URL to point to any other compatible API endpoint.
- **Fetch Data**: Click the "Fetch" button to load or refresh the usage data. The dashboard will automatically fetch data on load.
- **Usage Quotas**: View a summary of your usage quotas for different services like Chat and Completions, displayed with progress bars for a quick overview.
- **Detailed Information**: See the full JSON response from the API for a detailed breakdown of all available usage statistics.
- **URL-based Configuration**: You can also specify the API endpoint directly in the URL using a query parameter. This is useful for bookmarks or sharing links. For example:
  `https://ericc-ch.github.io/copilot-api?endpoint=http://your-api-server/usage`

## Using with Claude Code

This proxy can be used to power [Claude Code](https://docs.anthropic.com/en/claude-code), an experimental conversational AI assistant for developers from Anthropic.

There are two ways to configure Claude Code to use this proxy:

### Interactive Setup with `--claude-code` flag

To get started, run the `start` command with the `--claude-code` flag:

```sh
npx copilot-api@latest start --claude-code
```

You will be prompted to select a primary model and a "small, fast" model for background tasks. After selecting the models, a command will be copied to your clipboard. This command sets the necessary environment variables for Claude Code to use the proxy.

Paste and run this command in a new terminal to launch Claude Code.

### Manual Configuration with `settings.json`

Alternatively, you can configure Claude Code by creating a `.claude/settings.json` file in your project's root directory. This file should contain the environment variables needed by Claude Code. This way you don't need to run the interactive setup every time.

Here is an example `.claude/settings.json` file:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:4141",
    "ANTHROPIC_AUTH_TOKEN": "dummy",
    "ANTHROPIC_MODEL": "gpt-4.1",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "gpt-4.1",
    "ANTHROPIC_SMALL_FAST_MODEL": "gpt-4.1",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "gpt-4.1",
    "DISABLE_NON_ESSENTIAL_MODEL_CALLS": "1",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  },
  "permissions": {
    "deny": ["WebSearch"]
  }
}
```

You can find more options here: [Claude Code settings](https://docs.anthropic.com/en/docs/claude-code/settings#environment-variables)

You can also read more about IDE integration here: [Add Claude Code to your IDE](https://docs.anthropic.com/en/docs/claude-code/ide-integrations)

## Running from Source

The project can be run from source in several ways:

### Development Mode

```sh
bun run dev
```

Dashboard utilities are generated into `pages/css/tailwind.min.css` by
`bun run build:css`. Both `dev` and `build` run this step. After adding utility
classes while the dev server is running, regenerate the stylesheet with
`bun run build:css`; keep class names as complete literals in dashboard HTML/JS.

Before submitting changes, run `bun run check` for the CI lint, formatting,
typecheck, and unused-code gates. This does not run tests or build; use
`bun run test:affected` for incremental verification and `bun test` for a full
regression run.

### Production Mode

```sh
bun run start
```

### Tests in a restricted local sandbox

`bun test` runs the complete suite, including tests that listen on a temporary
loopback port. If a local sandbox prohibits listening sockets, run
`COPILOT_API_TEST_SKIP_LOOPBACK=1 bun test` to skip only those socket tests.
The skip is explicit and is ignored in CI.

## Usage Tips

- To avoid hitting GitHub Copilot's rate limits, the server includes a default adaptive limiter:
  - It allows short parallel bursts so subagents/tools are not immediately blocked.
  - It queues excess requests automatically.
  - It increases cooldown when upstream returns `429` (using `Retry-After` when provided).
  - You can still use `--manual` if you want fully manual control over request timing.
- If you have a GitHub business or enterprise plan account with Copilot, use the `--account-type` flag (e.g., `--account-type business`). See the [official documentation](https://docs.github.com/en/enterprise-cloud@latest/copilot/managing-copilot/managing-github-copilot-in-your-organization/managing-access-to-github-copilot-in-your-organization/managing-github-copilot-access-to-your-organizations-network#configuring-copilot-subscription-based-network-routing-for-your-enterprise-or-organization) for more details.
