# Agent Note: Devin native Messages uses the system prompt slot and replays readable reasoning

Status: implemented

## Problem

The native Messages path encoded each system block as a `USER` prompt so it
could attach field-8 cache marks. That left `GetChatMessageRequest.prompt`
(field 2) empty, so the model saw its instructions as ordinary user turns.
The path also inherited the shared Messages translation that drops unsigned
thinking, so Responses clients' replayed reasoning summaries never reached
Devin's field 11. The Responses -> Messages codec narrowed `xhigh`/`max` to
`high`, routing `swe-2-1-xhigh` requests to `swe-2-1-high`; replayed assistant
rows carried a `bot-` prefix instead of native bare UUIDs; and configuration
carried `fim_eot_prob_threshold = 1` that the native CLI does not send.

## Decision

- `src/services/windsurf/request-builders.ts` writes the tool-description
  prefix plus sanitized system/developer instructions into field 2 (`prompt`)
  for both Chat and native Messages paths, and never emits system instructions
  as conversation prompts. Field 13 still requests ephemeral system-prompt
  caching; per-block cache marks remain on conversation prompts (field 8).
- `src/services/protocols/reasoning-replay.ts` treats `windsurf-native` as a
  readable-reasoning target. `wire-pairs` passes `replayReasoningText` so
  unsigned thinking survives Responses -> Messages and Chat -> Messages, and
  the Devin encoder writes it as field 11 without inventing a signature.
  Foreign signatures are not replayed; only the readable text is kept.
- `src/services/protocols/windsurf-native.ts` declares
  `preservesReasoningEffort`. `wire-pairs`, `capabilities` and
  `encodeMessagesRequest` preserve `xhigh`/`max` in `output_config.effort` for
  this target so `resolveWindsurfRequestModel` selects the matching SKU instead
  of narrowing to `high`. Generic Anthropic Messages targets keep the `high`
  narrowing.
- Replayed assistant prompts use bare UUID message ids, matching native
  follow-up captures (only live response frames carry the `bot-` prefix).
- `buildConfiguration` no longer sends `fim_eot_prob_threshold` (field 11),
  matching the native CLI and oh-my-pi.

## Alternatives considered

**Keep system blocks as `USER` prompts to preserve per-block field-8 cache
marks.** That gives the model the wrong role framing. Field 13 already carries
system-prompt caching, and the native CLI and oh-my-pi put every instruction
in field 2.

**Drop unsigned reasoning as generic Messages does.** This target is Devin's
protobuf, which accepts field-11 reasoning text without a signature. Dropping
all 78 reasoning summaries left the model reasoning from a truncated transcript.

**Change the shared Messages effort mapping globally.** That would alter
Anthropic targets. A target trait scopes the behavior to adapters that select
a model tier from the requested effort.

## Superseded

This partly supersedes `2026-11-17-devin-native-messages.md`. The native
Messages path, per-block cache marks on conversation prompts, tool-description
prefix, schema handling and image rejection still hold. Encoding system blocks
as `USER` prompts with field 8 no longer holds; system instructions now go to
field 2.

## Consequences

Native Messages requests now match the native CLI/oh-my-pi shape: system
prompt in field 2, readable reasoning in field 11, bare assistant ids, and no
FIM threshold. Unsigned reasoning summaries from Responses clients are replayed
to Devin; signed foreign reasoning loses its signature but keeps its text.
Windsurf requests with `xhigh`/`max` effort select the matching SKU; Anthropic
Messages targets still narrow to `high`.

## Verification

- `tests/windsurf-proto-compare.test.ts::retains system and text cache boundaries and repairs interrupted tools in order`
- `tests/windsurf-proto-compare.test.ts::forwards historical reasoning_content as reasoning_text`
- `tests/windsurf-responses-translation.test.ts::Responses to native Messages replays unsigned reasoning and preserves xhigh effort`
- `tests/windsurf-responses-translation.test.ts::Messages preserves Devin thinking blocks and their signature types through tool replay`
- `.agents/notes-evidence/devin-stop-reason-red.log`

Proved: The unchanged sources in
`.agents/notes-evidence/devin-stop-reason-red.log` failed the system-prompt
boundary assertion, the bare assistant-id assertion, the native Messages
reasoning/effort assertion and both native Messages thinking replay cases.
After the fix the windsurf and IR suites pass.
