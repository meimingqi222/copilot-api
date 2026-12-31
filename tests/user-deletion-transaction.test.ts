import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import syncFs from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  __resetModelAliasesForTest,
  listModelAliases,
  loadModelAliases,
  replaceModelAliases,
} from "~/lib/model-aliases"
import { PATHS, redirectPathsToDir } from "~/lib/paths"
import {
  __resetProviderConnectionsForTest,
  createConnection,
  initializeProviderConnections,
  listProviderConnections,
} from "~/lib/provider-connections"
import {
  clearRoutingGroupsCacheForTest,
  listRoutingGroups,
  upsertRoutingGroup,
} from "~/lib/routing-groups"
import { state } from "~/lib/state"
import { deleteUserCascade } from "~/lib/user-deletion"
import { statsStore } from "~/lib/stats-store"
import {
  clearVerifyCacheForTest,
  createUser,
  findUserById,
  loadUsers,
} from "~/lib/users"
import { server } from "~/server"

import {
  adminRequest,
  clearAdminAuth,
  setupAdminAuth,
} from "./admin-test-utils"

const isolationRoot = PATHS.APP_DIR
const originalUsers = state.users
let tempDir = ""
let ownerId = ""

beforeEach(async () => {
  tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "user-deletion-" + randomUUID() + "-"),
  )
  redirectPathsToDir(tempDir)
  state.users = []
  state.adminPassword = undefined
  __resetProviderConnectionsForTest({ persistenceEnabled: true })
  __resetModelAliasesForTest()
  clearRoutingGroupsCacheForTest()
  clearVerifyCacheForTest()
  setupAdminAuth()
  await initializeProviderConnections()

  await createUser("root-admin", 0, "admin")
  const owner = await createUser("owned-user", 12, "user", ["gpt-user"])
  ownerId = owner.id
  await createConnection({
    id: "owned-connection",
    name: "Owned connection",
    protocol: "openai-compatible",
    baseUrl: "",
    ownerUserId: ownerId,
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [
      { id: "owned-key", value: "test-secret", authMode: "bearer" },
    ],
    models: [
      {
        publicId: "gpt-user",
        upstreamId: "gpt-user",
        enabled: true,
        endpoints: ["chat"],
      },
    ],
  })
  await upsertRoutingGroup({
    id: "owned-group",
    name: "Owned group",
    ownerUserId: ownerId,
    members: ["gpt-user"],
    rules: [],
  })
  await replaceModelAliases([
    {
      id: "owned-alias",
      kind: "exact",
      from: "owned-short",
      to: "gpt-user",
      enabled: true,
      ownerUserId: ownerId,
    },
    {
      id: "other-alias",
      kind: "exact",
      from: "other",
      to: "gpt-other",
      enabled: true,
    },
  ])

  loadModelAliases()
})

afterEach(async () => {
  redirectPathsToDir(isolationRoot)
  __resetProviderConnectionsForTest({ persistenceEnabled: true })
  __resetModelAliasesForTest()
  await replaceModelAliases([])
  clearRoutingGroupsCacheForTest()
  clearVerifyCacheForTest()
  clearAdminAuth()
  state.users = originalUsers
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
})

async function deleteRequest(id = ownerId): Promise<Response> {
  return server.fetch(
    adminRequest("http://localhost/admin/api/users/" + id, {
      method: "DELETE",
    }),
  )
}

async function fixtureSnapshot() {
  return {
    user: structuredClone(findUserById(ownerId)),
    connections: structuredClone(listProviderConnections()),
    groups: await listRoutingGroups(),
    aliases: listModelAliases(),
  }
}

async function expectSnapshotUnchanged(
  snapshot: Awaited<ReturnType<typeof fixtureSnapshot>>,
  options: { onlyAfterRestart?: boolean } = {},
) {
  if (!options.onlyAfterRestart) {
    expect(findUserById(ownerId)).toEqual(snapshot.user)
    expect(listProviderConnections()).toEqual(snapshot.connections)
    expect(await listRoutingGroups()).toEqual(snapshot.groups)
    expect(listModelAliases()).toEqual(snapshot.aliases)
  }

  // Cold-load all four stores rather than checking only repaired memory.
  state.users = []
  __resetProviderConnectionsForTest({ persistenceEnabled: true })
  __resetModelAliasesForTest()
  clearRoutingGroupsCacheForTest()
  await Promise.all([loadUsers(), initializeProviderConnections()])
  loadModelAliases()
  expect(findUserById(ownerId)).toEqual(snapshot.user)
  expect(listProviderConnections()).toEqual(snapshot.connections)
  expect(await listRoutingGroups()).toEqual(snapshot.groups)
  expect(listModelAliases()).toEqual(snapshot.aliases)
}

async function blockSave(filePath: string): Promise<() => Promise<void>> {
  const held = filePath + ".held"
  await fs.rename(filePath, held)
  await fs.mkdir(filePath)
  let restored = false
  return async () => {
    if (restored) return
    await fs.rm(filePath, { recursive: true })
    await fs.rename(held, filePath)
    restored = true
  }
}

describe("user deletion cross-file transaction", () => {
  test("a successful deletion removes only the owner's resources", async () => {
    const response = await deleteRequest()
    expect(response.status).toBe(200)
    expect(findUserById(ownerId)).toBeUndefined()
    expect(listProviderConnections()).toEqual([])
    expect(await listRoutingGroups()).toEqual([])
    expect(listModelAliases().map((rule) => rule.id)).toEqual(["other-alias"])
  })

  test("a connection save failure preserves all ownership data", async () => {
    const snapshot = await fixtureSnapshot()
    const restore = await blockSave(PATHS.PROVIDER_CONNECTIONS_PATH)
    try {
      await expect(deleteUserCascade(ownerId)).rejects.toThrow(
        /EPERM|operation not permitted/,
      )
      await restore()
      await expectSnapshotUnchanged(snapshot)
    } finally {
      await restore()
    }
  })

  test("a rollback failure is explicit and preserves the original backup", async () => {
    const snapshot = await fixtureSnapshot()
    const write = statsStore.setConfig.bind(statsStore)
    let failed = false
    const spy = spyOn(statsStore, "setConfig").mockImplementation(
      (key, value) => {
        if (key === "model_aliases" && !failed) {
          failed = true
          // deleteProviderConnectionsForOwner has committed at this point. Make only its
          // later compensation fail, rather than failing their first deletion.
          syncFs.copyFileSync(
            PATHS.PROVIDER_CONNECTIONS_PATH,
            PATHS.PROVIDER_CONNECTIONS_PATH + ".held",
          )
          syncFs.rmSync(PATHS.PROVIDER_CONNECTIONS_PATH)
          syncFs.mkdirSync(PATHS.PROVIDER_CONNECTIONS_PATH)
          throw new Error("injected alias save failure")
        }
        write(key, value)
      },
    )
    let failure: unknown
    try {
      await deleteUserCascade(ownerId)
    } catch (error) {
      failure = error
    } finally {
      spy.mockRestore()
    }
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
    expect(String((failure as AggregateError).errors[0])).toContain(
      "injected alias save failure",
    )
    expect(String((failure as AggregateError).errors[1])).toMatch(/EPERM/)

    try {
      expect(
        await fs.readFile(PATHS.PROVIDER_CONNECTIONS_PATH + ".held", "utf8"),
      ).toContain('"connections": []')
      const backup = JSON.parse(
        await fs.readFile(PATHS.PROVIDER_CONNECTIONS_PATH + ".bak", "utf8"),
      ) as { connections: unknown }
      expect(backup.connections).toEqual(snapshot.connections)
    } finally {
      await fs.rm(PATHS.PROVIDER_CONNECTIONS_PATH, {
        recursive: true,
        force: true,
      })
      // Persistent write failure leaves the untouched backup as the explicit
      // recovery point; partial compensation never masquerades as success.
      await fs.copyFile(
        PATHS.PROVIDER_CONNECTIONS_PATH + ".bak",
        PATHS.PROVIDER_CONNECTIONS_PATH,
      )
    }
    await expectSnapshotUnchanged(snapshot, { onlyAfterRestart: true })
  })

  test("an alias save failure restores already-removed connections", async () => {
    const snapshot = await fixtureSnapshot()
    const write = statsStore.setConfig.bind(statsStore)
    let failed = false
    const spy = spyOn(statsStore, "setConfig").mockImplementation(
      (key, value) => {
        if (key === "model_aliases" && !failed) {
          failed = true
          throw new Error("injected alias save failure")
        }
        write(key, value)
      },
    )
    try {
      expect((await deleteRequest()).status).toBe(500)
      await expectSnapshotUnchanged(snapshot)
    } finally {
      spy.mockRestore()
    }
  })

  test("a routing save failure restores connections and aliases", async () => {
    const snapshot = await fixtureSnapshot()
    const groupsPath = PATHS.APP_DIR + "/routing-groups.json"
    const restore = await blockSave(groupsPath)
    try {
      expect((await deleteRequest()).status).toBe(500)
      await restore()
      await expectSnapshotUnchanged(snapshot)
    } finally {
      await restore()
    }
  })

  test("a final user save failure restores every removed resource", async () => {
    const snapshot = await fixtureSnapshot()
    const restore = await blockSave(PATHS.USERS_PATH)
    try {
      expect((await deleteRequest()).status).toBe(500)
      await restore()
      await expectSnapshotUnchanged(snapshot)
    } finally {
      await restore()
    }
  })

  test("concurrent deletion cannot remove the last enabled admin", async () => {
    const second = await createUser("second-admin", 0, "admin")
    const root = state.users.find((user) => user.username === "root-admin")!
    const responses = await Promise.all([
      deleteRequest(root.id),
      deleteRequest(second.id),
    ])
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 400,
    ])
    expect(
      state.users.filter((user) => user.role === "admin" && user.enabled),
    ).toHaveLength(1)
  })
})
