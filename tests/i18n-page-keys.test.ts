import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"

/**
 * Every translation key the pages ask for must exist in both locales.
 *
 * A missing key makes `t()` return the key itself, so the page shows
 * `accounts.searchModels` or falls back to a hardcoded Chinese string — in
 * the English interface that reads as a bug. The page templates keep those
 * fallbacks for safety, but the key still has to be there.
 */

const PAGE_FILES = [
  "pages/index.html",
  ...fs
    .readdirSync("pages/partials")
    .filter((name) => name.endsWith(".html"))
    .map((name) => path.join("pages/partials", name)),
  ...fs
    .readdirSync("pages/js/views")
    .filter((name) => name.endsWith(".js"))
    .map((name) => path.join("pages/js/views", name)),
]

/** `t('some.key')` with a literal argument only; computed keys cannot be checked. */
function staticTranslationKeys(): Array<string> {
  const keys = new Set<string>()
  for (const file of PAGE_FILES) {
    const source = fs.readFileSync(file, "utf8")
    for (const match of source.matchAll(/\bt\(\s*'([a-zA-Z][\w.]*)'\s*\)/g))
      keys.add(match[1])
  }
  return [...keys].sort()
}

function loadI18n(): { t: (key: string) => string; lang: string } {
  const i18n = vm.runInNewContext(
    `${fs.readFileSync("pages/js/i18n.js", "utf8")}\nI18n`,
    { navigator: { language: "en" }, localStorage: { getItem: () => null } },
  ) as { t: (key: string) => string; lang: string }
  return i18n
}

describe("page translation keys", () => {
  test("every key the pages ask for is translated in both locales", () => {
    const i18n = loadI18n()
    const missing: Array<string> = []
    for (const lang of ["zh", "en"]) {
      i18n.lang = lang
      for (const key of staticTranslationKeys()) {
        if (i18n.t(key) === key) missing.push(`${lang}:${key}`)
      }
    }
    expect(missing).toEqual([])
  })

  test("the search and empty-state keys the account model list uses exist", () => {
    const i18n = loadI18n()
    i18n.lang = "en"
    expect(i18n.t("accounts.searchModels")).toBe("Search models...")
    expect(i18n.t("accounts.noModelsFound")).toBe("No matching models found")
  })
})
