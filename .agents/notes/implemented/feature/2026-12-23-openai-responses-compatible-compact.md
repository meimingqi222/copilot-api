# Agent Note: OpenAI Responses-compatible compact uses the standard endpoint

Status: implemented

## Problem

`supportsCompactEndpoint` only admitted `codex-native` and `xai-native`, so a
Codex client pointed at an `openai-responses-compatible` connection could not
run `/v1/responses/compact`: admission filtered every candidate out and answered
"no available route". OpenAI's public Responses API documents both
`POST /responses/compact` and the inline `compaction_trigger` input item, and
compatible gateways implement them, so the capability is no longer Codex-only.

## Decision

`COMPACT_CAPABLE_PROTOCOLS` includes `openai-responses-compatible`. Its
`createResponses` handles `ctx.compact` before the continuation planner and
calls `createOpenAICompactResponse`, which:

- strips a caller-sent `compaction_trigger` and sends `POST
  {baseUrl}/responses/compact` with the model, input, instructions, tools,
  `parallel_tool_calls`, reasoning, service tier, `prompt_cache_key`, `text` and
  `image` — dropping streaming and inference-only parameters the endpoint
  rejects;
- replays readable reasoning when the connection opts in, matching the normal
  Responses path;
- retries once against `POST {baseUrl}/responses` with the trigger appended when
  the compact endpoint answers 404/405, so a gateway that only implements
  inline compaction still works.

## Alternatives considered

**Keep the protocol out of the whitelist.** A Codex client would still fail
compaction on OpenAI's own API, which is the primary Responses target.

**Only send the inline trigger.** OpenAI's compact endpoint is unary and
stateless; the inline form is streamed and shares the turn's inference settings,
so the dedicated endpoint is the documented path for explicit compaction.

**Fall back on any error.** A 400/401 means the request or credential is wrong;
retrying inline would hide that and pay twice.

## Consequences

OpenAI-compatible connections participate in compact candidate pools and can be
chosen ahead of Codex/xAI. A gateway that lacks both forms returns the upstream
error after one retry. The route still forces HTTP for compact, so no WebSocket
transport is involved.

## Verification

- `tests/responses-compact.test.ts::openai-responses-compatible: forwards to upstream /responses/compact unary`
- `tests/responses-compact.test.ts::openai-responses-compatible: falls back to inline trigger when compact is missing`

`tests/routing-group-policy.test.ts::group HTTP compact failover excludes
non-compact connections` used `openai-responses-compatible` as its
non-compact fixture; it now uses `openai-compatible`, since the former is
compact-capable.

Proved: removing `openai-responses-compatible` from `COMPACT_CAPABLE_PROTOCOLS`
made both tests fail with 404 "No available route"; restoring it made them pass.
Output is saved in `.agents/notes-evidence/openai-compact-red.log`.
