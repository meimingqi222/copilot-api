# Agent Note: Opaque reasoning seals and Gemini part signatures cross the IR with provenance

Status: implemented

## Problem

Opaque reasoning has no readable text and must only return to the upstream that
issued it. Chat exposes it as `reasoning.encrypted` in `reasoning_details`,
Messages as `redacted_thinking`, and Responses as `encrypted_content` on a
reasoning item. Treating these as ordinary signed thinking either fabricated a
readable block, dropped the item, or let one connection's ciphertext be replayed
to another. Messages non-streaming response decoding also fell through to a
ghost `tool_call` for unknown blocks, and Chat `reasoning.encrypted` disappeared
from the Chat wire entirely.

Gemini likewise attaches `thoughtSignature` to `functionCall` and text parts,
not only to thought parts. Chat, Messages and Responses clients have no field
that preserves those signatures across a turn, so the next Gemini request lost
parts of its thinking continuity even when the tool call itself replayed.

## Decision

`IRThinkingPart.sealed` is the single representation of opaque reasoning:
`IRSealedReasoning { by, issuer?, payload }`, where `by` is the issuing wire and
`payload` is the original wire block. Messages `redacted_thinking`, Chat
`reasoning_details` entries that are `reasoning.encrypted` or data-only, and
Responses reasoning items carrying `encrypted_content` decode into sealed
thinking parts. A readable summary may accompany a seal; a sealed-only part has
empty text. Streaming and whole-response codecs both preserve the block.
Encoders replay the raw payload only when the target wire matches `by` and the
target connection issuer matches the sealed issuer. Preflight records `drop`
with `sealed_reasoning_wire_mismatch` / `sealed_reasoning_issuer_mismatch`; no
wire invents a ciphertext, a summary, or a tool call for another wire.

`src/services/ir/opaque-provenance.ts` remembers the originating wire and
issuer of signatures and sealed payloads by content hash in a bounded
process-local map (4096 entries / 8 MiB). Client echoes carry only the opaque
value, so the response decoder remembers it and the next request decoder
recovers it with `withSealedIssuer` / `lookupSignatureOrigin`. Entries with
conflicting origins are forgotten rather than authorizing cross-issuer replay.
Issuer gates are advisory when no issuer was recorded; production wire-pairs
always supplies the connection id.

Non-thinking Gemini part signatures use `IRPartSignature { value, by, issuer }`
on `IRTextPart`, `IRToolCallPart`, and media (`IRImagePart` / `IRFilePart`);
thinking signatures remain on `IRThinkingPart.signature` with `source.wire` and
`signedText`. Gemini request, result and stream codecs preserve these signatures
and enforce by/issuer checks on initial and incremental signatures. Gemini
clients keep their own signed parts; other wires do not translate signatures
between Anthropic, Chat and Gemini. Chat targets drop Gemini-origin thinking
signatures in request, response and stream encoding while keeping readable
reasoning; a signature cache never turns one wire's signature into another's.

`src/services/protocols/gemini-signature-replay.ts` carries Gemini part and
thought signatures across Chat/Messages/Responses clients that cannot express
them. It is scoped by caller, connection, protocol/base URL, credential id and
value hash, and upstream model, and remembers signatures from completed Gemini
results or streams by tool call ID (sanitized), exact text (thinking/text), or
media content hash (base64/URL). On the next request it restores a signature
only onto an unsigned part whose id, unchanged text or media identity matches.
Different connections, credentials or models do not share entries.
`wire-pairs.ts` creates it only for Gemini targets and observes the decoded
stream before the source encoder sees it. Gemini non-image `inlineData`/
`fileData` decode as `IRFilePart` (`gemini.files: true`), and tool-result files
are encoded beside `functionResponse`.

## Alternatives considered

**Raw JSON passthrough on every part.** It would expose foreign opaque fields to
clients and make every target responsible for validating them. A narrow sealed
record keeps readable text separate and makes wire/issuer policy auditable.

**Treat redacted thinking as an omitted decode loss.** This loses valid replay
material for Messages and leaves unknown-block handling inconsistent with the
request direction. Sealed retention preserves the exact block while still
preventing cross-wire leakage.

**Use one global signature cache without provenance.** A client can echo any
string; without issuer and wire provenance one account's signature could be
sent to another upstream. Content-hash identity plus connection scope keeps
replay local, and `GeminiSignatureReplay` never matches changed text.

## Consequences

Responses reconstruction preserves the original reasoning item ID and fields;
Chat and Messages preserve their opaque blocks on the same wire and connection.
Foreign sealed blocks remain invisible to clients that cannot carry them, and
preflight telemetry explains the drop. Provenance is process-local and bounded:
after eviction, wire checks still protect cross-wire replay, while issuer
checks rely on whatever issuer the request/response itself carries. Gemini
part signatures are not raw-copied across wires; cross-protocol continuity
depends on unchanged tool IDs/text and the scoped replay map.

Coverage: `tests/ir-messages-chat.test.ts` (redacted thinking, Chat encrypted
whole/stream roundtrip and issuer/wire drops), `tests/ir-responses.test.ts`
(Responses encrypted replay, issuer gating and stream preservation, raw item
reconstruction), and `tests/ir-gemini.test.ts` (functionCall/text/thinking and
media signatures, stream issuers, structured output, file parts, tool-result
media, duplicate tool call IDs, Chat signature gating, and Messages tool-turn
replay for stream and whole responses). `tests/messages-via-responses.test.ts`
covers the Chat/Messages snapshot replay path.

Reference: OpenRouter `reasoning_details` (`reasoning.encrypted` entries) and
Anthropic Messages `redacted_thinking`; Gemini `thoughtSignature` is documented
on thought parts and is treated as an opaque per-part signature elsewhere.
