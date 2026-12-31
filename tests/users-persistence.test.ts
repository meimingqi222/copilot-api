import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { PATHS, redirectPathsToDir } from "~/lib/paths"
import { state } from "~/lib/state"
import {
  createUser,
  loadUsers,
  stopUserTokenFlusherForTest,
  updateUser,
} from "~/lib/users"

const isolationRoot = PATHS.APP_DIR
let tempAppDir = ""
const originalAdminPassword = state.adminPassword

beforeEach(async () => {
  state.users = []
  state.adminPassword = undefined
  tempAppDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `users-persistence-${randomUUID()}-`),
  )
  redirectPathsToDir(tempAppDir)
})

afterEach(async () => {
  stopUserTokenFlusherForTest()
  state.users = []
  state.adminPassword = originalAdminPassword
  redirectPathsToDir(isolationRoot)
  await fs.rm(tempAppDir, { recursive: true, force: true }).catch(() => {})
})

async function readUsers(): Promise<Array<{ id: string; username: string }>> {
  return JSON.parse(await fs.readFile(PATHS.USERS_PATH, "utf8")) as Array<{
    id: string
    username: string
  }>
}

async function blockUsersSave(): Promise<() => Promise<void>> {
  const hidden = `${PATHS.USERS_PATH}.held`
  await fs.rename(PATHS.USERS_PATH, hidden)
  await fs.mkdir(PATHS.USERS_PATH)
  return async () => {
    await fs.rm(PATHS.USERS_PATH, { recursive: true })
    await fs.rename(hidden, PATHS.USERS_PATH)
  }
}

describe("users.json durable configuration contracts", () => {
  test("a cold reload restores user roles, model grants and API keys", async () => {
    const user = await createUser("alice", 42, "user", ["gpt-5"])
    state.users = []
    await loadUsers()
    expect(state.users).toEqual([
      expect.objectContaining({
        id: user.id,
        username: "alice",
        quotaLimit: 42,
        allowedModels: ["gpt-5"],
        role: "user",
      }),
    ])
    expect(state.users[0]?.apiKeys).toEqual([
      expect.objectContaining({
        keyFingerprint: expect.any(String),
        enabled: true,
      }),
    ])
    expect(state.users[0]?.hashedApiKey).toBe(
      state.users[0]?.apiKeys?.[0]?.hashedKey ?? "",
    )
  })

  test("a failed save rolls back the in-memory edit", async () => {
    const user = await createUser("alice")
    const restore = await blockUsersSave()
    try {
      await expect(
        updateUser(user.id, { username: "renamed" }),
      ).rejects.toThrow()
      expect(state.users.map((item) => item.username)).toEqual(["alice"])
    } finally {
      await restore()
    }
    expect((await readUsers()).map((item) => item.username)).toEqual(["alice"])
  })

  test("concurrent failures restore the last committed snapshot without losing peers", async () => {
    await createUser("committed")
    const restore = await blockUsersSave()
    try {
      const results = await Promise.allSettled([
        createUser("failed-a"),
        createUser("failed-b"),
        createUser("failed-c"),
      ])
      expect(results.every((result) => result.status === "rejected")).toBe(true)
      expect(state.users.map((item) => item.username)).toEqual(["committed"])
    } finally {
      await restore()
    }
    expect((await readUsers()).map((item) => item.username)).toEqual([
      "committed",
    ])
  })

  test("concurrent successful creates are all present after a cold reload", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => createUser(`user-${i}`)),
    )
    state.users = []
    await loadUsers()
    expect(state.users).toHaveLength(20)
    expect(new Set(state.users.map((item) => item.username)).size).toBe(20)
  })

  test("a corrupt users file rejects loading and preserves the backup", async () => {
    const corrupt = "{ not json"
    const backup = JSON.stringify([{ id: "backup-user" }], null, 2)
    await fs.writeFile(PATHS.USERS_PATH, corrupt)
    await fs.writeFile(`${PATHS.USERS_PATH}.bak`, backup)
    await expect(loadUsers()).rejects.toThrow(/corrupt.*left unchanged/i)
    expect(await fs.readFile(PATHS.USERS_PATH, "utf8")).toBe(corrupt)
    expect(await fs.readFile(`${PATHS.USERS_PATH}.bak`, "utf8")).toBe(backup)
  })
})
