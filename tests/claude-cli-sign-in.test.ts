import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  getConnectionAuthStatus,
  getMutableProviderConnection,
} from "~/lib/provider-connections"
import {
  claudeConfigDir,
  setClaudeCliTestHooks,
} from "~/services/claude/cli/binary"
import {
  ClaudeSignInClearedError,
  syncClaudeConfigDir,
} from "~/services/claude/cli/credentials"
import { resetClaudeCliSignInsForTest } from "~/services/claude/cli/sign-in"
import {
  isOAuthTerminalError,
  refreshOAuthConnectionToken,
} from "~/services/oauth/refresh-scheduler"
import { getBuiltinProviderModule } from "~/services/providers/builtins"

import { installFakeAccountClaude } from "./claude-cli-fixtures"
import {
  listTestAccounts,
  setTestAccounts,
  type TestAccount,
} from "./helpers/set-accounts"

const originalAccounts = listTestAccounts()

function claudeAccount(id: string, credentials: TestAccount["credentials"]) {
  setTestAccounts([
    {
      id,
      label: `Claude ${id}`,
      provider: "claude",
      enabled: true,
      priority: 0,
      quotaState: "unknown",
      createdAt: Date.now(),
      credentials,
    },
  ])
  const conn = getMutableProviderConnection(id)
  if (!conn) throw new Error("connection not found")
  return conn
}

async function dirSignIn(conn: ProviderConnection) {
  return JSON.parse(
    await fs.readFile(
      path.join(claudeConfigDir(conn.id), ".credentials.json"),
      "utf8",
    ),
  ).claudeAiOauth as Record<string, unknown>
}

async function writeDirSignIn(
  conn: ProviderConnection,
  oauth: Record<string, unknown>,
) {
  const dir = claudeConfigDir(conn.id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: oauth }),
  )
}

beforeEach(async () => {
  setClaudeCliTestHooks({ findBinary: () => launcher })
  delete process.env.FAKE_CLAUDE_ACCOUNT
})

afterEach(async () => {
  await resetClaudeCliSignInsForTest()
  setClaudeCliTestHooks({})
  setTestAccounts(originalAccounts)
  delete process.env.FAKE_CLAUDE_ACCOUNT
})

const launcher = await installFakeAccountClaude()

describe.skipIf(process.platform === "win32")(
  "Claude sign-in through Claude Code",
  () => {
    test("auth login hands over Claude Code's own link and keeps what it signed in to", async () => {
      const strategy = getBuiltinProviderModule("claude")?.oauth
      if (!strategy) throw new Error("claude strategy missing")
      const start = await strategy.start({})
      expect(start.authUrl).toBe(
        "https://claude.ai/oauth/authorize?short-link-id",
      )
      expect(start.state).toBe("fake-state")

      // A pasted address carries only the code; the sign-in adds its state.
      const conn = await strategy.exchange({
        flow: {
          id: "flow-1",
          provider: "claude",
          label: "Claude login",
          status: "exchanging",
          expiresAt: Date.now() + 60_000,
          state: start.state,
        },
        code: "good-code",
      })
      expect(conn.credentials[0]?.value).toBe("signed-in-access")
      expect(conn.credentials[0]?.context?.refreshToken).toBe(
        "signed-in-refresh",
      )
      expect(conn.credentials[0]?.context?.oauthAccountId).toBe("acct-uuid-1")
      expect(conn.credentials[0]?.context?.email).toBe("someone@example.com")
      expect(conn.credentials[0]?.context?.claudeScopes).toBe(
        "user:inference user:profile",
      )

      // The account's own directory gets the sign-in; Claude Code renews it there.
      await getBuiltinProviderModule("claude")?.afterAuthentication?.(conn)
      expect(await dirSignIn(conn)).toMatchObject({
        accessToken: "signed-in-access",
        refreshToken: "signed-in-refresh",
        subscriptionType: "max",
      })
    })

    test("a Claude Code too old for --claudeai says to update it", async () => {
      process.env.FAKE_CLAUDE_ACCOUNT = "old"
      const strategy = getBuiltinProviderModule("claude")?.oauth
      await expect(strategy?.start({})).rejects.toThrow(
        /too old to sign in.*claude update/,
      )
    })

    test("a wrong code fails the sign-in with Claude Code's words", async () => {
      const strategy = getBuiltinProviderModule("claude")?.oauth
      if (!strategy) throw new Error("claude strategy missing")
      const start = await strategy.start({})
      await expect(
        strategy.exchange({
          flow: {
            id: "flow-2",
            provider: "claude",
            label: "x",
            status: "exchanging",
            expiresAt: Date.now() + 60_000,
            state: start.state,
          },
          code: "bad-code#fake-state",
        }),
      ).rejects.toThrow("OAuth error: Invalid code")
    })

    test("refresh runs Claude Code in the account's directory and reads back what it renewed", async () => {
      process.env.FAKE_CLAUDE_ACCOUNT = "refresh"
      const conn = claudeAccount("claude-renew", {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() + 60_000,
      })
      await refreshOAuthConnectionToken(conn, "test")
      expect(conn.credentials[0]?.value).toBe("renewed-access")
      expect(conn.credentials[0]?.context?.refreshToken).toBe("renewed-refresh")
      expect(getConnectionAuthStatus(conn)).toBe("ready")
    })

    test("a refresh Claude Code had refused marks the account for a new sign-in", async () => {
      process.env.FAKE_CLAUDE_ACCOUNT = "refused"
      const conn = claudeAccount("claude-refused", {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() + 60_000,
      })
      await expect(refreshOAuthConnectionToken(conn, "test")).rejects.toThrow(
        "invalid_grant",
      )
      expect(getConnectionAuthStatus(conn)).toBe("error")
    })

    test("Claude Code declining to renew a token not yet due is a retry, not a lost sign-in", async () => {
      const conn = claudeAccount("claude-not-due", {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() + 3600_000,
      })
      let caught: unknown
      await refreshOAuthConnectionToken(conn, "test").catch(
        (error: unknown) => {
          caught = error
        },
      )
      expect(caught).toBeInstanceOf(Error)
      expect(isOAuthTerminalError(caught)).toBe(false)
      expect(getConnectionAuthStatus(conn)).not.toBe("error")
      expect(conn.credentials[0]?.value).toBe("old-access")
    })
  },
)

describe("account directory and saved sign-in", () => {
  test("an account with no directory sign-in gets the saved one", async () => {
    const conn = claudeAccount("claude-seed", {
      accessToken: "saved-access",
      refreshToken: "saved-refresh",
      expiresAt: 2_000_000_000_000,
    })
    expect(await syncClaudeConfigDir(conn)).toBe(false)
    expect(await dirSignIn(conn)).toMatchObject({
      accessToken: "saved-access",
      refreshToken: "saved-refresh",
      expiresAt: 2_000_000_000_000,
    })
  })

  test("a sign-in Claude Code renewed in the directory replaces the saved one", async () => {
    const conn = claudeAccount("claude-adopt", {
      accessToken: "saved-access",
      refreshToken: "saved-refresh",
      expiresAt: 1_000_000_000_000,
    })
    await writeDirSignIn(conn, {
      accessToken: "cli-access",
      refreshToken: "cli-refresh",
      expiresAt: 1_000_000_100_000,
    })
    expect(await syncClaudeConfigDir(conn)).toBe(true)
    expect(conn.credentials[0]?.value).toBe("cli-access")
    expect(conn.credentials[0]?.context?.refreshToken).toBe("cli-refresh")
    expect(conn.credentials[0]?.context?.expiresAt).toBe(1_000_000_100_000)
  })

  test("a directory sign-in older than the saved one is replaced, not taken", async () => {
    const conn = claudeAccount("claude-older", {
      accessToken: "new-login-access",
      refreshToken: "new-login-refresh",
      expiresAt: 1_000_000_100_000,
    })
    await writeDirSignIn(conn, {
      accessToken: "stale-access",
      refreshToken: "stale-refresh",
      expiresAt: 1_000_000_000_000,
    })
    expect(await syncClaudeConfigDir(conn)).toBe(false)
    expect(conn.credentials[0]?.value).toBe("new-login-access")
    expect((await dirSignIn(conn)).refreshToken).toBe("new-login-refresh")
  })

  test("a sign-in Claude Code cleared is lost for good, never written back", async () => {
    const conn = claudeAccount("claude-cleared", {
      accessToken: "saved-access",
      refreshToken: "saved-refresh",
      expiresAt: 1_000_000_000_000,
    })
    await writeDirSignIn(conn, { accessToken: "", refreshToken: "" })
    let caught: unknown
    await syncClaudeConfigDir(conn).catch((error: unknown) => {
      caught = error
    })
    expect(caught).toBeInstanceOf(ClaudeSignInClearedError)
    expect(isOAuthTerminalError(caught)).toBe(true)
    expect((await dirSignIn(conn)).refreshToken).toBe("")
  })
})

describe("setup-token accounts", () => {
  const creation = () => getBuiltinProviderModule("claude")?.accountCreation

  test("a setup-token becomes an account Claude Code is given in its environment", async () => {
    const result = await creation()?.prepare({
      body: {
        provider: "claude",
        credentials: { pat: ' CLAUDE_CODE_OAUTH_TOKEN="sk-ant-oat01-abc" ' },
      },
      label: "Claude token",
      registerDeviceFlow() {},
    })
    expect(result).toMatchObject({
      provider: "claude",
      credentials: { accessToken: "sk-ant-oat01-abc" },
    })
    expect(result).not.toHaveProperty("credentials.refreshToken")
  })

  test("an API key or other text is refused with what to do", async () => {
    for (const [pat, words] of [
      ["sk-ant-api03-xyz", /API key/],
      ["hello world", /starts with sk-ant-oat/],
      ["", /claude setup-token/],
    ] as const) {
      const result = await creation()?.prepare({
        body: { provider: "claude", credentials: { pat } },
        label: "x",
        registerDeviceFlow() {},
      })
      expect(result).toHaveProperty("error")
      expect((result as { error: string }).error).toMatch(words)
    }
  })
})
