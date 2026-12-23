import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

interface Row {
  id?: string
  label?: string
  hideBar?: boolean
  remainingPercent?: number
  displayPercent?: number
  percentText?: string
  valueText: string
  amountText?: string
  cycleUsageText?: string
  resetText?: string
  noteText?: string
}

interface Display {
  buildRows: (
    account: Record<string, unknown>,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => Array<Row>
  displayPercent: (percent: unknown, mode?: string) => number | undefined
  applyDisplayMode: (
    rows: Array<Row>,
    mode: string,
    translate: (key: string) => string,
  ) => Array<Row>
  getBarColor: (percent?: number) => string
  buildLobsteraiRows: (
    details: Record<string, unknown>,
    t: (key: string) => string,
  ) => Array<Row & { hideBar?: boolean; remaining?: number }>
  buildMinimaxRows: (
    details: Record<string, unknown>,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => Array<Row & { valuePercent?: number }>
  buildXaiRows: (
    details: Record<string, unknown>,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => Array<Row>
  formatSummary: (
    account: Record<string, unknown>,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => string
}

interface TraceView {
  quotaDisplayMode: string
  t: (key: string, params: { n: number }) => string
  candQuotaPercent: (candidate: { quotaUsedPct?: number }) => number | undefined
  candEvidence: (candidate: { quotaUsedPct?: number }) => string
}

const source = readFileSync("pages/js/quota-display.js", "utf8")
const display = runInNewContext(`${source}\nQuotaDisplay`) as Display
const trace = runInNewContext(
  `${source}\n${readFileSync("pages/js/views/traces.js", "utf8")}\ntracesView()`,
  { ViewHelpers: {}, Date, performance, globalThis },
) as TraceView
const translate = (key: string) => (key.endsWith(".used") ? "已用" : "剩余")

test("Trae CN shows credit amounts or an explicit unknown reading instead of an empty card", () => {
  const t = (key: string, params?: Record<string, unknown>) => {
    if (key === "quota.oauth.trae-cn.credits") return "积分"
    if (key === "quota.oauth.trae-cn.knownTotal")
      return `已知额度 ${params?.count} 积分`
    if (key === "quota.oauth.trae-cn.usageUnknown") return "用量未知"
    if (key === "quota.noData") return "暂无数据"
    return key
  }
  const account = {
    provider: "trae-cn",
    quotaInfo: {
      details: {
        "trae-cn": {
          credits: { total: 120 },
          windows: [] as Array<Record<string, unknown>>,
        },
      },
    },
  }
  expect(display.buildRows(account, t)).toEqual([
    {
      id: "trae-cn-credits",
      label: "积分",
      valueText: "用量未知",
      amountText: "已知额度 120 积分",
      hideBar: true,
    },
  ])
  expect(display.formatSummary(account, t)).toContain("120")
  expect(display.formatSummary(account, t)).toContain("用量未知")

  account.quotaInfo.details["trae-cn"].windows = [
    { name: "Credits", usedPercent: 25, display: "90 / 120" },
  ]
  const rows = display.buildRows(account, t)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    label: "积分",
    remainingPercent: 75,
    amountText: "90 / 120",
  })
  expect(display.formatSummary(account, t)).toBe("90 / 120")

  // A previously stored snapshot may have neither windows nor credit totals.
  expect(
    display.buildRows(
      { provider: "trae-cn", quotaInfo: { details: { "trae-cn": {} } } },
      t,
    ),
  ).toEqual([
    {
      id: "trae-cn-credits",
      label: "积分",
      valueText: "暂无数据",
      hideBar: true,
    },
  ])
  expect(
    display.buildRows(
      { provider: "trae-cn", quotaInfo: { unlimited: true } },
      t,
    ),
  ).toEqual([])
})

test("ZCode without an active plan shows a status instead of stale credit or unlimited quota", () => {
  const account = {
    provider: "zcode",
    quotaInfo: {
      unlimited: false,
      premiumInteractionsRemaining: 0,
      premiumInteractionsTotal: 100,
      details: { zcode: { planStatus: "inactive", windows: [] } },
    },
  }
  const t = (key: string) =>
    key === "quota.zcode.noActivePlan" ? "无有效套餐" : key
  expect(display.buildRows(account, t)).toEqual([
    {
      id: "zcode-plan",
      label: "quota.zcode.claimLabel",
      valueText: "无有效套餐",
      hideBar: true,
    },
  ])
  expect(display.formatSummary(account, t)).toBe("无有效套餐")
})

test("Trae localizes dollars and enterprise seats without relabeling reporting credits", () => {
  const i18n = runInNewContext(
    `${readFileSync("pages/js/i18n.js", "utf8")}\nI18n`,
    { navigator: { language: "en" }, localStorage: { getItem: () => null } },
  ) as {
    lang: string
    t: (key: string, params?: Record<string, unknown>) => string
  }
  for (const [lang, dollarLabel, seatLabel, asideLabel, unknown, noData] of [
    [
      "en",
      "Dollar usage",
      "Seat usage",
      "Credits (reporting only)",
      "Usage unknown",
      "No quota data",
    ],
    [
      "zh",
      "美元用量",
      "席位用量",
      "积分（仅供参考）",
      "用量未知",
      "暂无配额数据",
    ],
  ]) {
    i18n.lang = lang!
    const t = i18n.t.bind(i18n)
    const dollar = {
      provider: "trae-global",
      quotaInfo: {
        details: {
          "trae-global": {
            windows: [
              {
                name: "Dollar Usage",
                usedPercent: 25,
                display: "$5.00 / $20.00",
              },
            ],
          },
        },
      },
    }
    expect(display.buildRows(dollar, t)[0]).toMatchObject({
      label: dollarLabel,
      remainingPercent: 75,
      amountText: "$5.00 / $20.00",
    })
    expect(display.formatSummary(dollar, t)).toBe("$5.00 / $20.00")
    expect(
      display.buildRows({ provider: "trae-global", quotaInfo: {} }, t)[0],
    ).toMatchObject({ label: dollarLabel, valueText: noData, hideBar: true })
    for (const [provider, currency] of [
      ["trae-cn", "¥"],
      ["trae-global", "$"],
    ]) {
      const block = {
        plan: "Enterprise",
        windows: [
          {
            name: "Seat Usage",
            usedPercent: 25 as number | undefined,
            display: `${currency}25.00 / ${currency}100.00`,
          },
          ...(provider === "trae-cn" ?
            [
              {
                name: "Credits",
                usedPercent: 40,
                display: "40 / 100",
                aside: true,
              },
            ]
          : []),
        ],
      }
      const account = {
        provider,
        quotaInfo: { unlimited: false, details: { [provider!]: block } },
      }
      const rows = display.buildRows(account, t)
      expect(rows[0]).toMatchObject({
        label: seatLabel,
        remainingPercent: 75,
        amountText: `${currency}25.00 / ${currency}100.00`,
      })
      if (provider === "trae-cn") expect(rows[1]?.label).toBe(asideLabel)
      for (const mode of ["remaining", "used"]) {
        const row = display.applyDisplayMode(rows, mode, t)[0]
        expect(row?.displayPercent).toBe(mode === "used" ? 25 : 75)
        expect(row?.amountText).toBe(rows[0]?.amountText)
      }
      block.windows[0]!.usedPercent = undefined
      block.windows[0]!.display = `? / ${currency}100.00`
      const partial = display.buildRows(account, t)[0]
      expect(partial).toMatchObject({
        label: seatLabel,
        valueText: unknown,
        hideBar: true,
        amountText: `? / ${currency}100.00`,
      })
      expect(partial?.remainingPercent).toBeUndefined()
      expect(display.formatSummary(account, t)).toBe(
        `? / ${currency}100.00 · ${unknown}`,
      )
      block.windows.shift()
      expect(display.buildRows(account, t)[0]).toMatchObject({
        label: seatLabel,
        valueText: noData,
        hideBar: true,
      })
      expect(display.formatSummary(account, t)).toBe(noData!)
      account.quotaInfo.unlimited = true
      expect(display.buildRows(account, t)[0]).toMatchObject({
        label: seatLabel,
        valueText: t("quota.unlimited"),
        hideBar: true,
      })
      expect(display.formatSummary(account, t)).toBe(t("quota.unlimited"))
      if (provider === "trae-cn")
        expect(display.buildRows(account, t)[1]?.label).toBe(asideLabel)
    }
  }
})

test("Allowance-only providers render typed windows instead of Copilot quota", () => {
  const i18n = runInNewContext(
    `${readFileSync("pages/js/i18n.js", "utf8")}\nI18n`,
    { navigator: { language: "en" }, localStorage: { getItem: () => null } },
  ) as { lang: string; t: (key: string) => string }
  const resetAt = Date.now() + 90 * 60_000
  const account = {
    provider: "raccoon",
    quotaInfo: {
      allowanceWindows: [
        {
          id: "daily-pool",
          remaining: 210,
          total: 300,
          unit: "credits",
          expiresAtMs: resetAt,
          priority: true,
        },
        { id: "credits", remaining: 42, unit: "credits", aside: true },
      ],
    },
  }

  i18n.lang = "en"
  const rows = display.buildRows(account, i18n.t.bind(i18n))
  expect(rows[0]).toMatchObject({
    id: "daily-pool",
    label: "Daily credit pool",
    remainingPercent: 70,
    valueText: "210 / 300",
    hideBar: false,
    priority: true,
  })
  expect(rows[1]).toMatchObject({
    id: "credits",
    label: "Credit balance",
    valueText: "42",
    hideBar: true,
  })
  expect(display.formatSummary(account, i18n.t.bind(i18n))).toContain(
    "210 / 300",
  )

  i18n.lang = "zh"
  expect(display.buildRows(account, i18n.t.bind(i18n))[0]?.label).toBe(
    "每日积分池",
  )

  // A used-only window still gets a bar and a real remaining percentage.
  const usedOnly = display.buildRows(
    {
      provider: "inkstone",
      quotaInfo: {
        allowanceWindows: [
          { id: "5h", used: 0.4, total: 100, remaining: 60, unit: "credits" },
        ],
      },
    },
    i18n.t.bind(i18n),
  )
  expect(usedOnly[0]).toMatchObject({ remainingPercent: 60, hideBar: false })

  // A percent-limited window with only `used` still reports its percentage
  // instead of an empty "--" row.
  const percentOnly = display.buildRows(
    {
      provider: "stepfun",
      quotaInfo: {
        allowanceWindows: [{ id: "five-hour", used: 0.12, unit: "percent" }],
      },
    },
    i18n.t.bind(i18n),
  )
  expect(percentOnly[0]).toMatchObject({
    remainingPercent: 88,
    valueText: "88%",
  })

  // A provider this file has never heard of still gets its windows.
  const unlisted = {
    provider: "brand-new-provider",
    quotaInfo: {
      premiumInteractionsRemaining: 29,
      premiumInteractionsTotal: 100,
      allowanceWindows: [
        {
          id: "weekly",
          used: 0.25,
          unit: "percent",
        },
      ],
    },
  }
  expect(display.buildRows(unlisted, i18n.t.bind(i18n))[0]).toMatchObject({
    id: "weekly",
    remainingPercent: 75,
  })
  expect(display.formatSummary(unlisted, i18n.t.bind(i18n))).toBe("75%")
  // Copilot keeps its counters even though it reports windows too.
  expect(
    display.formatSummary(
      { ...unlisted, provider: "copilot" },
      i18n.t.bind(i18n),
    ),
  ).toBe("29 / 100")

  // No windows must not fall back to Copilot's premium-interaction counters.
  expect(
    display.buildRows({ provider: "meoo", quotaInfo: {} }, i18n.t.bind(i18n)),
  ).toEqual([])
})

test("legacy Codex windows without metadata retain matching cycle costs", () => {
  const rows = display.buildRows(
    {
      provider: "codex",
      quotaInfo: {
        details: {
          rate_limit: {
            primary_window: { used_percent: 20 },
            secondary_window: { used_percent: 35 },
          },
          _quotaWindows: [
            {
              id: "code-five-hour",
              labelKey: "quota.oauth.codex.fiveHour",
              usedPercent: 20,
              cycleUsage: { cost: 1.23 },
            },
            {
              id: "code-weekly",
              labelKey: "quota.oauth.codex.weekly",
              usedPercent: 35,
              cycleUsage: { cost: 4.56 },
            },
          ],
        },
      },
    },
    (key, params) =>
      key === "quota.oauth.cycleUsage" ? `周期用量 ${params?.cost}` : key,
  )
  expect(rows.map((row) => [row.valueText, row.cycleUsageText])).toEqual([
    ["80%", "周期用量 $1.23"],
    ["65%", "周期用量 $4.56"],
  ])
})

test("quota and trace use the same percentage and bar direction in both modes", () => {
  for (const mode of ["remaining", "used"]) {
    trace.quotaDisplayMode = mode
    trace.t = (key, params) => `${key} ${params.n}%`
    const [row] = display.applyDisplayMode(
      [{ remainingPercent: 19, valueText: "19%" }],
      mode,
      translate,
    )
    expect(row?.displayPercent).toBe(
      trace.candQuotaPercent({ quotaUsedPct: 81 }),
    )
    expect(row?.valueText).toBe(mode === "used" ? "已用 81%" : "剩余 19%")
    expect(trace.candEvidence({ quotaUsedPct: 81 })).toBe(
      mode === "used" ?
        "trace.ev.quotaUsed 81%"
      : "trace.ev.quotaRemaining 19%",
    )
    expect(row?.remainingPercent).toBe(19)
    expect(display.getBarColor(row?.remainingPercent)).toContain("red")
  }
})

test("unknown quota stays unknown, percentages are clamped and inputs stay untouched", () => {
  expect(display.displayPercent(undefined)).toBeUndefined()
  expect(display.displayPercent(null)).toBeUndefined()
  expect(display.displayPercent(NaN)).toBeUndefined()
  expect(display.displayPercent(Infinity)).toBeUndefined()
  expect(display.displayPercent(0, "used")).toBe(100)
  expect(display.displayPercent(100, "used")).toBe(0)
  expect(display.displayPercent(-2)).toBe(0)
  expect(display.displayPercent(110)).toBe(100)
  expect(trace.candQuotaPercent({})).toBeUndefined()
  const rows = [{ remainingPercent: 70, valueText: "70%" }]
  display.applyDisplayMode(rows, "used", translate)
  expect(rows[0]?.valueText).toBe("70%")
})

test("amounts, counts and metadata are preserved while percentage amount text follows mode", () => {
  const rows = display.applyDisplayMode(
    [
      { valueText: "$4.74", amountText: "60%", remainingPercent: 60 },
      { valueText: "70 / 100", remainingPercent: 70 },
      { valueText: "2026/10/03 16:43" },
    ],
    "used",
    translate,
  )
  expect(rows[0]?.valueText).toBe("$4.74")
  expect(rows[0]?.amountText).toBe("已用 40%")
  expect(rows[1]?.valueText).toBe("70 / 100")
  expect(rows[1]?.displayPercent).toBe(30)
  expect(rows[2]?.displayPercent).toBeUndefined()
})

test("LobsterAI quota shows the wallet balance, not a free-window percent", () => {
  const details = {
    lobsterai: {
      plan: "免费",
      credits: { remaining: 584.83, expiresAt: 1_783_972_800_000 },
      windows: [{ name: "Free", usedPercent: 100, display: "0 / 300" }],
    },
  }
  const rows = display.buildLobsteraiRows(details, (key) => key)
  expect(rows).toHaveLength(1)
  expect(rows[0]?.valueText).toBe("584.83")
  expect(rows[0]?.hideBar).toBe(true)
  expect(rows[0]?.remainingPercent).toBeUndefined()
  expect(rows[0]?.amountText).toContain("2026")

  const summary = display.formatSummary(
    { provider: "lobsterai", quotaInfo: { details } },
    (key, params) =>
      key === "quota.oauth.lobsterai.creditsValue" ?
        `${params?.count} credits`
      : key,
  )
  expect(summary).toBe("584.83 credits")
})

test("MiniMax boosted weekly windows keep their real >100% text while the bar clamps", () => {
  const rows = display.buildMinimaxRows(
    {
      minimax: {
        windows: [
          {
            key: "weekly",
            remainingPercent: 130,
            remaining: 1300,
            total: 1000,
          },
        ],
      },
    },
    translate,
  )
  const remaining = display.applyDisplayMode(rows, "remaining", translate)
  expect(remaining[0]?.valueText).toBe("剩余 130%")
  expect(remaining[0]?.displayPercent).toBe(100)
  const used = display.applyDisplayMode(rows, "used", translate)
  expect(used[0]?.valueText).toBe("已用 0%")
})

test("xAI credit rows follow the global Used/Remaining mode", () => {
  const rows = display.buildXaiRows(
    {
      config: {
        credit_usage_percent: 40,
        productUsage: [{ product: "api", usage_percent: 25 }],
      },
    },
    translate,
  )
  const remaining = display.applyDisplayMode(rows, "remaining", translate)
  expect(remaining.map((row) => row.valueText)).toEqual([
    "剩余 60%",
    "剩余 75%",
  ])
  const used = display.applyDisplayMode(rows, "used", translate)
  expect(used.map((row) => row.valueText)).toEqual(["已用 40%", "已用 25%"])
  // No leftover hard-coded used figure in remaining mode.
  expect(remaining.every((row) => !row.valueText.includes("已用"))).toBe(true)
})

test("Qoder renders total credits, aside pools and expiry, with non-empty fallbacks", () => {
  const t = (key: string, params?: Record<string, unknown>) => {
    if (key === "quota.oauth.qoder.totalCredits") return "总积分"
    if (key === "quota.oauth.qoder.credits") return "Credits"
    if (key === "quota.oauth.qoder.addOn") return "加购积分"
    if (key === "quota.oauth.qoder.expiresOn") return `到期 ${params?.date}`
    if (key === "quota.oauth.qoder.plan") return "套餐"
    if (key === "quota.oauth.resetInDays") {
      return `${params?.days} 天 ${params?.hours} 小时后重置`
    }
    return key
  }
  const account = {
    provider: "qoder",
    quotaInfo: {
      details: {
        qoder: {
          plan: "personal_ultra",
          expiresAtMs: 4_102_444_800_000,
          windows: [
            {
              id: "total",
              name: "Total credits",
              used: 500,
              total: 2100,
              remaining: 1600,
              unit: "credits",
              usedPercent: (500 / 2100) * 100,
              display: "500 / 2100 credits",
              resetsAtMs: 4_102_444_800_000,
            },
            {
              id: "credits",
              name: "Credits",
              used: 500,
              total: 2000,
              remaining: 1500,
              unit: "credits",
              usedPercent: 25,
              display: "500 / 2000 credits",
              aside: true,
            },
            {
              id: "addon",
              name: "Add-on credits",
              used: 0,
              total: 100,
              remaining: 100,
              unit: "credits",
              usedPercent: 0,
              display: "0 / 100 credits",
              aside: true,
              free: true,
            },
            {
              id: "dedicated-0",
              name: "SOTA Exclusive Credits",
              used: 0,
              total: 10000,
              remaining: 10000,
              unit: "credits",
              usedPercent: 0,
              display: "0 / 10000 credits",
              aside: true,
              expiresAtMs: 1_796_659_139_000,
            },
          ],
        },
      },
      allowanceWindows: [] as Array<Record<string, unknown>>,
    },
  }
  const rows = display.buildRows(account, t)
  expect(rows.map((row) => row.label)).toEqual([
    "总积分",
    "Credits",
    "加购积分",
    "SOTA Exclusive Credits",
  ])
  expect(rows[0]).toMatchObject({
    hideBar: false,
    remainingPercent: (100 * 1600) / 2100,
    valueText: "76%",
    amountText: "500 / 2100 credits",
  })
  expect(rows[0]?.resetText).toContain("小时后重置")
  expect(rows[1]).toMatchObject({
    hideBar: true,
    amountText: "500 / 2000 credits",
  })
  expect(rows[3]?.hideBar).toBe(true)
  const dedicatedAmount = String(rows[3]?.amountText ?? "")
  expect(dedicatedAmount).toBe("0 / 10000 credits")
  expect(String(rows[3]?.noteText ?? "").includes("到期 ")).toBe(true)
  expect(
    display.formatSummary(account, t).startsWith("500 / 2100 credits · "),
  ).toBe(true)

  // Old snapshots without details.qoder (or with only allowanceWindows) still
  // render a row instead of an empty card.
  const legacy = display.buildRows(
    {
      provider: "qoder",
      quotaInfo: {
        allowanceWindows: [
          {
            id: "credits",
            remaining: 1500,
            total: 2000,
            used: 0.25,
            unit: "credits",
          },
        ],
      },
    },
    (key) => (key === "quota.window.credits" ? "积分余额" : key),
  )
  expect(legacy).toHaveLength(1)
  expect(legacy[0]).toMatchObject({
    label: "积分余额",
    remainingPercent: 75,
    hideBar: false,
  })
  expect(legacy[0]?.valueText).toContain(" / ")

  // Enterprise with no shared credits still shows its plan.
  const enterprise = display.buildRows(
    {
      provider: "qoder",
      quotaInfo: {
        details: {
          qoder: { displayMode: "enterprise", plan: "Enterprise", windows: [] },
        },
      },
    },
    t,
  )
  expect(enterprise).toEqual([
    {
      id: "qoder-plan",
      label: "套餐",
      valueText: "Enterprise",
      hideBar: true,
    },
  ])
  expect(
    display.formatSummary(
      {
        provider: "qoder",
        quotaInfo: {
          details: {
            qoder: {
              displayMode: "enterprise",
              plan: "Enterprise",
              windows: [],
            },
          },
        },
      },
      t,
    ),
  ).toBe("Enterprise")
})
