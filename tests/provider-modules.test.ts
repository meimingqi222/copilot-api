import { describe, expect, test } from "bun:test"

import {
  isOAuthProviderId,
  isProviderId,
  OAUTH_PROVIDER_IDS,
  PROVIDER_PROTOCOL_MAP,
} from "~/lib/provider-config"
import { PROVIDER_IDS } from "~/lib/provider-definitions"
import { isProviderProtocol } from "~/lib/provider-connections/types"
import { isAccountManagedProtocol } from "~/lib/provider-connections/account-managed"
import {
  getOAuthStrategy,
  isCallbackOAuthCapableProvider,
  isOAuthCapableProvider,
  OAUTH_PROVIDER_STRATEGIES,
} from "~/services/oauth/provider-strategies"
import {
  OAUTH_REFRESH_LEAD_MS,
  OAUTH_REFRESH_STRATEGIES,
} from "~/services/oauth/refresh-strategies"
import type { OAuthFlowProvider } from "~/services/oauth/flows"
import { OAUTH_CALLBACK_CONFIGS } from "~/services/oauth/flows"
import { initializeProviderRegistry } from "~/services/providers"
import {
  getBuiltinProviderModule,
  listBuiltinProviderModules,
} from "~/services/providers/builtins"
import { validateProviderModules } from "~/services/providers/module"
import { getProviderRuntime } from "~/services/providers/registry"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"

describe("internal provider modules", () => {
  test("numeric quota capability is declared by all modules and assembled onto runtimes", () => {
    initializeProviderRegistry()
    const modules = listBuiltinProviderModules()
    // Every module says whether it can measure quota; none is left implicit.
    for (const module of modules) {
      expect(
        module.quota?.source === "none"
          || module.quota?.source.includes("poll"),
        module.id,
      ).toBe(true)
    }
    expect(modules).toHaveLength(PROVIDER_IDS.length)
    expect(getBuiltinProviderModule("gemini")?.quota?.source).toBe("none")
    expect(getBuiltinProviderModule("croli")?.quota?.source).toBe("poll")
    for (const module of modules) {
      expect(module.quota, module.id).toBeDefined()
      expect(getProviderRuntime(module.id).quota).toEqual(module.quota)
      if (module.quota?.source.includes("poll")) {
        expect(
          getProviderRuntime(module.id).refreshQuota,
          module.id,
        ).toBeFunction()
      }
    }
    expect(getProviderRuntime("claude").quota).toEqual({
      source: "poll-and-response",
      refreshIntervalMs: 15 * 60_000,
    })
  })

  test("every persisted provider has one complete module and a recognized protocol", () => {
    const modules = listBuiltinProviderModules()
    expect(modules.map((m) => m.id).sort()).toEqual([...PROVIDER_IDS].sort())
    expect(() => validateProviderModules(modules)).not.toThrow()
    for (const module of modules) {
      expect(isProviderId(module.id)).toBe(true)
      expect(isProviderProtocol(module.adapter.protocol)).toBe(true)
      expect(isAccountManagedProtocol(module.adapter.protocol)).toBe(true)
      expect(module.adapter.protocol).toBe(PROVIDER_PROTOCOL_MAP[module.id])
    }
  })

  test("protocol and runtime initialization is repeatable and shares the registered adapter", () => {
    initializeProtocolAdapters()
    initializeProviderRegistry()
    initializeProviderRegistry()
    initializeProtocolAdapters()
    for (const module of listBuiltinProviderModules()) {
      const runtime = getProviderRuntime(module.id)
      expect(runtime.descriptor.id).toBe(module.id)
      expect(runtime.adapter).toBe(module.adapter)
      expect(getProtocolAdapter(module.adapter.protocol)).toBe(module.adapter)
    }
    for (const protocol of [
      "openai-compatible",
      "openai-responses-compatible",
      "anthropic-compatible",
      "gemini-compatible",
    ] as const) {
      expect(getProtocolAdapter(protocol)).toBeDefined()
      expect(isAccountManagedProtocol(protocol)).toBe(false)
    }
  })

  test("OAuth compatibility views resolve the module's own login and refresh hooks", () => {
    for (const id of OAUTH_PROVIDER_IDS) {
      const module = getBuiltinProviderModule(id)!
      expect(getOAuthStrategy(id)).toBe(module.oauth)
      expect(OAUTH_PROVIDER_STRATEGIES[id]).toBe(module.oauth!)
      expect(typeof OAUTH_REFRESH_STRATEGIES[id]).toBe("function")
      expect(typeof module.refreshAuth).toBe("function")
    }
    expect(OAUTH_REFRESH_LEAD_MS.codex).toBe(24 * 60 * 60 * 1000)
    // Claude Code renews only within its own 5-minute window.
    expect(OAUTH_REFRESH_LEAD_MS.claude).toBe(5 * 60 * 1000)
    expect(OAUTH_REFRESH_LEAD_MS.factory).toBe(2 * 60 * 1000)
    expect(OAUTH_REFRESH_LEAD_MS.kimi).toBeUndefined()
  })

  test("additional browser/device sign-ins do not change account classification", () => {
    for (const id of ["windsurf", "lobsterai", "codebuddy", "codebuddy-cn"]) {
      expect(isOAuthProviderId(id)).toBe(false)
      expect(isOAuthCapableProvider(id)).toBe(true)
    }
    expect(isCallbackOAuthCapableProvider("windsurf")).toBe(true)
    expect(isCallbackOAuthCapableProvider("lobsterai")).toBe(true)
    expect(isCallbackOAuthCapableProvider("codebuddy")).toBe(false)
    expect(isOAuthCapableProvider("copilot")).toBe(false)
  })

  test("unknown and inherited object keys cannot resolve a provider", () => {
    for (const id of ["missing", "__proto__", "constructor", "toString"]) {
      expect(getBuiltinProviderModule(id)).toBeUndefined()
      expect(getOAuthStrategy(id)).toBeUndefined()
      expect(isOAuthCapableProvider(id)).toBe(false)
    }
  })

  test("rejects duplicate modules, protocol mismatches and incomplete OAuth hooks", () => {
    const codex = getBuiltinProviderModule("codex")!
    expect(() => validateProviderModules([codex, codex])).toThrow("Duplicate")
    expect(() =>
      validateProviderModules([
        {
          ...codex,
          descriptor: {
            ...codex.descriptor,
            features: codex.descriptor.features.filter((f) => f !== "quota"),
          },
        },
      ]),
    ).toThrow('without the "quota" feature')
    expect(() =>
      validateProviderModules([
        { ...codex, adapter: { ...codex.adapter, protocol: "claude-native" } },
      ]),
    ).toThrow("protocol does not match")
    expect(() =>
      validateProviderModules([{ ...codex, oauth: undefined }]),
    ).toThrow("incomplete")
    expect(() =>
      validateProviderModules([{ ...codex, refreshAuth: undefined }]),
    ).toThrow("incomplete")
  })

  test("two providers may share one adapter but cannot compete for the same protocol", () => {
    const global = getBuiltinProviderModule("codebuddy")!
    const cn = getBuiltinProviderModule("codebuddy-cn")!
    expect(global.adapter).toBe(cn.adapter)
    expect(() => validateProviderModules([global, cn])).not.toThrow()
    expect(() =>
      validateProviderModules([global, { ...cn, adapter: { ...cn.adapter } }]),
    ).toThrow("Conflicting")
  })

  test("callback flows carry a server config; direct-credential creation lives on the module", () => {
    for (const module of listBuiltinProviderModules()) {
      const flowType = module.oauth?.flowType
      if (flowType === "pkce-callback" || flowType === "callback") {
        // 回调型登录没有 loopback 服务器配置就无法完成非手动登录。
        expect(module.id, module.id).toBeDefined()
        expect(module.callback, module.id).toBeDefined()
        expect(
          OAUTH_CALLBACK_CONFIGS[module.id as OAuthFlowProvider],
          module.id,
        ).toBe(module.callback)
      }
    }
    for (const id of [
      "copilot",
      "codebuff",
      "windsurf",
      "mimo-aistudio",
      "codebuddy",
      "codebuddy-cn",
      "lobsterai",
      // a `claude setup-token` beside the sign-in
      "claude",
    ]) {
      expect(getBuiltinProviderModule(id)?.accountCreation, id).toBeDefined()
    }
    // OAuth 登录的 provider 经 OAuth 兑换建号,不需要直连凭证创建。
    for (const id of ["codex", "gemini", "zcode"]) {
      expect(getBuiltinProviderModule(id)?.accountCreation, id).toBeUndefined()
    }
  })

  test("refresh-only, OAuth-only and protocol-only entry points work in a fresh process", async () => {
    const entries = [
      "oauth/refresh-strategies",
      "oauth/provider-strategies",
      "protocols",
      "providers",
      "trae-cn/client",
      "oauth/trae-cn",
    ]
    const results = await Promise.all(
      entries.map(async (entry) => {
        const source = `await import("./src/services/${entry}");
          const { initializeProviderRegistry } = await import("./src/services/providers");
          initializeProviderRegistry();
          const { getOAuthStrategy } = await import("./src/services/oauth/provider-strategies");
          if (getOAuthStrategy("codex")?.flowType !== "pkce-callback") throw Error("missing strategy");`
        const proc = Bun.spawn([process.execPath, "--eval", source], {
          cwd: process.cwd(),
          env: process.env,
          stderr: "pipe",
          stdout: "ignore",
          timeout: 30_000,
        })
        const [stderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        return { entry, stderr, exitCode }
      }),
    )
    for (const result of results) {
      expect(result).toEqual({
        entry: result.entry,
        stderr: "",
        exitCode: 0,
      })
    }
  })
})
