/**
 * Claude Native Protocol Adapter。
 *
 * Phase 2d:纯 (connection, credential) 热路径,不再经由
 * connectionToAccount 派生 Account。
 */

import { createClaudeMessagesOnce } from "~/services/claude/create-messages-once"

import { createOnceAdapter } from "./once-adapter"

export const claudeNativeAdapter = createOnceAdapter({
  protocol: "claude-native",
  // create-messages-once mirrors Claude Code's billing header + 1h TTL layout.
  translation: { ownsPromptCache: true },
  messages: createClaudeMessagesOnce,
})
