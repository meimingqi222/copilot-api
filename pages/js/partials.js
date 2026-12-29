/**
 * 异步 HTML partial 加载器。
 *
 * index.html 只保留各视图占位,重型模板(如 connections)拆到
 * pages/partials/*.html,经 /admin/static/* 按需加载。
 * Alpine v3 的 MutationObserver 会自动初始化注入的 x-data 树,
 * 因此加载完成后无需手动 Alpine.initTree。
 * 加载失败时显示静态错误(不依赖 i18n/Alpine)并可一键重试。
 */
const partialHtmlCache = new Map()
const partialInflight = new Map()

function fetchPartialHtml(partialPath) {
  if (!partialPath) return Promise.reject(new Error("Missing partial path"))
  const url = `/admin/static/${partialPath}`
  if (partialHtmlCache.has(url)) {
    return Promise.resolve(partialHtmlCache.get(url))
  }
  if (partialInflight.has(url)) {
    return partialInflight.get(url)
  }
  const pending = fetch(url, { credentials: "same-origin" })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const html = await response.text()
      partialHtmlCache.set(url, html)
      return html
    })
    .finally(() => {
      partialInflight.delete(url)
    })
  partialInflight.set(url, pending)
  return pending
}

/**
 * Prefetch a view's lazy HTML partial when the user hovers its sidebar item so
 * clicking the tab skips the extra round-trip before the view mounts.
 */
function prefetchPartialForView(viewId) {
  if (!viewId || typeof document === "undefined") return
  for (const tpl of document.querySelectorAll("template")) {
    const content = tpl.content
    if (!content) continue
    const node = content.querySelector("[data-partial]")
    if (!node) continue
    const showExpr = node.getAttribute("x-show") || ""
    if (showExpr.includes(`'${viewId}'`)) {
      void fetchPartialHtml(node.dataset.partial).catch(() => {})
      return
    }
  }
}

async function loadPartial(el) {
  if (!el || el.dataset.partialLoading === "1") return
  el.dataset.partialLoading = "1"
  const partialPath = el.dataset.partial
  const url = `/admin/static/${partialPath}`
  try {
    el.innerHTML = await fetchPartialHtml(partialPath)
    refreshAdminIcons(el)
  } catch (error) {
    console.error(`Failed to load partial ${url}:`, error)
    // Retry in place: a full page reload used to be the only way out, and it
    // threw away the user's current view and filters.
    el.innerHTML =
      '<div class="empty-state py-20">'
      + '<p class="text-body text-[var(--apple-text-secondary)]">Failed to load this section. / 该板块加载失败。</p>'
      + '<div class="flex items-center justify-center gap-2 mt-4">'
      + '<button class="btn btn-primary" onclick="loadPartial(this.closest(\'[data-partial]\'))">Retry / 重试</button>'
      + '<button class="btn btn-secondary" onclick="location.reload()">Reload / 刷新</button>'
      + "</div></div>"
  } finally {
    el.dataset.partialLoading = ""
  }
}

// View placeholders call loadPartial($el) on their first Alpine mount.
