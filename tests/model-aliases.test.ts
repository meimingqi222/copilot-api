import { beforeEach, describe, expect, spyOn, test } from "bun:test"

import type { TestAccount as Account } from "./helpers/set-accounts"

import {
  __resetModelAliasesForTest,
  listModelAliases,
  loadModelAliases,
  replaceModelAliases,
  resolveModelAlias,
} from "~/lib/model-aliases"
import {
  __resetProviderConnectionsForTest,
  createConnection,
} from "~/lib/provider-connections"
import { buildRouteTargets, resolveModelRouting } from "~/lib/route-target"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"

import { setTestAccounts } from "./helpers/set-accounts"

beforeEach(() => {
  __resetProviderConnectionsForTest()
  __resetModelAliasesForTest()
  setTestAccounts([])
})

async function addConnection(id: string, model = "grok-4.5") {
  return createConnection({
    id,
    name: id,
    protocol: "openai-compatible",
    baseUrl: "",
    credentials: [{ id: `${id}-key`, value: "secret", authMode: "bearer" }],
    models: [
      {
        publicId: model,
        upstreamId: `${model}-build`,
        endpoints: ["chat"],
        enabled: true,
        aliases: ["legacy-grok"],
      },
    ],
  })
}

describe("global model aliases", async () => {
  test("matches exact, prefix and pattern with specificity priority", async () => {
    await replaceModelAliases([
      {
        id: "pattern",
        kind: "pattern",
        from: "gk-*",
        to: "grok-*",
        enabled: true,
      },
      {
        id: "prefix",
        kind: "prefix",
        from: "gk-",
        to: "prefix-",
        enabled: true,
      },
      {
        id: "exact",
        kind: "exact",
        from: "gk-4.5",
        to: "exact-4.5",
        enabled: true,
      },
    ])
    expect(resolveModelAlias("gk-4.5").resolvedModelId).toBe("exact-4.5")
    expect(resolveModelAlias("gk-4.3").resolvedModelId).toBe("prefix-4.3")
  })

  test("chains aliases and stops cycles", async () => {
    await replaceModelAliases([
      { id: "a", kind: "exact", from: "a", to: "b", enabled: true },
      { id: "b", kind: "exact", from: "b", to: "c", enabled: true },
      { id: "c", kind: "exact", from: "c", to: "a", enabled: true },
    ])
    const result = resolveModelAlias("a")
    expect(result.aliasChain).toEqual(["a", "b", "c"])
    expect(result.resolvedModelId).toBe("c")
  })

  test("real model and per-connection aliases take priority", async () => {
    await addConnection("xai-1")
    await replaceModelAliases([
      {
        id: "global",
        kind: "exact",
        from: "grok-4.5",
        to: "wrong",
        enabled: true,
      },
      {
        id: "legacy",
        kind: "exact",
        from: "legacy-grok",
        to: "wrong",
        enabled: true,
      },
    ])
    expect(resolveModelAlias("grok-4.5").resolvedModelId).toBe("grok-4.5")
    expect(resolveModelAlias("legacy-grok").resolvedModelId).toBe("legacy-grok")
  })

  test("scope narrows route candidates without changing replacement", async () => {
    await addConnection("xai-1")
    await addConnection("other")
    await replaceModelAliases([
      {
        id: "xai-only",
        kind: "exact",
        from: "gk-4.5",
        to: "grok-4.5",
        enabled: true,
        scope: { connectionIds: ["xai-1"] },
      },
    ])
    const routing = resolveModelRouting("gk-4.5")
    expect(routing.modelId).toBe("grok-4.5")
    const targets = buildRouteTargets({
      publicModelId: routing.modelId,
      aliasRestriction: routing.aliasRestriction,
      endpoint: "chat",
    })
    expect(targets.map((target) => target.connectionId)).toEqual(["xai-1"])
  })

  test("connectionId/model preserves the connection pin", async () => {
    await addConnection("xai-1")
    await replaceModelAliases([
      {
        id: "gk",
        kind: "pattern",
        from: "gk-*",
        to: "grok-*",
        enabled: true,
      },
    ])
    const routing = resolveModelRouting("xai-1/gk-4.5")
    expect(routing.connectionId).toBe("xai-1")
    expect(routing.modelId).toBe("grok-4.5")
    const targets = buildRouteTargets({
      ...routing,
      publicModelId: routing.modelId,
      endpoint: "chat",
    })
    expect(targets[0]?.upstreamModelId).toBe("grok-4.5-build")
  })

  test("round-trips persisted aliases through a cold reload", async () => {
    await replaceModelAliases([
      {
        id: "keep",
        kind: "exact",
        from: "short",
        to: "full-model",
        enabled: true,
      },
    ])
    __resetModelAliasesForTest()
    state.modelAliases = []
    loadModelAliases()
    expect(listModelAliases()).toEqual([
      expect.objectContaining({ id: "keep", from: "short", to: "full-model" }),
    ])
    expect(state.modelAliases).toEqual(listModelAliases())
  })

  test("a failed save leaves both the rule list and readiness snapshot unchanged", async () => {
    const original = [
      { id: "old", kind: "exact", from: "old", to: "old-model", enabled: true },
    ] as const
    await replaceModelAliases([...original])
    const write = spyOn(statsStore, "setConfig").mockImplementation(() => {
      throw new Error("sqlite write failed")
    })
    try {
      await expect(
        replaceModelAliases([
          {
            id: "new",
            kind: "exact",
            from: "new",
            to: "new-model",
            enabled: true,
          },
        ]),
      ).rejects.toThrow("sqlite write failed")
      expect(listModelAliases().map((rule) => rule.id)).toEqual(["old"])
      expect(state.modelAliases.map((rule) => rule.id)).toEqual(["old"])
    } finally {
      write.mockRestore()
    }
  })

  test("corrupt config throws without replacing its stored value", async () => {
    statsStore.setConfig("model_aliases", "{ broken")
    const original = statsStore.getConfig("model_aliases")
    try {
      expect(() => loadModelAliases()).toThrow(/corrupt.*left unchanged/i)
      expect(statsStore.getConfig("model_aliases")).toBe(original)
    } finally {
      statsStore.setConfig("model_aliases", "[]")
    }
  })

  test("routes aliases through an xai-native account connection", async () => {
    const account: Account = {
      id: "xai-account",
      label: "xAI",
      provider: "xai",
      enabled: true,
      priority: 0,
      createdAt: Date.now(),
      availableModels: [
        {
          id: "grok-4.5",
          name: "Grok 4.5",
          vendor: "xai",
          upstreamId: "grok-4.5-build",
          pickerEnabled: true,
          supportedEndpoints: ["chat"],
        },
      ],
    }
    setTestAccounts([account])
    await replaceModelAliases([
      {
        id: "gk",
        kind: "pattern",
        from: "gk-*",
        to: "grok-*",
        enabled: true,
      },
    ])
    const routing = resolveModelRouting("gk-4.5")
    const targets = buildRouteTargets({
      publicModelId: routing.modelId,
      aliasRestriction: routing.aliasRestriction,
      endpoint: "chat",
    })
    expect(targets[0]?.connectionId).toBe("xai-account")
    expect(targets[0]?.upstreamModelId).toBe("grok-4.5-build")
  })
})
