/**
 * 启动 `claude` 子进程时的环境变量构造。
 *
 * 两个目的：
 *
 * 1. **切断回环**：copilot-api 自己可能带着 `ANTHROPIC_BASE_URL` /
 *    `ANTHROPIC_AUTH_TOKEN`（例如用户把本机 Claude Code 指向了 copilot-api）。
 *    这些变量如果漏进子进程，真 Claude Code 会反过来打 copilot-api，
 *    形成自环；`CLAUDECODE*` 那组则会让 CLI 以为自己在嵌套会话里。
 *
 * 2. **注入账号**：有 refresh token 的账号把登录放在自己的 `CLAUDE_CONFIG_DIR`
 *    里，由 Claude Code 自己续期（./credentials）。只有 setup-token 这类没有
 *    refresh token 的账号才经 `CLAUDE_CODE_OAUTH_TOKEN`（"直接给定 OAuth token、
 *    绕过凭证存储"开关）注入。
 */

import { CLAUDE_START_VALUE_MAX } from "~/services/claude/cli/args"

/** 必须从子进程环境里剔除的变量。 */
const BLOCKED_ENV_KEYS: ReadonlyArray<string> = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  // 先删再按需注入：否则用户环境里的 token 会盖过连接自己的凭证。
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_EXTRA_BODY",
  "COPILOT_API_CLAUDE_GUARD",
  "DISABLE_PROMPT_CACHING",
  "DISABLE_PROMPT_CACHING_HAIKU",
  "DISABLE_PROMPT_CACHING_SONNET",
  "DISABLE_PROMPT_CACHING_OPUS",
]

/** 无条件追加的变量。 */
const FORCED_ENV: Readonly<Record<string, string>> = {
  // 不要拉起用户自己的 Claude.ai MCP servers，工具集只由 --mcp-config 决定。
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  // 上下文压缩由调用方负责；CLI 自己压缩会打乱我们渲染的 transcript。
  DISABLE_AUTO_COMPACT: "1",
  // 关闭遥测等非必要流量。
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
}

interface CleanClaudeEnvOptions {
  /** 注入 `CLAUDE_CODE_OAUTH_TOKEN`。空值表示不注入（沿用 CLI 自己的登录态）。 */
  oauthToken?: string
  /** Connection-specific proxy for the real CLI process. */
  proxyUrl?: string
  /** 最后应用的覆盖项；值为 undefined 表示删除该键。 */
  overrides?: Record<string, string | undefined>
}

/**
 * 返回一份**完整**的子进程环境。
 *
 * 返回完整对象而不是增量，是因为 Bun 的 `spawn({ env })` 是覆盖式而非合并式：
 * 传增量会让子进程只剩这几个变量。
 *
 * `base` 不会被修改。
 */
export function cleanClaudeEnv(
  base: Record<string, string | undefined>,
  options: CleanClaudeEnvOptions = {},
): Record<string, string> {
  const blocked = new Set(BLOCKED_ENV_KEYS)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (blocked.has(key.toUpperCase())) continue
    out[key] = value
  }
  const proxy = options.proxyUrl?.trim()
  if (proxy) {
    for (const key of Object.keys(out)) {
      if (
        ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].includes(key.toUpperCase())
      )
        delete out[key]
    }
    out.HTTP_PROXY = proxy
    out.HTTPS_PROXY = proxy
    out.ALL_PROXY = proxy
    out.NO_PROXY = [out.NO_PROXY, out.no_proxy, "localhost", "127.0.0.1", "::1"]
      .filter(Boolean)
      .join(",")
    delete out.no_proxy
  }
  Object.assign(out, FORCED_ENV)
  const token = options.oauthToken?.trim()
  if (token) out.CLAUDE_CODE_OAUTH_TOKEN = token
  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    if (value === undefined) {
      delete out[key]
      continue
    }
    out[key] = value
  }
  return out
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>
  return undefined
}

/** Bound the interactive startup stand-in; the tap restores the full context. */
export function startClaudeSafeguards(
  safeguards: Array<Record<string, unknown>>,
): string {
  const kept = structuredClone(safeguards)
  for (const entry of kept) {
    const context =
      object(entry?.classifier_context)
      ?? object(object(entry?.dangerous_tool_use)?.classifier_context)
    if (!context) continue
    for (const key of [
      "prior_turn_context",
      "system_reminders",
      "artifacts",
      "text_provenance",
      "shed",
    ])
      delete context[key]
    const navigation = object(context.chrome_navigation)
    if (navigation) delete navigation.tabs
    const git = object(context.git_state)
    if (git) {
      for (const key of Object.keys(git)) {
        if (!["cwd", "root", "branch", "default_branch"].includes(key))
          delete git[key]
      }
    }
  }
  const body = JSON.stringify({ safeguards: kept })
  return Buffer.byteLength(body) <= CLAUDE_START_VALUE_MAX ?
      body
    : '{"safeguards":[]}'
}
