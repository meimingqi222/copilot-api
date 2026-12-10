# Agent Note: Local image paths are read only when the proxy is on the client's machine

Status: implemented

## Problem

`inlineCompatImageReferences` read any `file://`, absolute or `~` image path a
client sent, from the proxy's own disk. That is right only when the proxy and
the client share a machine, the assumption behind
`2026-09-29-codebuddy-image-reference-inlining.md` (pi writes a clipboard image
to its tmpdir and sends the path). Deployed on a shared server, the path names
the client's file but reads the server's: the client never gets its image, and
any API-key holder can make the proxy send an image file from the server to the
model and ask the model to describe it.

## Decision

Local paths are read only with `COMPAT_INLINE_LOCAL_IMAGES=1`; otherwise they
degrade to the usual `[image not inlined: …]` text, whose reason names the
variable. The `local` option of `inlineCompatImageReferences` overrides the
environment for callers and tests. Remote `http(s)` fetching and its address
gate are unchanged. Every caller (CodeBuddy, Gemini App) gets the safe default
without passing anything.

## Alternatives considered

**Read only for loopback requests.** The request's source address says nothing
about where the client's files are once a reverse proxy or tunnel sits in front,
and the inlining helper has no request context. **Keep reading and restrict
directories.** Any allowed directory on a shared server still holds the
server's files, not the client's.

## Consequences

Local, single-machine deployments that relied on path references must set
`COMPAT_INLINE_LOCAL_IMAGES=1` (documented in `.env.example`). Step 2 of the
2026-09-29 note's inlining order now applies only under that setting; the rest
of that note still holds.

## Verification

- `tests/openai-compat-image-references.test.ts::a remote server never reads the path a client names`
  sends an absolute path to an existing PNG with the variable unset and requires
  a degraded part with no image bytes. Restoring the old default (`local ?? true`)
  makes it fail; the `local references` group still covers reading once opted in.
