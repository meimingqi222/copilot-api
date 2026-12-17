import { afterEach, expect, test } from "bun:test"

import type { ModelMapping } from "~/lib/provider-connections"
import {
  __resetTraeCnFunctionStateForTest,
  traeCnFunctionOrder,
  traeCnListModels,
  traeCnChatBody,
  traeCnModelCapabilities,
  traeIdentityOf,
} from "~/services/trae-cn/client"
import { TRAE_SITES } from "~/services/trae-cn/sites"

afterEach(__resetTraeCnFunctionStateForTest)

test("Trae discovers solo_coder and uses account-specific vision and reasoning levels", async () => {
  const listed = await traeCnListModels(
    async (_url, body) => {
      expect(body.functions).toContain("solo_coder")
      return {
        status: 200,
        text: "",
        v: {
          function_configs: [
            {
              function: "solo_coder",
              config_info_list: [
                {
                  ...model("kimi-k3", "Kimi K3"),
                  multimodal: true,
                  reasoning_effort_config: {
                    options: ["light", "high", "extra_high"],
                  },
                },
              ],
            },
          ],
        },
      }
    },
    "https://models.example",
    "vision-account",
  )
  expect(listed[0]).toMatchObject({
    multimodal: true,
    reasoningLevels: ["light", "high", "extra_high"],
    efforts: ["low", "high", "xhigh", "max"],
  })
  const mapping: ModelMapping = {
    publicId: "kimi-k3",
    upstreamId: "kimi-k3",
    endpoints: ["chat"],
    enabled: true,
    metadata: {
      multimodal: listed[0]!.multimodal,
      reasoningLevels: listed[0]!.reasoningLevels,
    },
  }
  const payload = {
    model: "kimi-k3",
    reasoning_effort: "max" as const,
    messages: [{ role: "user" as const, content: "hello" }],
  }
  const options = traeCnModelCapabilities([mapping], "kimi-k3")
  expect(options).toEqual({
    multimodal: true,
    reasoningLevels: ["light", "high", "extra_high"],
  })
  expect(
    traeCnChatBody(payload, "solo_coder", "kimi-k3", undefined, options)
      .reasoning_effort,
  ).toBe("extra_high")
  expect(traeCnFunctionOrder("vision-account", "kimi-k3")[0]?.fn).toBe(
    "solo_coder",
  )
  expect(traeCnModelCapabilities(undefined, "kimi-k3")).toEqual({})
  expect(traeCnModelCapabilities([mapping], "another-model")).toEqual({})
  expect(
    traeCnChatBody(payload, "solo_coder", "kimi-k3", undefined, {
      reasoningLevels: ["light", "max"],
    }).reasoning_effort,
  ).toBe("max")
  expect(
    traeCnChatBody(payload, "solo_coder", "kimi-k3", undefined, {
      reasoningLevels: [],
    }).reasoning_effort,
  ).toBeUndefined()
  const imagePayload = {
    ...payload,
    messages: [
      {
        role: "user" as const,
        content: [
          {
            type: "image_url" as const,
            image_url: { url: "https://example.com/red.png" },
          },
        ],
      },
    ],
  }
  expect(
    traeCnChatBody(imagePayload, "solo_coder", "kimi-k3", undefined, {
      multimodal: false,
    }).messages,
  ).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "[an image, which this model can't see]" },
      ],
    },
  ])
  const a = traeCnChatBody(payload, "solo_coder", "kimi-k3")
  const b = traeCnChatBody(payload, "solo_coder", "kimi-k3")
  // request_id 每请求一新；无会话时 session_id 也随机（与 request_id 各自独立）。
  expect(a.session_id).not.toBe(a.request_id)
  expect(a.session_id).not.toBe(b.session_id)
  // 给定会话时 session_id 稳定（同会话多步算一次会话），request_id 仍每请求一新。
  const s1 = traeCnChatBody(payload, "solo_coder", "kimi-k3", undefined, {
    session: "conv-1",
  })
  const s2 = traeCnChatBody(payload, "solo_coder", "kimi-k3", undefined, {
    session: "conv-1",
  })
  expect(s1.session_id).toBe("conv-1")
  expect(s1.session_id).toBe(s2.session_id)
  expect(s1.request_id).not.toBe(s2.request_id)
})

function model(id: string, name: string, output = 16000) {
  return {
    config_name: id,
    usage: "chat_completion",
    config_switch: true,
    display_config: { display_name: name },
    model_detail_list: [{ model_name: `${id}__dev`, max_tokens: output }],
  }
}

test("Trae CN asks the IDE 3.4.30 list too and marks IDE-only models", async () => {
  const site = TRAE_SITES["trae-cn"]
  const clients: Array<{ version: string; code: string } | null | undefined> =
    []
  const listed = await traeCnListModels(
    async (_url, _body, client) => {
      clients.push(client)
      return {
        status: 200,
        text: "",
        v: {
          function_configs: [
            {
              function: "solo_agent",
              config_info_list:
                client ?
                  [model("Kuka-T", "Kuka-T")]
                : [model("common-model", "Common")],
            },
          ],
        },
      }
    },
    "https://models.example",
    "ide-account",
    site,
    null,
  )
  expect(clients).toContainEqual({ version: "3.4.30", code: "20261201" })
  expect(listed.find((m) => m.id === "common-model")?.askAs).toBeUndefined()
  const ideOnly = listed.find((m) => m.id === "Kuka-T")
  expect(ideOnly?.askAs).toEqual({ version: "3.4.30", code: "20261201" })
  expect(ideOnly?.fn).toBe("solo_agent")
})

test("majority model names win over an isolated solo_agent label", async () => {
  const id = "deepseek-v4.1-flash"
  const models = await traeCnListModels(
    async () => ({
      status: 200,
      text: "",
      v: {
        function_configs: [
          {
            function: "chat_v3",
            config_info_list: [model(id, "DeepSeek-V4-Flash 正式版")],
          },
          {
            function: "solo_agent",
            config_info_list: [
              {
                ...model(id, "DeepSeek-V4.1-Flash", 64000),
                context_window_tokens: { dev: 200000, max: 1000000 },
              },
            ],
          },
          {
            function: "solo_agent_lite",
            config_info_list: [model(id, "DeepSeek-V4-Flash 正式版")],
          },
        ],
      },
    }),
    "https://models.example",
    "account",
  )

  expect(models).toEqual([
    {
      id,
      name: "DeepSeek-V4-Flash 正式版",
      context: undefined,
      output: 16000,
      fn: "chat_v3",
      devName: `${id}__dev`,
      most: 16000,
    },
  ])
  expect(traeCnFunctionOrder("account", id)[0]).toEqual({
    fn: "chat_v3",
    modelName: `${id}__dev`,
    most: 16000,
    max: undefined,
  })
})

test("different upstream IDs remain separate even when their display names match", async () => {
  const models = await traeCnListModels(
    async () => ({
      status: 200,
      text: "",
      v: {
        function_configs: [
          {
            function: "chat_v3",
            config_info_list: [
              model("deepseek-v4.1-flash", "DeepSeek-V4-Flash 正式版"),
              model("DeepSeek-V4-Flash-Official", "DeepSeek-V4-Flash 正式版"),
              model("DeepSeek-V4-Flash", "DeepSeek-V4-Flash"),
              {
                ...model("input-only", "Input budget"),
                prompt_max_tokens: 168000,
              },
            ],
          },
        ],
      },
    }),
    "https://models.example",
    "account",
  )
  expect(models.map((entry) => entry.id)).toEqual([
    "deepseek-v4.1-flash",
    "DeepSeek-V4-Flash-Official",
    "DeepSeek-V4-Flash",
    "input-only",
  ])
  expect(models.at(-1)?.context).toBeUndefined()
  expect(models.at(-1)?.input).toBe(168000)
})

test("a usable dev configuration still wins over TRAE agent entries without dev", async () => {
  const id = "deepseek-v4.1-flash"
  const models = await traeCnListModels(
    async () => ({
      status: 200,
      text: "",
      v: {
        function_configs: [
          {
            function: "chat_v3",
            config_info_list: [model(id, "Usable model")],
          },
          {
            function: "solo_agent",
            config_info_list: [
              {
                config_name: id,
                display_config: { display_name: "Other name" },
              },
            ],
          },
        ],
      },
    }),
    "https://models.example",
    "account",
  )
  expect(models[0]?.name).toBe("Usable model")
  expect(traeCnFunctionOrder("account", id)[0]?.fn).toBe("chat_v3")
})

test("model discovery on another account cannot overwrite this account's wire configuration", async () => {
  for (const [account, fn, wire] of [
    ["first", "solo_agent", "first-model__dev"],
    ["second", "chat_v3", "second-model__dev"],
  ] as const) {
    await traeCnListModels(
      async () => ({
        status: 200,
        text: "",
        v: {
          function_configs: [
            {
              function: fn,
              config_info_list: [
                {
                  ...model("shared", account),
                  model_detail_list: [{ model_name: wire }],
                },
              ],
            },
          ],
        },
      }),
      "https://models.example",
      account,
    )
  }
  expect(traeCnFunctionOrder("first", "shared")[0]).toEqual({
    fn: "solo_agent",
    modelName: "first-model__dev",
    most: 0,
    max: undefined,
  })
  expect(traeCnFunctionOrder("second", "shared")[0]).toEqual({
    fn: "chat_v3",
    modelName: "second-model__dev",
    most: 0,
    max: undefined,
  })
  expect(traeCnFunctionOrder("undiscovered", "shared")[0]).toEqual({
    fn: "chat_v3",
    modelName: undefined,
    most: undefined,
    max: undefined,
  })
})

function withMax(id: string, name: string, access?: Array<number>) {
  return {
    ...model(id, name),
    context_window_tokens: { dev: 116000, max: 1_000_000 },
    model_detail_list: [
      { model_name: `${id}__dev`, max_tokens: 16000 },
      { model_name: `${id}__max`, max_tokens: 64000 },
    ],
    ...(access ?
      {
        display_contact_config: JSON.stringify({
          access: { data: { identity_list: access } },
        }),
      }
    : {}),
  }
}

function batch(groups: Record<string, Array<unknown>>) {
  return async () => ({
    status: 200,
    text: "",
    v: {
      function_configs: Object.entries(groups).map(([fn, list]) => ({
        function: fn,
        config_info_list: list,
      })),
    },
  })
}

test("a measured model's base entry advertises its Max window on Trae CN only", async () => {
  const entries = [
    withMax("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
    withMax("glm-5.5", "GLM-5.5"),
  ]
  const cn = await traeCnListModels(
    batch({ chat_v3: entries }),
    "https://models.example",
    "widened-cn",
  )
  const byId = new Map(cn.map((m) => [m.id, m]))
  expect(byId.get("deepseek-v4.1-flash")).toMatchObject({
    context: 1_000_000,
    output: 16000,
    devName: "deepseek-v4.1-flash__dev",
  })
  expect(byId.get("deepseek-v4.1-flash-max")).toMatchObject({
    context: 1_000_000,
    output: 64000,
  })
  // Not measured: keeps its dev window and leaves long prompts to -max.
  expect(byId.get("glm-5.5")?.context).toBe(116000)
  const global = await traeCnListModels(
    batch({ chat_v3: entries }),
    "https://models.example",
    "widened-global",
    TRAE_SITES["trae-global"],
  )
  expect(global.find((m) => m.id === "deepseek-v4.1-flash")?.context).toBe(
    116000,
  )
})

test("Builder lists are asked last, so a model only they offer is listed on its own function", async () => {
  let asked: unknown
  const models = await traeCnListModels(
    async (_url, body) => {
      asked = body.functions
      return batch({
        chat_v3: [model("glm-5.3", "GLM-5.3")],
        builder_v3: [model("glm-5.3", "GLM-5.3"), model("kuka", "Kuka")],
        builder: [model("glm-5.3", "GLM-5.3"), model("doubao-seed-code", "D")],
      })()
    },
    "https://models.example",
    "builder",
  )
  expect(asked).toEqual([
    "chat_v3",
    "solo_work_lite",
    "solo_agent",
    "solo_agent_lite",
    "solo_coder",
    "builder_v3",
    "builder",
  ])
  expect(models.map((m) => [m.id, m.fn])).toEqual([
    ["glm-5.3", "chat_v3"],
    ["kuka", "builder_v3"],
    ["doubao-seed-code", "builder"],
  ])
})

test("an all-empty batch falls back to per-function reads, and no list with a model is a failure", async () => {
  const empty = batch({ chat_v3: [], solo_agent: [] })
  const fallback = await traeCnListModels(
    async (url, body) =>
      url.endsWith("batch_get_detail_param") ? empty() : (
        {
          status: 200,
          text: "",
          v: {
            config_info_list:
              body.function === "solo_agent" ? [model("seed", "Seed")] : [],
          },
        }
      ),
    "https://models.example",
    "empty-batch",
  )
  expect(fallback.map((m) => m.id)).toEqual(["seed"])
  await expect(
    traeCnListModels(
      async (url) =>
        url.endsWith("batch_get_detail_param") ?
          { status: 502, text: "", v: {} }
        : { status: 200, text: "", v: { config_info_list: [] } },
      "https://models.example",
      "no-models",
    ),
  ).rejects.toThrow(/no list had a model/)
})

test("an account's plan identity hides models its plan lacks, with their Max", async () => {
  const pack = (type: number, start = 1, hidden = false) => ({
    is_hide: hidden,
    entitlement_base_info: { product_type: type, start_time: start },
  })
  const plans = TRAE_SITES["trae-cn"].plans
  // Pro (1) outranks Lite (8 → identity 5) whatever the order.
  expect(
    traeIdentityOf({ user_entitlement_pack_list: [pack(8), pack(1)] }, plans),
  ).toBe(1)
  expect(
    traeIdentityOf({ user_entitlement_pack_list: [pack(8), pack(0)] }, plans),
  ).toBe(5)
  // A hidden Ultra pack is not the account's plan; no packs at all is Free.
  expect(
    traeIdentityOf({ user_entitlement_pack_list: [pack(6, 1, true)] }, plans),
  ).toBe(0)
  // An answer without a pack list is unknown, not Free; Global has no table.
  expect(traeIdentityOf({ code: 0 }, plans)).toBeNull()
  expect(
    traeIdentityOf({ user_entitlement_pack_list: [] }, undefined),
  ).toBeNull()

  const list = batch({
    chat_v3: [
      withMax("kimi-k3.1-pro", "Kimi", [1, 2, 3, 100]),
      {
        ...model("glm-5.3", "GLM"),
        display_contact_config: JSON.stringify({
          access: { data: { identity_list: [0, 5, 1, 2, 3, 100] } },
        }),
      },
      model("bare", "No access list"),
      {
        ...model("tenant", "Tenant model"),
        config_source: 2,
        display_contact_config: JSON.stringify({
          access: { data: { identity_list: [3] } },
        }),
      },
    ],
  })
  const ids = async (identity: number | null) =>
    (
      await traeCnListModels(
        list,
        "https://models.example",
        "plan",
        undefined,
        identity,
      )
    ).map((m) => m.id)
  expect(await ids(5)).toEqual(["glm-5.3", "bare", "tenant"])
  expect(await ids(1)).toEqual([
    "kimi-k3.1-pro",
    "kimi-k3.1-pro-max",
    "glm-5.3",
    "bare",
    "tenant",
  ])
  expect(await ids(null)).toEqual([
    "kimi-k3.1-pro",
    "kimi-k3.1-pro-max",
    "glm-5.3",
    "bare",
    "tenant",
  ])
})
