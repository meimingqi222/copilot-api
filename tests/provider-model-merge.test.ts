import { afterEach, describe, expect, test } from "bun:test"

import {
  __resetProviderConnectionsForTest,
  createConnection,
  getProviderConnection,
  mergeDiscoveredModels,
  mergeProviderRefreshedModels,
  normalizeModelAliases,
  setConnectionModels,
  updateModel,
  type ModelMapping,
} from "~/lib/provider-connections"
import { refreshModelsForConnection } from "~/lib/utils"
import { initializeProviderRegistry } from "~/services/providers"
import {
  getProviderRuntime,
  registerProvider,
} from "~/services/providers/registry"

function model(
  publicId: string,
  overrides: Partial<ModelMapping> = {},
): ModelMapping {
  return {
    publicId,
    upstreamId: publicId,
    endpoints: ["chat"],
    enabled: true,
    ...overrides,
  }
}

describe("mergeDiscoveredModels", () => {
  test("空列表首次发现:保持上游原值(开箱即用)", () => {
    const discovered = [model("a"), model("b")]
    const { models, added } = mergeDiscoveredModels([], discovered)
    expect(added).toBe(2)
    expect(models.map((m) => m.publicId)).toEqual(["a", "b"])
    expect(models.every((m) => m.enabled)).toBe(true)
  })

  test("非空列表:已存在模型原样保留(含 enabled 与改名)", () => {
    const existing = [
      model("keep", { enabled: true }),
      model("off", { enabled: false }),
      model("renamed", { upstreamId: "upstream-x", enabled: true }),
    ]
    const discovered = [
      model("keep"),
      model("off"),
      model("renamed", { upstreamId: "upstream-x" }),
    ]
    const { models, added } = mergeDiscoveredModels(existing, discovered)
    expect(added).toBe(0)
    expect(models).toHaveLength(3)
    expect(models.find((m) => m.publicId === "off")?.enabled).toBe(false)
    expect(models.find((m) => m.publicId === "renamed")?.upstreamId).toBe(
      "upstream-x",
    )
  })

  test("非空列表:新发现模型默认禁用并对 picker 隐藏", () => {
    const existing = [model("keep")]
    const discovered = [model("keep"), model("new-a"), model("new-b")]
    const { models, added } = mergeDiscoveredModels(existing, discovered)
    expect(added).toBe(2)
    expect(models.map((m) => m.publicId)).toEqual(["keep", "new-a", "new-b"])
    expect(models.find((m) => m.publicId === "keep")?.enabled).toBe(true)
    for (const id of ["new-a", "new-b"]) {
      const m = models.find((x) => x.publicId === id)
      expect(m?.enabled).toBe(false)
      expect(m?.pickerEnabled).toBe(false)
    }
  })

  test("discovered 内重复 id 只追加一次", () => {
    const { models, added } = mergeDiscoveredModels(
      [model("keep")],
      [model("dup"), model("dup")],
    )
    expect(added).toBe(1)
    expect(models.filter((m) => m.publicId === "dup")).toHaveLength(1)
  })

  test("用户改名后上游原名不再当新模型加回来", () => {
    const existing = [
      model("ds-flash", { upstreamId: "deepseek/deepseek-v4-flash" }),
    ]
    const discovered = [
      model("deepseek/deepseek-v4-flash", {
        upstreamId: "deepseek/deepseek-v4-flash",
      }),
      model("other-model", { upstreamId: "other-model" }),
    ]
    const { models, added } = mergeDiscoveredModels(existing, discovered)
    expect(added).toBe(1)
    expect(models.map((m) => m.publicId)).toEqual(["ds-flash", "other-model"])
    expect(models.find((m) => m.publicId === "other-model")?.enabled).toBe(
      false,
    )
  })

  test("用户别名撞上上游 publicId 时不再当新模型加回来", () => {
    const existing = [
      model("my-gpt", {
        upstreamId: "gpt-4o-custom",
        aliases: ["gpt-4o", "GPT4"],
      }),
    ]
    const discovered = [
      model("gpt-4o", { upstreamId: "gpt-4o" }),
      model("gpt4", { upstreamId: "gpt4" }),
      model("other-model", { upstreamId: "other-model" }),
    ]
    const { models, added } = mergeDiscoveredModels(existing, discovered)
    expect(added).toBe(1)
    expect(models.map((m) => m.publicId)).toEqual(["my-gpt", "other-model"])
    expect(models.find((m) => m.publicId === "my-gpt")?.aliases).toEqual([
      "gpt-4o",
      "GPT4",
    ])
  })
})

describe("mergeProviderRefreshedModels", () => {
  test("空列表直接采用上游原值", () => {
    const fresh = [model("a"), model("b")]
    expect(mergeProviderRefreshedModels([], fresh)).toEqual(fresh)
    expect(mergeProviderRefreshedModels(undefined, fresh)).toEqual(fresh)
  })

  test("用户改名按 upstreamId 保留,上游新字段照单全收", () => {
    const existing = [model("my-gpt", { upstreamId: "gpt-4o", enabled: true })]
    const fresh = [
      model("gpt-4o", {
        upstreamId: "gpt-4o",
        name: "GPT-4o (new name)",
        endpoints: ["chat", "responses"] as Array<"chat" | "responses">,
      }),
    ]
    const merged = mergeProviderRefreshedModels(existing, fresh)
    expect(merged).toHaveLength(1)
    expect(merged[0].publicId).toBe("my-gpt")
    expect(merged[0].name).toBe("GPT-4o (new name)")
    expect(merged[0].endpoints).toEqual(["chat", "responses"])
  })

  test("用户禁用粘性保留,上游新增模型原样加入", () => {
    const existing = [model("old-off", { enabled: false })]
    const fresh = [model("old-off"), model("brand-new")]
    const merged = mergeProviderRefreshedModels(existing, fresh)
    expect(merged.find((m) => m.publicId === "old-off")?.enabled).toBe(false)
    expect(merged.find((m) => m.publicId === "brand-new")?.enabled).toBe(true)
  })

  test("用户别名保留,上游移除的模型被丢弃", () => {
    const existing = [
      model("m", { aliases: ["legacy-name"] }),
      model("gone", { enabled: false }),
    ]
    const merged = mergeProviderRefreshedModels(existing, [model("m")])
    expect(merged).toHaveLength(1)
    expect(merged[0].aliases).toEqual(["legacy-name"])
  })

  test("未改名的默认映射跟随上游 publicId", () => {
    const existing = [model("gpt-4o", { upstreamId: "gpt-4o" })]
    const fresh = [model("gpt-4o-v2", { upstreamId: "gpt-4o" })]
    const merged = mergeProviderRefreshedModels(existing, fresh)
    expect(merged[0].publicId).toBe("gpt-4o-v2")
  })

  test("显式改名标记优先于字符串启发式", () => {
    // publicId 与 upstreamId 相同(启发式判定为未改名),但标记位说了算
    const existing = [
      model("X", { upstreamId: "X", metadata: { renamedByUser: true } }),
    ]
    const fresh = [model("Y", { upstreamId: "X" })]
    const merged = mergeProviderRefreshedModels(existing, fresh)
    expect(merged[0].publicId).toBe("X")
  })

  test("head 与 hidden pin 共享 opaque upstream 时不互相改写 publicId", () => {
    // Opaque default-effort SKU: head's upstreamId equals the medium pin's
    // upstreamId. Matching only by upstream used to rewrite the pin to the
    // head name and produce a duplicate publicId.
    const existing = [
      model("gpt-5.1-codex", {
        upstreamId: "MODEL_PRIVATE_9",
        hidden: false,
      }),
      model("gpt-5.1-codex-medium", {
        upstreamId: "MODEL_PRIVATE_9",
        hidden: true,
        pickerEnabled: false,
      }),
      model("gpt-5.1-codex-low", {
        upstreamId: "MODEL_GPT_5_1_CODEX_LOW",
        hidden: true,
        pickerEnabled: false,
      }),
    ]
    const fresh = [
      model("gpt-5.1-codex", {
        upstreamId: "MODEL_PRIVATE_9",
        hidden: false,
      }),
      model("gpt-5.1-codex-medium", {
        upstreamId: "MODEL_PRIVATE_9",
        hidden: true,
        pickerEnabled: false,
      }),
      model("gpt-5.1-codex-low", {
        upstreamId: "MODEL_GPT_5_1_CODEX_LOW",
        hidden: true,
        pickerEnabled: false,
      }),
    ]
    const merged = mergeProviderRefreshedModels(existing, fresh)
    expect(merged.map((m) => m.publicId)).toEqual([
      "gpt-5.1-codex",
      "gpt-5.1-codex-medium",
      "gpt-5.1-codex-low",
    ])
    expect(merged.filter((m) => m.publicId === "gpt-5.1-codex")).toHaveLength(1)
    expect(
      merged.find((m) => m.publicId === "gpt-5.1-codex-medium")?.hidden,
    ).toBe(true)
  })
})

describe("normalizeModelAliases", () => {
  test("缺失/非法输入返回 undefined(调用方保持原值)", () => {
    expect(normalizeModelAliases(undefined)).toBeUndefined()
    expect(normalizeModelAliases("nope")).toBeUndefined()
  })

  test("去空去重(大小写不敏感)并截断", () => {
    expect(normalizeModelAliases([" a ", "", "A", "b", 42])).toEqual(["a", "b"])
  })

  test("空数组表示清空", () => {
    expect(normalizeModelAliases([])).toEqual([])
  })
})

describe("renamedByUser 标记", () => {
  afterEach(() => {
    __resetProviderConnectionsForTest()
  })

  test("updateModel 改名打标,改回 upstreamId 清除", async () => {
    __resetProviderConnectionsForTest()
    await createConnection({
      id: "flag-conn",
      name: "flag",
      protocol: "openai-compatible",
      baseUrl: "https://example.com/v1",
      models: [
        {
          publicId: "gpt-4o",
          upstreamId: "gpt-4o",
          endpoints: ["chat"],
          enabled: true,
        },
      ],
    })
    await updateModel("flag-conn", "gpt-4o", { publicId: "my-gpt" })
    let stored = getProviderConnection("flag-conn")?.models?.[0]
    expect(stored?.publicId).toBe("my-gpt")
    expect(stored?.metadata?.renamedByUser).toBe(true)

    await updateModel("flag-conn", "my-gpt", { publicId: "gpt-4o" })
    stored = getProviderConnection("flag-conn")?.models?.[0]
    expect(stored?.publicId).toBe("gpt-4o")
    expect(stored?.metadata?.renamedByUser).toBeUndefined()
  })

  test("长短 ID 不同的模型改名为上游 ID 后仍能跨重复刷新恢复", async () => {
    const upstreamId = "accounts/fireworks/models/deepseek-v4p1-flash"
    const providerPublicId = "deepseek-v4p1-flash"
    await createConnection({
      id: "opaque-conn",
      name: "opaque",
      protocol: "openai-compatible",
      baseUrl: "https://example.com/v1",
      models: [model(providerPublicId, { upstreamId })],
    })

    // 用户主动选择完整上游 ID，不等于撤销改名：供应商默认的短名并不相同。
    await updateModel("opaque-conn", providerPublicId, { publicId: upstreamId })
    let stored = getProviderConnection("opaque-conn")?.models?.[0]
    expect(stored?.metadata?.renamedByUser).toBe(true)
    expect(stored?.metadata?.providerPublicId).toBe(providerPublicId)

    const fresh = [
      model(providerPublicId, {
        upstreamId,
        metadata: { contextWindow: 128_000 },
      }),
    ]
    // 改名标记必须随合并结果进入下一轮；否则第二次刷新会恢复供应商短名。
    const once = mergeProviderRefreshedModels([stored!], fresh)
    const twice = mergeProviderRefreshedModels(once, fresh)
    expect(once[0].publicId).toBe(upstreamId)
    expect(once[0].metadata).toEqual({
      contextWindow: 128_000,
      providerPublicId,
      renamedByUser: true,
    })
    expect(twice[0].publicId).toBe(upstreamId)
    expect(twice[0].metadata?.renamedByUser).toBe(true)

    // 改回供应商默认短名才撤销显式改名。
    await updateModel("opaque-conn", upstreamId, { publicId: providerPublicId })
    stored = getProviderConnection("opaque-conn")?.models?.[0]
    expect(stored?.metadata?.renamedByUser).toBeUndefined()
    expect(stored?.metadata?.providerPublicId).toBeUndefined()
  })

  test("runtime 自己先写回新列表时,改名/开关/别名仍经刷新保留", async () => {
    // Repro of the river/minimax regression: OAuth/Copilot runtimes call
    // setConnectionModels(connection, fresh) inside refreshModels, so merging
    // `conn.models` after the call merged the fresh list with itself and wiped
    // the user layer on every 10-minute model refresh.
    __resetProviderConnectionsForTest()
    initializeProviderRegistry()
    const previousRuntime = getProviderRuntime("river")
    try {
      await createConnection({
        id: "river-refresh",
        name: "river",
        protocol: "river-native",
        baseUrl: "https://example.test",
        credentials: [{ id: "river-cred", value: "token", authMode: "bearer" }],
        models: [
          model("deepseek-ai/deepseek-v4.1-flash-1214", {
            upstreamId: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
            endpoints: ["responses"],
          }),
        ],
      })
      await updateModel(
        "river-refresh",
        "deepseek-ai/deepseek-v4.1-flash-1214",
        {
          publicId: "deepseek-v4.1-flash",
          enabled: false,
          aliases: ["ds-flash"],
        },
      )
      const fresh = [
        model("deepseek-ai/deepseek-v4.1-flash-1214", {
          upstreamId: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
          endpoints: ["responses"],
        }),
      ]
      registerProvider({
        ...previousRuntime,
        async refreshModels(connection) {
          setConnectionModels(connection, fresh)
          return fresh
        },
      })

      await refreshModelsForConnection(getProviderConnection("river-refresh")!)

      const stored = getProviderConnection("river-refresh")?.models ?? []
      expect(stored).toHaveLength(1)
      expect(stored[0].publicId).toBe("deepseek-v4.1-flash")
      expect(stored[0].metadata?.renamedByUser).toBe(true)
      expect(stored[0].metadata?.providerPublicId).toBe(
        "deepseek-ai/deepseek-v4.1-flash-1214",
      )
      expect(stored[0].enabled).toBe(false)
      expect(stored[0].aliases).toEqual(["ds-flash"])
    } finally {
      registerProvider(previousRuntime)
    }
  })
})
