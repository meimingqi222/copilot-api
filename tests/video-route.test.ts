import { afterEach, beforeEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { PATHS, redirectPathsToDir } from "~/lib/paths"
import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import {
  __resetProviderConnectionsForTest,
  createConnection,
  updateConnection,
} from "~/lib/provider-connections"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { server } from "~/server"
import { __resetVideoTaskAffinityForTest } from "~/services/xai/video-affinity"

const isolationRoot = PATHS.APP_DIR
let tempAppDir: string
const originalFetch = globalThis.fetch
const originalApiKey = state.legacyApiKey

async function createXaiVideoConnection(
  id: string,
  baseUrl: string,
  priority: number,
): Promise<void> {
  await createConnection({
    id,
    name: id,
    protocol: "xai-native",
    baseUrl,
    priority,
    credentials: [
      {
        id: `${id}-cred`,
        value: `token-${id}`,
        authMode: "bearer",
      },
    ],
    models: [
      {
        publicId: "grok-imagine-video",
        upstreamId: "grok-imagine-video",
        endpoints: ["videos"],
        enabled: true,
      },
    ],
  })
}

beforeEach(async () => {
  tempAppDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `video-route-test-${randomUUID()}-`),
  )
  redirectPathsToDir(tempAppDir)
  __resetProviderConnectionsForTest()
  __resetVideoTaskAffinityForTest()
  statsStore.clearUsageStatsForTest()
  resetProtectedRouteGuardForTest()
  resetAdaptiveRateLimiterForTest()
  state.legacyApiKey = undefined
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  redirectPathsToDir(isolationRoot)
  __resetProviderConnectionsForTest()
  __resetVideoTaskAffinityForTest()
  state.legacyApiKey = originalApiKey
  resetAdaptiveRateLimiterForTest()
  await fs.rm(tempAppDir, { recursive: true, force: true }).catch(() => {})
})

test("video retrieval stays on the account that created the task", async () => {
  await createXaiVideoConnection("xai-a", "https://a.test/v1", 0)
  await createXaiVideoConnection("xai-b", "https://b.test/v1", 1)
  const calls: Array<{ url: string; auth: string | null }> = []
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push({
        url: target,
        auth: new Headers(init?.headers).get("authorization"),
      })
      if (target.endsWith("/videos/generations")) {
        return new Response(JSON.stringify({ request_id: "vid_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (target.endsWith("/videos/vid_1")) {
        return new Response(
          JSON.stringify({
            status: "completed",
            model: "grok-imagine-video",
            video: { url: "https://cdn.test/v.mp4" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error(`unexpected url ${target}`)
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch

  const created = await server.fetch(
    new Request("http://localhost/v1/videos/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "grok-imagine-video",
        prompt: "a cat surfing",
      }),
    }),
  )
  expect(created.status).toBe(200)
  expect(calls[0]?.auth).toContain("token-xai-a")

  // Without recorded affinity, admission would now prefer xai-b.
  await updateConnection("xai-b", { priority: -1 })

  const retrieved = await server.fetch(
    new Request("http://localhost/v1/videos/vid_1"),
  )
  expect(retrieved.status).toBe(200)
  expect(await retrieved.json()).toMatchObject({
    id: "vid_1",
    status: "completed",
    video_url: "https://cdn.test/v.mp4",
  })
  expect(calls[1]?.url).toBe("https://api.x.ai/v1/videos/vid_1")
  expect(calls[1]?.auth).toContain("token-xai-a")
})
