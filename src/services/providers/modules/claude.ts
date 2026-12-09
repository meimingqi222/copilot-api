import { randomUUID } from "node:crypto"

import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import { accountModelsToMappings } from "~/lib/provider-connections"
import { getClaudeModelsForConnection } from "~/services/claude/get-models"
import { getClaudeFallbackModels } from "~/services/providers/model-catalogs/claude"
import { fetchClaudeQuota } from "~/lib/quota/fetchers/claude"
import type { ProviderAccountCreation } from "~/services/providers/account-creation/types"
import { credentialString } from "~/services/providers/account-creation/helpers"
import type { ProviderModule } from "~/services/providers/module"
import { claudeNativeAdapter } from "~/services/protocols/claude-native"
import {
  createOAuthConnection,
  applyFlowSettingsToConnection,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import {
  applyClaudeDirSignIn,
  replaceClaudeDirSignIn,
} from "~/services/claude/cli/credentials"
import {
  finishClaudeCliSignIn,
  renewClaudeCliSignIn,
  startClaudeCliSignIn,
} from "~/services/claude/cli/sign-in"
import { defineOAuthProviderModule } from "./define"

/**
 * 登录走真正的 `claude auth login --claudeai`（Magpie 的做法）：授权地址、
 * scope 和 token 交换都是装着的 Claude Code 自己的，参数永远与它一致。
 */
const claudeStrategy: OAuthProviderStrategy = {
  flowType: "paste",
  start({ proxyUrl }) {
    return startClaudeCliSignIn({ proxyUrl })
  },
  async exchange({ flow, code }) {
    if (!flow.state) throw new Error("Claude sign-in is missing its state")
    if (!code) throw new Error("Paste the code Claude's page shows")
    const result = await finishClaudeCliSignIn(flow.state, code)
    const conn = createOAuthConnection("claude", flow.label)
    applyFlowSettingsToConnection(conn, flow)
    applyClaudeDirSignIn(conn, result.signIn, {
      email: result.email,
      accountId: result.accountId,
      organizationId: result.organizationId,
      organizationName: result.organizationName,
    })
    return conn
  },
}

/**
 * `claude setup-token` 打印的长期 token（只有推理 scope）。没有 refresh
 * token，CLI 运行时经 `CLAUDE_CODE_OAUTH_TOKEN` 拿到它，copilot-api 不续期。
 */
function checkSetupToken(raw: string): string | { error: string } {
  const token = raw
    .trim()
    .replace(/^CLAUDE_CODE_OAUTH_TOKEN=/, "")
    .replaceAll(/^["']|["']$/g, "")
  if (!token) return { error: "Paste the token `claude setup-token` printed." }
  if (token.startsWith("sk-ant-api"))
    return {
      error:
        "This is an Anthropic API key, not a setup-token: add it as an Anthropic API provider instead.",
    }
  if (!token.startsWith("sk-ant-oat") || /[^\x21-\x7e]/.test(token))
    return {
      error:
        "This isn't a setup-token: `claude setup-token` prints one that starts with sk-ant-oat.",
    }
  return token
}

const claudeAccountCreation: ProviderAccountCreation = {
  prepare({ body, label }) {
    const checked = checkSetupToken(credentialString(body, "pat", "") ?? "")
    if (typeof checked !== "string") return checked
    return {
      id: randomUUID(),
      name: label,
      provider: "claude",
      credentials: { accessToken: checked },
      settings: { ...body.settings },
      runtimeState: { authStatus: "ready" },
    }
  },
}

export function getClaudeModule(): ProviderModule {
  return defineOAuthProviderModule({
    id: "claude",
    quota: { source: "poll-and-response", refreshIntervalMs: 15 * 60_000 },
    fetchQuota: fetchClaudeQuota,
    fallbackModels: getClaudeFallbackModels,
    async discoverModels(connection, signal) {
      return accountModelsToMappings(
        await getClaudeModelsForConnection(connection, signal),
      )
    },
    adapter: claudeNativeAdapter,
    oauth: claudeStrategy,
    accountCreation: claudeAccountCreation,
    refreshAuth: prepareOAuthRefresh((connection) =>
      renewClaudeCliSignIn(connection),
    ),
    // Claude Code 自己在过期前 5 分钟内才刷新；更早让它跑 /usage 它不会换 token。
    refreshLeadMs: 5 * 60 * 1000,
    afterAuthentication: replaceClaudeDirSignIn,
  })
}
