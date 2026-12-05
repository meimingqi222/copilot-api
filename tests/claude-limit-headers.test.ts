import { afterEach, expect, test } from "bun:test"
import { Hono } from "hono"

import {
  __resetProviderConnectionsForTest,
  getProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { handleSseStream } from "~/lib/sse"
import { translateClaudeStreamJson } from "~/services/claude/cli/translate"
import {
  applyClaudeLimitHeaders,
  claudeLimitHeaders,
  recordClaudeRateLimit,
} from "~/services/claude/limit-headers"

import { testConnection, testCredential } from "./claude-cli-fixtures"
import { quotaAvailability } from "~/lib/quota/allowance"

const FIVE = Date.parse("2026-11-01T05:00:00Z") / 1000
const WEEK = Date.parse("2026-11-07T00:00:00Z") / 1000

afterEach(() => __resetProviderConnectionsForTest())

test.each([0.2, 1])(
  "secondary events update typed allowance without changing account waits (used=%s)",
  (used) => {
    const connection = connectionWithQuota()
    const primary = connection.credentials.at(0)!
    const primaryQuota = primary.quota
    const secondary = testCredential({
      id: "secondary",
      status: "cooldown",
      cooldownUntil: Date.now() + 60_000,
      quota: {
        fetchedAt: Date.now(),
        unlimited: false,
        allowance: {
          state: "known",
          windows: [{ id: "five_hour", used: 1 - used }],
        },
      },
    })
    connection.credentials.push(secondary)
    recordClaudeRateLimit(connection.id, secondary.id, {
      unifiedWindows: { five_hour: { utilization: used } },
    })
    expect(secondary.quota?.allowance?.windows[0]?.used).toBe(used)
    expect(quotaAvailability(secondary.quota!)).toBe(
      used === 1 ? "exhausted" : "available",
    )
    expect(secondary.status).toBe("cooldown")
    expect(secondary.cooldownUntil).toBeGreaterThan(Date.now())
    expect(primary.quota).toBe(primaryQuota)
    expect(primary.status).toBe("ready")
  },
)

test.each([false, true])(
  "fresh usage does not inherit an expired reset (expired=%s)",
  (expired) => {
    const connection = connectionWithQuota()
    const credential = connection.credentials.at(0)!
    const reset = Date.now() + (expired ? -60_000 : 60_000)
    credential.quota!.allowance = {
      state: "known",
      windows: [{ id: "five_hour", used: 0.2, resetsAtMs: reset }],
    }
    recordClaudeRateLimit(connection.id, credential.id, {
      unifiedWindows: { five_hour: { utilization: 1 } },
    })
    const updated = getProviderConnection(connection.id)!.credentials.at(0)!
    expect(updated.status).toBe("quota_exhausted")
    expect(updated.quota?.allowance?.windows[0]?.used).toBe(1)
    expect(updated.quota?.allowance?.windows[0]?.resetsAtMs).toBe(
      expired ? undefined : reset,
    )
  },
)

function connectionWithQuota() {
  const connection = testConnection()
  connection.credentials[0].quota = {
    fetchedAt: Date.now(),
    unlimited: false,
    provider: "claude",
    details: {
      five_hour: {
        utilization: 0.42,
        resets_at: new Date(FIVE * 1000).toISOString(),
      },
      seven_day: {
        utilization: 0.17,
        resets_at: new Date(WEEK * 1000).toISOString(),
      },
      seven_day_opus: { utilization: 0.9, resets_at: "2026-11-07T00:00:00Z" },
    },
  }
  upsertProviderConnection(connection)
  return connection
}

test("headers carry a 0-1 share and a Unix-seconds reset per window, as Anthropic's do", () => {
  expect(
    claudeLimitHeaders(connectionWithQuota().credentials[0].quota?.details),
  ).toEqual({
    "anthropic-ratelimit-unified-5h-utilization": "0.42",
    "anthropic-ratelimit-unified-5h-reset": String(FIVE),
    "anthropic-ratelimit-unified-7d-utilization": "0.17",
    "anthropic-ratelimit-unified-7d-reset": String(WEEK),
  })
  // A window without a reset, or no quota at all, says nothing.
  expect(claudeLimitHeaders({ five_hour: { utilization: 0.4 } })).toEqual({})
  expect(claudeLimitHeaders(undefined)).toEqual({})
})

test("a reply carries them on both the JSON and the streamed response", async () => {
  const connection = connectionWithQuota()
  const identity = {
    ownerId: connection.id,
    connectionId: connection.id,
    credentialId: connection.credentials[0].id,
    provider: "claude",
  }
  const app = new Hono()
  app.get("/json", (c) => {
    applyClaudeLimitHeaders(c, identity)
    return c.json({ ok: true })
  })
  app.get("/sse", (c) => {
    applyClaudeLimitHeaders(c, identity)
    return handleSseStream(c, async (stream) => {
      await stream.writeSSE({ data: "{}" })
    })
  })
  for (const path of ["/json", "/sse"]) {
    const response = await app.request(path)
    expect(
      response.headers.get("anthropic-ratelimit-unified-5h-utilization"),
    ).toBe("0.42")
    expect(response.headers.get("anthropic-ratelimit-unified-7d-reset")).toBe(
      String(WEEK),
    )
    await response.text()
  }
})

test("Claude Code's rate_limit_event updates the account's windows for the next reply", () => {
  const connection = connectionWithQuota()
  const next = FIVE + 3600
  recordClaudeRateLimit(connection.id, connection.credentials[0].id, {
    rateLimitType: "five_hour",
    status: "allowed_warning",
    unifiedWindows: {
      five_hour: { utilization: 0.63, resetsAt: next },
      seven_day: { utilization: 0.2, resetsAt: WEEK, status: "allowed" },
    },
  })
  const details = getProviderConnection(connection.id)?.credentials[0].quota
    ?.details
  expect(claudeLimitHeaders(details)).toMatchObject({
    "anthropic-ratelimit-unified-5h-status": "allowed_warning",
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.63",
    "anthropic-ratelimit-unified-5h-reset": String(next),
    "anthropic-ratelimit-unified-7d-utilization": "0.2",
  })
  // Windows the event does not carry are kept.
  expect(details?.seven_day_opus).toMatchObject({ utilization: 0.9 })
  recordClaudeRateLimit(connection.id, connection.credentials[0].id, {
    rateLimitType: "five_hour",
    status: "unrecognized",
    utilization: 0.64,
    resetsAt: next,
  })
  const updated = claudeLimitHeaders(
    getProviderConnection(connection.id)?.credentials[0].quota?.details,
  )
  expect(updated["anthropic-ratelimit-unified-5h-status"]).toBeUndefined()
  expect(updated["anthropic-ratelimit-unified-7d-status"]).toBe("allowed")
})

test("CLI events apply exhaustion but leave recovery, waits and the poll clock to the poll", () => {
  const connection = connectionWithQuota()
  const credentialId = connection.credentials[0]!.id
  const polledAt = connection.credentials[0]!.quota!.fetchedAt
  recordClaudeRateLimit(connection.id, credentialId, {
    unifiedWindows: { five_hour: { utilization: 1 } },
  })
  let credential = getProviderConnection(connection.id)!.credentials[0]!
  expect(credential.quota?.allowance).toMatchObject({
    partial: true,
    windows: [{ id: "five_hour", used: 1 }],
  })
  expect(credential.status).toBe("quota_exhausted")
  // The poll interval runs from the poll; an event must not keep postponing it.
  expect(credential.quota?.fetchedAt).toBe(polledAt)

  // A reset-only event measured nothing: the stored exhaustion stands.
  recordClaudeRateLimit(connection.id, credentialId, {
    unifiedWindows: { five_hour: { resetsAt: Date.now() / 1000 + 3600 } },
  })
  credential = getProviderConnection(connection.id)!.credentials[0]!
  expect(credential.quota?.allowance?.state).toBe("known")
  expect(
    credential.quota?.allowance?.windows.find((w) => w.id === "five_hour"),
  ).toMatchObject({ used: 1 })
  expect(credential.status).toBe("quota_exhausted")

  // Capacity heard from a concurrent turn updates the numbers but lifts no wait.
  credential.status = "cooldown"
  credential.cooldownUntil = Date.now() + 60_000
  recordClaudeRateLimit(connection.id, credentialId, {
    unifiedWindows: {
      five_hour: { utilization: 0.25 },
      seven_day: { resetsAt: Date.now() / 1000 + 3600 },
    },
  })
  credential = getProviderConnection(connection.id)!.credentials[0]!
  expect(credential.status).toBe("cooldown")
  expect(credential.cooldownUntil).toBeGreaterThan(Date.now())
  expect(
    credential.quota?.allowance?.windows.find((w) => w.id === "five_hour"),
  ).toMatchObject({ used: 0.25 })
  expect(
    credential.quota?.allowance?.windows.find((w) => w.id === "seven_day")
      ?.used,
  ).toBeUndefined()
  expect(credential.quota?.details?.seven_day_opus).toMatchObject({
    utilization: 0.9,
  })
})

test("the translator hands Claude Code's rate_limit_event over, not to the client", async () => {
  const seen: Array<unknown> = []
  async function* lines() {
    yield JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: FIVE } },
      },
    })
  }
  const events = []
  for await (const event of translateClaudeStreamJson(lines(), {
    model: "m",
    onRateLimit: (info) => seen.push(info),
  }))
    events.push(event)
  expect(seen).toEqual([
    {
      status: "allowed",
      unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: FIVE } },
    },
  ])
  expect(JSON.stringify(events)).not.toContain("rate_limit")
})
