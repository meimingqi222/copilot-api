import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

interface PollView {
  autoRefreshSeconds: number
  autoRefreshDue: number
  autoRefreshVisibilityHandler: () => void
  refreshCachedUsage: () => Promise<void>
  initAutoRefresh(): void
  pollUsageView(): Promise<void>
  setAutoRefresh(value: string): void
  destroy(): void
}

function fixture() {
  const document = {
    hidden: false,
    querySelector: () => ({}),
    addEventListener() {},
    removeEventListener() {},
  }
  const app = { currentView: "usage" }
  let saved: string | null = null
  let cleared = false
  let timers = 0
  const view: PollView = runInNewContext(
    readFileSync("pages/js/usage-auto-refresh.js", "utf8")
      + '\nusageAutoRefresh("usage")',
    {
      document,
      Alpine: { $data: () => app },
      localStorage: {
        getItem: () => saved,
        setItem: (_key: string, value: string) => {
          saved = value
        },
      },
      setInterval: () => ++timers,
      clearInterval: () => {
        cleared = true
      },
      console,
    },
  )
  return {
    view,
    document,
    app,
    saved: () => saved,
    cleared: () => cleared,
    timers: () => timers,
  }
}

test("visible-page polling pauses when hidden, inactive or disabled and respects cadence", async () => {
  const { view, document, app, saved, cleared, timers } = fixture()
  let reads = 0
  view.refreshCachedUsage = async () => {
    reads++
  }
  view.initAutoRefresh()
  view.initAutoRefresh()
  expect(timers()).toBe(1)
  expect(view.autoRefreshSeconds).toBe(5)
  await view.pollUsageView()
  await view.pollUsageView()
  expect(reads).toBe(1)
  view.autoRefreshDue = 0
  document.hidden = true
  await view.pollUsageView()
  document.hidden = false
  app.currentView = "quotas"
  await view.pollUsageView()
  expect(reads).toBe(1)
  app.currentView = "usage"
  view.setAutoRefresh("0")
  await view.pollUsageView()
  expect(reads).toBe(1)
  expect(saved()).toBe("0")
  view.setAutoRefresh("10")
  view.setAutoRefresh("-1")
  expect(view.autoRefreshSeconds).toBe(10)
  await view.pollUsageView()
  expect(reads).toBe(2)
  view.destroy()
  expect(cleared()).toBe(true)
})

test("slow cache requests do not overlap", async () => {
  const { view } = fixture()
  let reads = 0
  let release = () => {}
  view.refreshCachedUsage = () => {
    reads++
    return new Promise<void>((resolve) => {
      release = resolve
    })
  }
  const pending = view.pollUsageView()
  await view.pollUsageView()
  expect(reads).toBe(1)
  release()
  await pending
})

test("automatic view refresh reads only cached APIs and unchanged usage does not redraw", async () => {
  let quotaReads = 0
  let usageReads = 0
  let charts = 0
  const usageData = { totalRequests: 1 }
  const context = {
    ViewHelpers: {},
    document: { querySelector: () => ({}) },
    Alpine: { $data: () => ({ currentView: "usage" }) },
    refreshAdminIcons() {},
    API: {
      quota: {
        get: async () => {
          quotaReads++
          return { accounts: [] }
        },
      },
      usage: {
        summary: async () => {
          usageReads++
          return usageData
        },
      },
    },
    console,
  }
  const shared = readFileSync("pages/js/usage-auto-refresh.js", "utf8")
  const usage: {
    refreshCachedUsage(): Promise<void>
    renderChart(): void
    $nextTick(callback: () => void): void
    lastUpdatedAt: number
  } = runInNewContext(
    shared
      + "\n"
      + readFileSync("pages/js/views/usage.js", "utf8")
      + "\nusageView()",
    context,
  )
  usage.$nextTick = (callback) => callback()
  usage.renderChart = () => {
    charts++
  }
  await usage.refreshCachedUsage()
  await usage.refreshCachedUsage()
  expect(usageReads).toBe(2)
  expect(charts).toBe(1)
  expect(usage.lastUpdatedAt).toBeGreaterThan(0)
  const quotas: {
    refreshCachedUsage(): Promise<void>
    $nextTick(callback: () => void): void
    lastUpdatedAt: number
  } = runInNewContext(
    shared
      + "\n"
      + readFileSync("pages/js/views/quotas.js", "utf8")
      + "\nquotasView()",
    context,
  )
  quotas.$nextTick = (callback) => callback()
  await quotas.refreshCachedUsage()
  expect(quotaReads).toBe(1)
  expect(quotas.lastUpdatedAt).toBeGreaterThan(0)
})

test("a slow previous-range response cannot overwrite a newer usage range", async () => {
  const replies: Array<(value: { totalRequests: number }) => void> = []
  const usage: {
    dateRange: string
    loadUsageStats(): Promise<void>
    usageSummary: { totalRequests: number }
  } = runInNewContext(
    readFileSync("pages/js/usage-auto-refresh.js", "utf8")
      + "\n"
      + readFileSync("pages/js/views/usage.js", "utf8")
      + "\nusageView()",
    {
      ViewHelpers: {},
      API: {
        usage: {
          summary: () => new Promise((resolve) => replies.push(resolve)),
        },
      },
      console,
    },
  )
  const older = usage.loadUsageStats()
  usage.dateRange = "week"
  const newer = usage.loadUsageStats()
  replies[1]!({ totalRequests: 20 })
  await newer
  replies[0]!({ totalRequests: 1 })
  await older
  expect(usage.usageSummary.totalRequests).toBe(20)
})

test("accounts refresh keeps unchanged cards intact and refreshes icons only on change", async () => {
  let iconRefreshes = 0
  let accountsPayload = [
    { id: "acc-1", label: "One", enabled: true, priority: 10 },
    { id: "acc-2", label: "Two", enabled: true, priority: 20 },
  ]
  const root = {}
  const view = runInNewContext(
    readFileSync("pages/js/usage-auto-refresh.js", "utf8")
      + "\n"
      + readFileSync("pages/js/views/accounts.js", "utf8")
      + "\naccountsView()",
    {
      ViewHelpers: {},
      refreshAdminIcons: (target: unknown) => {
        if (target === root) iconRefreshes++
      },
      API: {
        accounts: {
          list: async () => ({
            accounts: accountsPayload.map((item) => ({ ...item })),
            claudeCli: { installed: true, httpForced: false },
          }),
        },
      },
      console,
    },
  ) as {
    $root: unknown
    $el: unknown
    $nextTick(cb: () => void): void
    accounts: Array<{ id: string; label: string; priority: number }>
    claudeCli: { installed: boolean; httpForced: boolean } | null
    refreshCachedUsage(): Promise<void>
    isModelsExpanded(id: string): boolean
    toggleModelsExpanded(id: string): void
  }
  view.$root = root
  view.$el = {}
  view.$nextTick = (cb) => cb()
  const initialFirst = { ...accountsPayload[0]! }
  const initialSecond = { ...accountsPayload[1]! }
  view.accounts = [initialFirst, initialSecond]
  view.claudeCli = { installed: true, httpForced: false }

  await view.refreshCachedUsage()
  expect(view.accounts[0]).toBe(initialFirst)
  expect(view.accounts[1]).toBe(initialSecond)
  expect(iconRefreshes).toBe(0)

  accountsPayload = [
    accountsPayload[0]!,
    { ...accountsPayload[1]!, priority: 99 },
  ]
  await view.refreshCachedUsage()
  expect(view.accounts[0]).toBe(initialFirst)
  expect(view.accounts[1]).not.toBe(initialSecond)
  expect(view.accounts[1]?.priority).toBe(99)
  expect(iconRefreshes).toBe(1)

  expect(view.isModelsExpanded("acc-1")).toBe(false)
  view.toggleModelsExpanded("acc-1")
  expect(view.isModelsExpanded("acc-1")).toBe(true)
  expect(iconRefreshes).toBe(2)
})

test("usage load schedules next poll into the future and defers pricing until modal opens", async () => {
  let summaryCalls = 0
  let pricingCalls = 0
  const document = {
    hidden: false,
    querySelector: () => ({}),
    addEventListener() {},
    removeEventListener() {},
  }
  const view = runInNewContext(
    readFileSync("pages/js/usage-auto-refresh.js", "utf8")
      + "\n"
      + readFileSync("pages/js/views/usage.js", "utf8")
      + "\nusageView()",
    {
      ViewHelpers: { showToast() {} },
      I18n: { t: (k: string) => k },
      document,
      Alpine: { $data: () => ({ currentView: "usage" }) },
      refreshAdminIcons() {},
      API: {
        usage: {
          summary: async () => {
            summaryCalls++
            return { totals: { requests: 1 } }
          },
          getPricing: async () => {
            pricingCalls++
            return { pricing: {}, sources: {}, providers: {} }
          },
        },
      },
      console,
    },
  ) as {
    $el: unknown
    $root: unknown
    $nextTick(cb: () => void): void
    renderChart(): void
    load(): Promise<void>
    pollUsageView(): Promise<void>
    openPricingModal(): void
    showPricingModal: boolean
    autoRefreshDue: number
  }
  view.$el = {}
  view.$root = {}
  view.$nextTick = (cb) => cb()
  view.renderChart = () => {}

  await view.load()
  expect(summaryCalls).toBe(1)
  expect(pricingCalls).toBe(0)
  expect(view.autoRefreshDue).toBeGreaterThan(Date.now())

  // Immediate poll right after load must wait until autoRefreshDue expires.
  await view.pollUsageView()
  expect(summaryCalls).toBe(1)

  // Opening the pricing modal lazily loads model pricing on demand.
  view.openPricingModal()
  expect(view.showPricingModal).toBe(true)
  await Promise.resolve()
  expect(pricingCalls).toBe(1)
})

test("compact account cards lazily fetch models only when expanded and API caches static descriptors", async () => {
  let getModelsCalls = 0
  const view = runInNewContext(
    readFileSync("pages/js/usage-auto-refresh.js", "utf8")
      + "\n"
      + readFileSync("pages/js/views/accounts.js", "utf8")
      + "\naccountsView()",
    {
      ViewHelpers: {},
      refreshAdminIcons() {},
      API: {
        accounts: {
          getModels: async () => {
            getModelsCalls++
            return {
              models: [
                {
                  publicId: "gpt-5",
                  name: "GPT-5",
                  vendor: "openai",
                  pickerEnabled: true,
                  endpoints: ["chat", "responses"],
                },
              ],
            }
          },
        },
      },
      console,
    },
  ) as {
    $el: unknown
    $root: unknown
    $nextTick(cb: () => void): void
    accounts: Array<{ id: string; availableModelsCount?: number | null }>
    toggleModelsExpanded(id: string): void
    getFilteredModels(account: { id: string }): Array<{
      id: string
      supportedEndpoints: Array<string>
    }>
    hasAccountModels(account: { availableModelsCount?: number | null }): boolean
    accountModelCount(account: { availableModelsCount?: number | null }): number
  }
  view.$el = {}
  view.$root = {}
  view.$nextTick = (cb) => cb()
  const compactAcc = { id: "acc-compact", availableModelsCount: 1 }
  view.accounts = [compactAcc]

  expect(view.hasAccountModels(compactAcc)).toBe(true)
  expect(view.accountModelCount(compactAcc)).toBe(1)
  expect(getModelsCalls).toBe(0)

  view.toggleModelsExpanded("acc-compact")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(getModelsCalls).toBe(1)
  expect(view.getFilteredModels(compactAcc)).toEqual([
    expect.objectContaining({
      id: "gpt-5",
      supportedEndpoints: ["/chat/completions", "/responses"],
    }),
  ])

  // Verify quasi-static API.providers.list deduplicates and caches calls.
  let providerRequests = 0
  let releaseProviders = () => {}
  const api = runInNewContext(
    `${readFileSync("pages/js/api.js", "utf8")}\nAPI`,
    { URLSearchParams },
  ) as {
    request: (endpoint: string) => Promise<unknown>
    providers: { list: () => Promise<{ providers: Array<string> }> }
  }
  api.request = () => {
    providerRequests++
    return new Promise((resolve) => {
      releaseProviders = () => resolve({ providers: ["codex"] })
    })
  }
  const p1 = api.providers.list()
  const p2 = api.providers.list()
  expect(providerRequests).toBe(1)
  releaseProviders()
  await Promise.all([p1, p2])
  const p3 = await api.providers.list()
  expect(providerRequests).toBe(1)
  expect(p3.providers).toEqual(["codex"])
})
