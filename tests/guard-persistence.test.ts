import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  addBlacklistEntry,
  addUaWhitelistPattern,
  getBlacklist,
  getCustomUaWhitelist,
  loadGuard,
  resetGuardForTest,
  updateGuardConfig,
} from "~/lib/guard"
import { getGuardConfig } from "~/lib/guard-config"
import { PATHS, redirectPathsToDir } from "~/lib/paths"

const isolationRoot = PATHS.APP_DIR
let tempAppDir = ""

beforeEach(async () => {
  resetGuardForTest({ persistence: true })
  tempAppDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `guard-persistence-${randomUUID()}-`),
  )
  redirectPathsToDir(tempAppDir)
})

afterEach(async () => {
  resetGuardForTest()
  redirectPathsToDir(isolationRoot)
  await fs.rm(tempAppDir, { recursive: true, force: true }).catch(() => {})
})

async function blockGuardSave(): Promise<() => Promise<void>> {
  const hidden = `${PATHS.GUARD_PATH}.held`
  await fs.rename(PATHS.GUARD_PATH, hidden)
  await fs.mkdir(PATHS.GUARD_PATH)
  return async () => {
    await fs.rm(PATHS.GUARD_PATH, { recursive: true })
    await fs.rename(hidden, PATHS.GUARD_PATH)
  }
}

describe("guard.json durable configuration contracts", () => {
  test("a cold reload restores thresholds, blacklists and UA whitelist entries", async () => {
    await updateGuardConfig({ repeatedContentThreshold: 9 })
    await addBlacklistEntry({
      type: "ip",
      value: "203.0.113.10",
      reason: "manual",
    })
    await addUaWhitelistPattern("trusted-agent")
    resetGuardForTest({ persistence: true })
    await loadGuard()
    expect(getGuardConfig().repeatedContentThreshold).toBe(9)
    expect(getBlacklist()).toEqual([
      expect.objectContaining({
        type: "ip",
        value: "203.0.113.10",
        reason: "manual",
      }),
    ])
    expect(getCustomUaWhitelist()).toEqual(["trusted-agent"])
  })

  test("a failed save rolls back configuration and memory", async () => {
    await updateGuardConfig({ repeatedContentThreshold: 9 })
    const expected = await fs.readFile(PATHS.GUARD_PATH, "utf8")
    const restore = await blockGuardSave()
    try {
      await expect(
        updateGuardConfig({ repeatedContentThreshold: 99 }),
      ).rejects.toThrow()
      await expect(addUaWhitelistPattern("not-saved")).rejects.toThrow()
      expect(getGuardConfig().repeatedContentThreshold).toBe(9)
      expect(getCustomUaWhitelist()).toEqual([])
    } finally {
      await restore()
    }
    expect(await fs.readFile(PATHS.GUARD_PATH, "utf8")).toBe(expected)
  })

  test("concurrent edits survive a cold reload without losing different fields", async () => {
    await Promise.all([
      updateGuardConfig({ repeatedContentThreshold: 13 }),
      updateGuardConfig({ minSamplesFailureRate: 21 }),
      ...Array.from({ length: 12 }, (_, i) =>
        addUaWhitelistPattern(`agent-${i}`),
      ),
    ])
    resetGuardForTest({ persistence: true })
    await loadGuard()
    expect(getGuardConfig().repeatedContentThreshold).toBe(13)
    expect(getGuardConfig().minSamplesFailureRate).toBe(21)
    expect(getCustomUaWhitelist()).toHaveLength(12)
  })

  test("a corrupt guard file rejects loading and preserves both disk copies", async () => {
    const corrupt = "{ not json"
    const backup = JSON.stringify(
      { uaWhitelist: ["backup"], blacklist: [] },
      null,
      2,
    )
    await fs.writeFile(PATHS.GUARD_PATH, corrupt)
    await fs.writeFile(`${PATHS.GUARD_PATH}.bak`, backup)
    await expect(loadGuard()).rejects.toThrow(/corrupt.*left unchanged/i)
    expect(await fs.readFile(PATHS.GUARD_PATH, "utf8")).toBe(corrupt)
    expect(await fs.readFile(`${PATHS.GUARD_PATH}.bak`, "utf8")).toBe(backup)
  })
})
