import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  __resetModelAliasesForTest,
  upsertModelAlias,
} from "~/lib/model-aliases"
import { logStore } from "~/lib/log-store"
import { PATHS, redirectPathsToDir } from "~/lib/paths"
import {
  __resetProviderConnectionsForTest,
  createConnection,
  getProviderConnection,
  initializeProviderConnections,
  listProviderConnectionsForOwner,
  managedConnectionFromInput,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { ADMIN_SESSION_COOKIE } from "~/lib/request-auth"
import {
  clearRoutingGroupsCacheForTest,
  upsertRoutingGroup,
} from "~/lib/routing-groups"
import { affinityCacheKey } from "~/lib/routing"
import { hashSecret } from "~/lib/secret-hash"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import {
  clearVerifyCacheForTest,
  createLoginUser,
  ensureDefaultAdminUser,
  loadUsers,
  stopUserTokenFlusherForTest,
} from "~/lib/users"
import { cacheModels } from "~/lib/utils"
import { server } from "~/server"
import { resolveClaudeTransport } from "~/services/claude/cli/transport"
import { resetOAuthFlowsForTest } from "~/services/oauth/flows"
import { findConnectionByOAuthIdentity } from "~/services/oauth/identity"
import { listSearchers } from "~/services/search/searcher"

import { clearAdminAuth, clearAdminPasswordConfig } from "./admin-test-utils"

const isolationRoot = PATHS.APP_DIR
const originalUsers = state.users
const originalModels = state.models
const originalLegacyApiKey = state.legacyApiKey
const originalAdminPassword = state.adminPassword
const originalFetch = globalThis.fetch

let tempDir = ""

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? ""
  const match = setCookie.match(new RegExp(`${ADMIN_SESSION_COOKIE}=([^;]+)`))
  if (!match) {
    throw new Error(
      `Expected session cookie in Set-Cookie header: ${setCookie}`,
    )
  }
  return `${ADMIN_SESSION_COOKIE}=${match[1]}`
}

async function loginAs(username: string, password: string): Promise<string> {
  const res = await server.fetch(
    new Request("http://localhost/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    }),
  )
  expect(res.status).toBe(200)
  return extractSessionCookie(res)
}

async function authedJson(
  cookie: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set("cookie", cookie)
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  return await server.fetch(new Request(url, { ...init, headers }))
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `multi-user-iso-${randomUUID()}-`),
  )
  redirectPathsToDir(tempDir)
  statsStore.clearUsageStatsForTest()
  __resetProviderConnectionsForTest()
  __resetModelAliasesForTest()
  clearRoutingGroupsCacheForTest()
  resetOAuthFlowsForTest()
  resetAdaptiveRateLimiterForTest()
  logStore.clearForTest()
  clearVerifyCacheForTest()
  clearAdminAuth()
  clearAdminPasswordConfig()
  state.users = []
  state.models = undefined
  state.legacyApiKey = undefined
  state.adminPassword = undefined
  globalThis.fetch = originalFetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  stopUserTokenFlusherForTest()
  resetOAuthFlowsForTest()
  __resetProviderConnectionsForTest()
  __resetModelAliasesForTest()
  clearRoutingGroupsCacheForTest()
  resetAdaptiveRateLimiterForTest()
  logStore.clearForTest()
  clearVerifyCacheForTest()
  clearAdminAuth()
  clearAdminPasswordConfig()
  state.users = originalUsers
  state.models = originalModels
  state.legacyApiKey = originalLegacyApiKey
  state.adminPassword = originalAdminPassword
  redirectPathsToDir(isolationRoot)
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
})

async function setupThreeUsers() {
  const admin = await ensureDefaultAdminUser({
    username: "admin",
    password: "admin-password",
  })
  const adminCookie = await loginAs("admin", "admin-password")

  const createAlice = await authedJson(
    adminCookie,
    "http://localhost/admin/api/users",
    {
      method: "POST",
      body: JSON.stringify({
        username: "alice",
        password: "alice-password",
        role: "user",
      }),
    },
  )
  expect(createAlice.status).toBe(200)
  const aliceUser = (
    (await createAlice.json()) as { user: { id: string; username: string } }
  ).user

  const createBob = await authedJson(
    adminCookie,
    "http://localhost/admin/api/users",
    {
      method: "POST",
      body: JSON.stringify({
        username: "bob",
        password: "bob-password",
        role: "user",
      }),
    },
  )
  expect(createBob.status).toBe(200)
  const bobUser = (
    (await createBob.json()) as { user: { id: string; username: string } }
  ).user

  const aliceCookie = await loginAs("alice", "alice-password")
  const bobCookie = await loginAs("bob", "bob-password")

  return { admin, adminCookie, aliceUser, aliceCookie, bobUser, bobCookie }
}

describe("multi-user sessions, passwords, and API key distribution", () => {
  test("multiple users stay logged in concurrently without kicking each other out", async () => {
    const { adminCookie, aliceCookie, bobCookie } = await setupThreeUsers()

    const [adminMe, aliceMe, bobMe] = await Promise.all([
      authedJson(adminCookie, "http://localhost/admin/api/me"),
      authedJson(aliceCookie, "http://localhost/admin/api/me"),
      authedJson(bobCookie, "http://localhost/admin/api/me"),
    ])

    expect(adminMe.status).toBe(200)
    expect(aliceMe.status).toBe(200)
    expect(bobMe.status).toBe(200)

    const adminBody = (await adminMe.json()) as {
      user: { username: string; role: string }
      capabilities: { isAdmin: boolean; webLogin: boolean; claudeCli: boolean }
    }
    const aliceBody = (await aliceMe.json()) as {
      user: { username: string; role: string }
      capabilities: { isAdmin: boolean; webLogin: boolean; claudeCli: boolean }
    }
    const bobBody = (await bobMe.json()) as {
      user: { username: string; role: string }
    }

    expect(adminBody.user.username).toBe("admin")
    expect(adminBody.capabilities.isAdmin).toBe(true)
    expect(adminBody.capabilities.webLogin).toBe(true)
    expect(aliceBody.user.username).toBe("alice")
    expect(aliceBody.capabilities.isAdmin).toBe(false)
    expect(aliceBody.capabilities.webLogin).toBe(false)
    expect(aliceBody.capabilities.claudeCli).toBe(false)
    expect(bobBody.user.username).toBe("bob")
  })

  test("user self-service password change revokes other sessions while keeping current session", async () => {
    const { aliceCookie } = await setupThreeUsers()
    const aliceSecondDeviceCookie = await loginAs("alice", "alice-password")

    // Wrong current password rejected
    const badChange = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/me/password",
      {
        method: "POST",
        body: JSON.stringify({
          currentPassword: "wrong-password",
          newPassword: "new-alice-password",
        }),
      },
    )
    expect(badChange.status).toBe(401)

    // Valid password change
    const okChange = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/me/password",
      {
        method: "POST",
        body: JSON.stringify({
          currentPassword: "alice-password",
          newPassword: "new-alice-password",
        }),
      },
    )
    expect(okChange.status).toBe(200)

    // Current session stays valid; second device session was revoked
    expect(
      (await authedJson(aliceCookie, "http://localhost/admin/api/me")).status,
    ).toBe(200)
    expect(
      (
        await authedJson(
          aliceSecondDeviceCookie,
          "http://localhost/admin/api/me",
        )
      ).status,
    ).toBe(403)

    // Old password rejected, new password succeeds
    const oldLogin = await server.fetch(
      new Request("http://localhost/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "alice-password" }),
      }),
    )
    expect(oldLogin.status).toBe(401)

    const newCookie = await loginAs("alice", "new-alice-password")
    expect(
      (await authedJson(newCookie, "http://localhost/admin/api/me")).status,
    ).toBe(200)
  })

  test("users mint multiple API keys with independent model allowlists and keys cannot access admin API", async () => {
    const { adminCookie, aliceUser, aliceCookie, bobUser, bobCookie } =
      await setupThreeUsers()

    await createConnection({
      id: "alice-openai",
      ownerUserId: aliceUser.id,
      name: "Alice OpenAI",
      protocol: "openai-compatible",
      baseUrl: "https://alice.example.com/v1",
      credentials: [{ value: "sk-upstream-alice" }],
      models: [
        {
          publicId: "alice-gpt",
          upstreamId: "gpt-4o",
          endpoints: ["chat"],
          enabled: true,
        },
        {
          publicId: "alice-claude",
          upstreamId: "claude-sonnet",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    await createConnection({
      id: "bob-openai",
      ownerUserId: bobUser.id,
      name: "Bob OpenAI",
      protocol: "openai-compatible",
      baseUrl: "https://bob.example.com/v1",
      credentials: [{ value: "sk-upstream-bob" }],
      models: [
        {
          publicId: "bob-only",
          upstreamId: "bob-model",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    cacheModels()

    // Alice mints two keys: one restricted to alice-gpt, one unrestricted
    const key1Res = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/api-keys",
      {
        method: "POST",
        body: JSON.stringify({
          name: "Laptop (GPT only)",
          allowedModels: ["alice-gpt"],
        }),
      },
    )
    expect(key1Res.status).toBe(200)
    const key1 = (await key1Res.json()) as {
      apiKey: string
      apiKeyItem: { id: string }
    }

    const key2Res = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/api-keys",
      {
        method: "POST",
        body: JSON.stringify({ name: "All my models" }),
      },
    )
    expect(key2Res.status).toBe(200)
    const key2 = (await key2Res.json()) as {
      apiKey: string
      apiKeyItem: { id: string }
    }

    // Admin mints a distributed key too — inference-only keys MUST NOT access /admin/api/*
    const adminDistKeyRes = await authedJson(
      adminCookie,
      "http://localhost/admin/api/api-keys",
      {
        method: "POST",
        body: JSON.stringify({ name: "Admin inference key" }),
      },
    )
    expect(adminDistKeyRes.status).toBe(200)
    const adminDistKey = ((await adminDistKeyRes.json()) as { apiKey: string })
      .apiKey

    expect(
      (
        await server.fetch(
          new Request("http://localhost/admin/api/users", {
            headers: { authorization: `Bearer ${adminDistKey}` },
          }),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await server.fetch(
          new Request("http://localhost/admin/api/provider-connections", {
            headers: { authorization: `Bearer ${key2.apiKey}` },
          }),
        )
      ).status,
    ).toBe(403)

    // /v1/models strictly scoped to owner pool + per-key allowlist
    const m1 = (await (
      await server.fetch(
        new Request("http://localhost/v1/models", {
          headers: { authorization: `Bearer ${key1.apiKey}` },
        }),
      )
    ).json()) as { data: Array<{ id: string }> }
    expect(m1.data.map((m) => m.id)).toEqual(["alice-gpt"])

    const m2 = (await (
      await server.fetch(
        new Request("http://localhost/v1/models", {
          headers: { authorization: `Bearer ${key2.apiKey}` },
        }),
      )
    ).json()) as { data: Array<{ id: string }> }
    expect(m2.data.map((m) => m.id).sort()).toEqual([
      "alice-claude",
      "alice-gpt",
    ])

    // Alice's /api-keys/models only shows Alice's models, not Bob's
    const pickerRes = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/api-keys/models",
    )
    const pickerBody = (await pickerRes.json()) as {
      models: Array<{ id: string }>
    }
    expect(pickerBody.models.map((m) => m.id).sort()).toEqual([
      "alice-claude",
      "alice-gpt",
    ])

    // Bob cannot edit or delete Alice's API key
    expect(
      (
        await authedJson(
          bobCookie,
          `http://localhost/admin/api/api-keys/${key1.apiKeyItem.id}`,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(404)

    // Restricted key cannot invoke disallowed model from Alice's pool
    const forbiddenModel = await server.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${key1.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "alice-claude",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )
    expect(forbiddenModel.status).toBe(403)
  })
})

describe("strict upstream pool isolation across routing, failover, admin, and search", () => {
  test("Alice, Bob, and Admin cannot route or failover into each other's connections", async () => {
    const { admin, adminCookie, aliceUser, aliceCookie, bobUser, bobCookie } =
      await setupThreeUsers()

    await createConnection({
      id: "alice-pool",
      ownerUserId: aliceUser.id,
      name: "Alice Pool",
      protocol: "openai-compatible",
      baseUrl: "https://alice.upstream.test/v1",
      credentials: [{ value: "sk-alice-secret" }],
      models: [
        {
          publicId: "shared-model",
          upstreamId: "shared-model",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    await createConnection({
      id: "bob-pool",
      ownerUserId: bobUser.id,
      name: "Bob Pool",
      protocol: "openai-compatible",
      baseUrl: "https://bob.upstream.test/v1",
      credentials: [{ value: "sk-bob-secret" }],
      models: [
        {
          publicId: "shared-model",
          upstreamId: "shared-model",
          endpoints: ["chat"],
          enabled: true,
        },
        {
          publicId: "bob-secret-model",
          upstreamId: "bob-secret-model",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    await createConnection({
      id: "admin-pool",
      ownerUserId: admin.id,
      name: "Admin Pool",
      protocol: "openai-compatible",
      baseUrl: "https://admin.upstream.test/v1",
      credentials: [{ value: "sk-admin-secret" }],
      models: [
        {
          publicId: "admin-model",
          upstreamId: "admin-model",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    cacheModels()

    const mintKey = async (cookie: string, name: string) => {
      const res = await authedJson(
        cookie,
        "http://localhost/admin/api/api-keys",
        { method: "POST", body: JSON.stringify({ name }) },
      )
      return ((await res.json()) as { apiKey: string }).apiKey
    }
    const aliceKey = await mintKey(aliceCookie, "alice-key")
    const bobKey = await mintKey(bobCookie, "bob-key")
    const adminKey = await mintKey(adminCookie, "admin-key")

    const upstreamCalls: Array<string> = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input
        : input instanceof URL ? input.toString()
        : input.url
      upstreamCalls.push(url)
      if (url.includes("alice.upstream.test")) {
        // Simulate Alice's upstream being rate-limited to test failover isolation.
        return new Response(
          JSON.stringify({ error: { message: "rate limited" } }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "30",
            },
          },
        )
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 1,
          model: "shared-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    // 1) Alice cannot call Bob's model directly OR via explicit connectionId/model pin
    for (const model of ["bob-secret-model", "bob-pool/bob-secret-model"]) {
      const res = await server.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${aliceKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      )
      expect(res.status).toBe(404)
    }

    // 2) Admin's own inference also stays strictly in Admin's pool (never touches Bob's pool)
    const adminCallBob = await server.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "bob-secret-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )
    expect(adminCallBob.status).toBe(404)

    // 3) Alice hits 429 on shared-model -> failover MUST NOT touch bob.upstream.test!
    upstreamCalls.length = 0
    const aliceFailover = await server.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${aliceKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "shared-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )
    expect(aliceFailover.status).toBe(429)
    expect(upstreamCalls.every((u) => u.includes("alice.upstream.test"))).toBe(
      true,
    )
    expect(upstreamCalls.some((u) => u.includes("bob.upstream.test"))).toBe(
      false,
    )

    // 4) Bob's call to shared-model succeeds cleanly via bob.upstream.test
    upstreamCalls.length = 0
    const bobCall = await server.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bobKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "shared-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )
    expect(bobCall.status).toBe(200)
    expect(upstreamCalls).toHaveLength(1)
    expect(upstreamCalls[0]).toContain("bob.upstream.test")

    // 5) Web Search searcher pool is strictly owner-isolated
    await createConnection({
      id: "bob-searcher",
      ownerUserId: bobUser.id,
      name: "Bob Searcher",
      protocol: "openai-responses-compatible",
      baseUrl: "https://bob-search.test/v1",
      credentials: [{ value: "sk-bob-search" }],
      models: [
        {
          publicId: "gpt-4o-mini",
          upstreamId: "gpt-4o-mini",
          endpoints: ["responses"],
          enabled: true,
        },
      ],
    })
    expect(listSearchers(aliceUser.id)).toHaveLength(0)
    expect(listSearchers(bobUser.id).map((s) => s.connection.id)).toEqual([
      "bob-searcher",
    ])

    // 6) Session affinity keys namespace by ownerUserId
    expect(
      affinityCacheKey(
        "same-session",
        "shared-model",
        "openai-compatible",
        aliceUser.id,
      ),
    ).not.toBe(
      affinityCacheKey(
        "same-session",
        "shared-model",
        "openai-compatible",
        bobUser.id,
      ),
    )
  })
})

describe("admin RBAC, IDOR prevention, OAuth isolation, and cascade delete", () => {
  test("non-admin is blocked from admin-only endpoints and host-bound capabilities", async () => {
    const { aliceUser, aliceCookie, bobUser, bobCookie } =
      await setupThreeUsers()

    // Admin-only routes return 403 for regular users
    for (const [method, url] of [
      ["GET", "http://localhost/admin/api/users"],
      ["GET", "http://localhost/admin/api/system-config"],
      ["GET", "http://localhost/admin/api/guard/overview"],
      ["GET", "http://localhost/admin/api/system-logs"],
      ["GET", "http://localhost/admin/api/zcode/captcha"],
      ["POST", "http://localhost/admin/api/web-login/inkstone/start"],
      ["PUT", "http://localhost/admin/api/usage/pricing/gpt-4o"],
      ["DELETE", "http://localhost/admin/api/usage/pricing/gpt-4o"],
      ["GET", "http://localhost/admin/api/logs/stream-incidents"],
      ["POST", "http://localhost/admin/api/plan-quota/reset"],
    ] as const) {
      const res = await authedJson(aliceCookie, url, {
        method,
        ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}),
      })
      expect(res.status).toBe(403)
    }

    // Bob creates a connection; Alice cannot list, read, edit, delete, or export it
    const bobConnRes = await authedJson(
      bobCookie,
      "http://localhost/admin/api/provider-connections",
      {
        method: "POST",
        body: JSON.stringify({
          name: "Bob Private",
          protocol: "openai-compatible",
          baseUrl: "https://bob.example.com/v1",
          credentials: [{ value: "sk-bob" }],
        }),
      },
    )
    expect(bobConnRes.status).toBe(201)
    const bobConnId = (
      (await bobConnRes.json()) as { connection: { id: string } }
    ).connection.id

    const aliceList = (await (
      await authedJson(
        aliceCookie,
        "http://localhost/admin/api/provider-connections",
      )
    ).json()) as { connections: Array<{ id: string }> }
    expect(aliceList.connections).toHaveLength(0)

    expect(
      (
        await authedJson(
          aliceCookie,
          `http://localhost/admin/api/provider-connections/${bobConnId}`,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await authedJson(
          aliceCookie,
          `http://localhost/admin/api/provider-connections/${bobConnId}`,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await authedJson(
          aliceCookie,
          `http://localhost/admin/api/provider-connections/${bobConnId}/export`,
        )
      ).status,
    ).toBe(404)

    // Non-admin Claude account is forced onto HTTP transport and cannot toggle CLI
    const aliceClaude = managedConnectionFromInput({
      id: "alice-claude-acc",
      ownerUserId: aliceUser.id,
      name: "Alice Claude",
      provider: "claude",
      credentials: { accessToken: "sk-ant-oat01-alice" },
    })
    upsertProviderConnection(aliceClaude)
    expect(resolveClaudeTransport(aliceClaude)).toBe("http")

    const toggleCli = await authedJson(
      aliceCookie,
      `http://localhost/admin/api/accounts/${aliceClaude.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ settings: { claudeTransport: "cli" } }),
      },
    )
    expect(toggleCli.status).toBe(403)

    // Non-admin cannot import credentials from the host machine's local CLI / desktop apps
    for (const provider of ["kiro", "windsurf", "aws-quick"] as const) {
      const importLocalRes = await authedJson(
        aliceCookie,
        "http://localhost/admin/api/accounts",
        {
          method: "POST",
          body: JSON.stringify({
            provider,
            credentials: { importCli: true },
          }),
        },
      )
      expect(importLocalRes.status).toBe(403)
    }

    // Logs & usage are isolated by userId
    logStore.push({
      timestamp: Date.now(),
      level: "info",
      message: "bob secret request",
      requestId: "req-bob-1",
      userId: bobUser.id,
      username: bobUser.username,
      path: "/v1/chat/completions",
      method: "POST",
      endpoint: "chat",
    })
    const aliceLogs = (await (
      await authedJson(aliceCookie, "http://localhost/admin/api/logs")
    ).json()) as { entries: Array<{ requestId?: string }> }
    expect(aliceLogs.entries).toHaveLength(0)
    expect(
      (
        await authedJson(
          aliceCookie,
          "http://localhost/admin/api/logs/req-bob-1",
        )
      ).status,
    ).toBe(404)
  })

  test("OAuth flows run concurrently for different users, enforce manual mode for non-admins, and scope identity dedup per user", async () => {
    const { aliceUser, aliceCookie, bobUser, bobCookie } =
      await setupThreeUsers()

    // Both Alice and Bob can start Codex OAuth simultaneously (non-admin forces manualCompletion)
    const aliceStart = await authedJson(
      aliceCookie,
      "http://localhost/admin/api/oauth/codex/start",
      { method: "POST", body: JSON.stringify({ label: "alice-codex" }) },
    )
    expect(aliceStart.status).toBe(200)
    const aliceFlow = (await aliceStart.json()) as {
      flowId: string
      manualCompletion: boolean
    }
    expect(aliceFlow.manualCompletion).toBe(true)

    const bobStart = await authedJson(
      bobCookie,
      "http://localhost/admin/api/oauth/codex/start",
      { method: "POST", body: JSON.stringify({ label: "bob-codex" }) },
    )
    expect(bobStart.status).toBe(200)
    const bobFlow = (await bobStart.json()) as {
      flowId: string
      manualCompletion: boolean
    }
    expect(bobFlow.manualCompletion).toBe(true)

    // Cross-user poll/cancel is blocked with 404
    expect(
      (
        await authedJson(
          aliceCookie,
          `http://localhost/admin/api/oauth/codex/poll/${bobFlow.flowId}`,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await authedJson(
          aliceCookie,
          "http://localhost/admin/api/oauth/codex/cancel",
          { method: "POST", body: JSON.stringify({ flowId: bobFlow.flowId }) },
        )
      ).status,
    ).toBe(404)

    // OAuth identity dedup scoped to owner pool never merges into another user's connection
    const bobConn = managedConnectionFromInput({
      id: "bob-codex-1",
      ownerUserId: bobUser.id,
      name: "Bob Codex",
      provider: "codex",
      credentials: { accessToken: "tok", email: "shared@example.com" },
    })
    upsertProviderConnection(bobConn)
    expect(
      findConnectionByOAuthIdentity(
        "codex",
        { email: "shared@example.com" },
        listProviderConnectionsForOwner(aliceUser.id),
      ),
    ).toBeUndefined()
    expect(
      findConnectionByOAuthIdentity(
        "codex",
        { email: "shared@example.com" },
        listProviderConnectionsForOwner(bobUser.id),
      )?.id,
    ).toBe("bob-codex-1")
  })

  test("deleting a user cascades sessions, connections, aliases, and routing groups while protecting last admin", async () => {
    const { admin, adminCookie, aliceUser, bobUser, bobCookie } =
      await setupThreeUsers()

    // Cannot delete last enabled admin
    const delAdmin = await authedJson(
      adminCookie,
      `http://localhost/admin/api/users/${admin.id}`,
      { method: "DELETE" },
    )
    expect(delAdmin.status).toBe(400)

    const bobConn = await createConnection({
      id: "bob-cascade-conn",
      ownerUserId: bobUser.id,
      name: "Bob Cascade",
      protocol: "openai-compatible",
      baseUrl: "https://bob.test/v1",
      credentials: [{ value: "sk-bob" }],
    })
    const aliceConn = await createConnection({
      id: "alice-keep-conn",
      ownerUserId: aliceUser.id,
      name: "Alice Keep",
      protocol: "openai-compatible",
      baseUrl: "https://alice.test/v1",
      credentials: [{ value: "sk-alice" }],
    })
    await upsertModelAlias(
      { kind: "exact", from: "fast", to: "gpt-4o-mini", exposeInModels: false },
      bobUser.id,
    )
    await upsertRoutingGroup(
      { id: "bob-grp", name: "Bob Grp", members: ["bob/m1"], rules: [] },
      bobUser.id,
    )

    const delBob = await authedJson(
      adminCookie,
      `http://localhost/admin/api/users/${bobUser.id}`,
      { method: "DELETE" },
    )
    expect(delBob.status).toBe(200)

    // Bob's session and resources are gone; Alice's connection stays intact
    expect(
      (await authedJson(bobCookie, "http://localhost/admin/api/me")).status,
    ).toBe(403)
    expect(getProviderConnection(bobConn.id)).toBeUndefined()
    expect(getProviderConnection(aliceConn.id)).toBeDefined()
  })
})

describe("legacy v1 users and v2 connections automatic migration", () => {
  test("v1 users.json promotes legacy key and v2 connections backfill ownerUserId to default admin", async () => {
    const legacyKey = "test-legacy-admin-key-1234567890"
    const v1Users = [
      {
        id: "legacy-admin-id",
        username: "admin",
        hashedApiKey: hashSecret(legacyKey),
        quotaLimit: 0,
        usedTokens: 12,
        allowedModels: [],
        enabled: true,
        role: "admin",
        createdAt: 1000,
      },
    ]
    await fs.writeFile(PATHS.USERS_PATH, JSON.stringify(v1Users, null, 2))

    const v2Connections = {
      version: 2,
      connections: [
        {
          id: "legacy-conn",
          name: "Legacy Upstream",
          protocol: "openai-compatible",
          baseUrl: "https://legacy.test/v1",
          enabled: true,
          priority: 10,
          credentials: [
            {
              id: "cred-1",
              authMode: "bearer",
              value: "sk-up",
              enabled: true,
              status: "ready",
              createdAt: 1000,
            },
          ],
          models: [
            {
              publicId: "legacy-model",
              upstreamId: "legacy-model",
              endpoints: ["chat"],
              enabled: true,
            },
          ],
          createdAt: 1000,
        },
      ],
    }
    await fs.writeFile(
      PATHS.PROVIDER_CONNECTIONS_PATH,
      JSON.stringify(v2Connections, null, 2),
    )

    await loadUsers()
    await initializeProviderConnections()
    cacheModels()

    const conn = getProviderConnection("legacy-conn")
    expect(conn?.ownerUserId).toBe("legacy-admin-id")

    // Legacy admin key still authenticates inference and sees legacy-model
    const res = await server.fetch(
      new Request("http://localhost/v1/models", {
        headers: { authorization: `Bearer ${legacyKey}` },
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((m) => m.id)).toEqual(["legacy-model"])

    // Legacy `--api-key` stays scoped to the default admin's pool even when
    // additional regular users with their own pools exist.
    state.legacyApiKey = "test-cli-legacy-admin"
    const bob = await createLoginUser({
      username: "bob-migrated",
      password: "bob-password-123",
    })
    await createConnection({
      id: "bob-only-conn",
      ownerUserId: bob.id,
      name: "Bob Migrated Pool",
      protocol: "openai-compatible",
      baseUrl: "https://bob-migrated.test/v1",
      credentials: [{ value: "sk-bob" }],
      models: [
        {
          publicId: "bob-secret-model",
          upstreamId: "bob-secret-model",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    cacheModels()

    const legacyCliModels = await server.fetch(
      new Request("http://localhost/v1/models", {
        headers: { authorization: "Bearer test-cli-legacy-admin" },
      }),
    )
    expect(legacyCliModels.status).toBe(200)
    const legacyCliIds = (
      (await legacyCliModels.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id)
    expect(legacyCliIds).toEqual(["legacy-model"])
  })
})
