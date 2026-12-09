# Agent Note: WorkBuddy conversation ids stay stable across turns and restarts

Status: implemented

## Problem

WorkBuddy keeps its prompt cache per `X-Conversation-ID`. The Chat Completions path (hy4flash, GLM, DeepSeek and every non-Claude model) sent a random `X-Conversation-ID` and `X-Conversation-Request-ID` on every request, so each turn of one conversation looked new upstream and its cache hit rate stayed near zero. The Claude Messages path derived ids, but from a salt drawn at process start, so every deploy or restart renamed every conversation.

## Decision

`src/services/protocols/codebuddy-native.ts` names the conversation and the turn in `setCodebuddyConversation`, shared by the Messages and Chat paths. The conversation id hashes a fixed salt, the connection and credential, the transcript scope, and the client's session id or else the first user message. The turn id adds the last user message that is not a tool result, so tool results continue a send and the next user message starts another. This follows Magpie's WorkBuddy plugin (`magpie-community/plugins` `packages/workbuddy/index.mjs`, `attendChat` and `SALT`), which measured a restart that changed the id dropping one conversation from 387,584 cached tokens to 640.

## Alternatives considered

**A random salt per process.** It hides the message text a little better and renames every conversation on each restart, which empties the cache.

**A salt persisted to disk, as Magpie does.** The connection and credential ids already keep accounts apart, so a file adds state without changing the ids' stability.

## Consequences

Two requests of one conversation on one account share an id across restarts. A conversation with no session id is keyed by its first user message, so two conversations that open with identical text share an id.

## Verification

- `tests/workbuddy-account.test.ts` ("chat keeps one conversation id across turns and restarts, as WorkBuddy caches by it")

Proved: with the source change stashed, the test failed at the shared-conversation assertion (three requests, three ids). With only the salt changed back to `randomUUID()`, it failed at the fresh-process comparison. Restored, it passed.
