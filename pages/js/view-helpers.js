/**
 * 跨视图共享的 Alpine 方法混入。
 *
 * 各视图曾各自复制 `t / showToast / formatTokens` 三份完全相同的实现
 * (桥接根 adminApp 的语言与 toast)。新增视图直接 `...ViewHelpers` 展开,
 * 不要再复制。
 */

const BRAND_ICON_MAP = {
  copilot: "githubcopilot",
  "github-copilot": "githubcopilot",
  claude: "claude-color",
  anthropic: "claude-color",
  codex: "codex-color",
  openai: "openai",
  antigravity: "antigravity-color",
  kimi: "kimi",
  moonshot: "kimi",
  kiro: "kiro-color",
  xai: "xai",
  codebuddy: "workbuddy-color",
  "codebuddy-cn": "workbuddy-color",
  workbuddy: "workbuddy-color",
  "workbuddy-cn": "workbuddy-color",
  codebuff: "codebuff",
  lobsterai: "lobsterai",
  windsurf: "windsurf",
  devin: "devin",
  swe: "devin",
  "mimo-aistudio": "mimoclaw-color",
  mimo: "mimoclaw-color",
  "mimo-claw": "mimoclaw-color",
  mimoclaw: "mimoclaw-color",
  xiaomi: "mimoclaw-color",
  minimax: "minimax-color",
  "minimax-cn": "minimax-color",
  qoder: "qoder",
  "qoder-cn": "qoder",
  factory: "factory",
  zcode: "zcode",
  "commandcode-plan": "commandcode",
  commandcode: "commandcode",
  "trae-cn": "trae",
  "trae-global": "trae",
  trae: "trae",
  zed: "zed",
  "omp-pass": "omp",
  gemini: "gemini-color",
  google: "gemini-color",
  deepseek: "deepseek-color",
  qwen: "qwen-color",
  alibaba: "qwen-color",
  bailian: "qwen-color",
  zhipu: "zhipu-color",
  glm: "zhipu-color",
  siliconflow: "siliconcloud-color",
  siliconcloud: "siliconcloud-color",
  volcengine: "volcengine-color",
  doubao: "volcengine-color",
  stepfun: "stepfun-color",
  mistral: "mistral-color",
  groq: "groq",
  ollama: "ollama",
  openrouter: "openrouter",
  bedrock: "bedrock-color",
  azure: "azure-color",
  cloudflare: "cloudflare-color",
  together: "together-color",
  fireworks: "fireworks-color",
  modelscope: "modelscope-color",
  baiducloud: "baiducloud-color",
  qianfan: "baiducloud-color",
  tencentcloud: "tencentcloud-color",
  huaweicloud: "huaweicloud-color",
  zai: "zai",
}

const MODEL_FAMILY_ICONS = [
  { prefix: "claude", icon: "claude-color" },
  { prefix: "gpt", icon: "openai" },
  { prefix: "o1", icon: "openai" },
  { prefix: "o3", icon: "openai" },
  { prefix: "o4", icon: "openai" },
  { prefix: "codex", icon: "openai" },
  { prefix: "gemini", icon: "gemini-color" },
  { prefix: "gemma", icon: "gemini-color" },
  { prefix: "deepseek", icon: "deepseek-color" },
  { prefix: "grok", icon: "xai" },
  { prefix: "kimi", icon: "kimi" },
  { prefix: "moonshot", icon: "kimi" },
  { prefix: "glm", icon: "zhipu-color" },
  { prefix: "qwen", icon: "qwen-color" },
  { prefix: "qwq", icon: "qwen-color" },
  { prefix: "mistral", icon: "mistral-color" },
  { prefix: "codestral", icon: "mistral-color" },
  { prefix: "minimax", icon: "minimax-color" },
  { prefix: "mimo", icon: "mimoclaw-color" },
  { prefix: "mimoclaw", icon: "mimoclaw-color" },
  { prefix: "xiaomi", icon: "mimoclaw-color" },
  { prefix: "step", icon: "stepfun-color" },
  { prefix: "doubao", icon: "volcengine-color" },
  { prefix: "codebuddy", icon: "workbuddy-color" },
  { prefix: "workbuddy", icon: "workbuddy-color" },
  { prefix: "swe", icon: "devin" },
  { prefix: "devin", icon: "devin" },
]

/**
 * Brand icons stored as PNG (not SVG). These are rendered via <img> rather
 * than the monochrome mask used for SVGs — the mark itself is already the
 * right color.
 */
const PNG_BRAND_ICONS = new Set([
  "crush",
  "zcode",
  "typesafe",
  "codebuff",
  "lobsterai",
])

/**
 * Each provider descriptor's `icon` (from /admin/api/providers): a brand
 * name such as "gemini" or a Lucide icon such as "bot". It lets a new
 * provider pick its icon without an entry in BRAND_ICON_MAP.
 */
const PROVIDER_DESCRIPTOR_ICONS = new Map()

function registerProviderIcons(providers) {
  for (const provider of providers || []) {
    if (provider?.id && typeof provider.icon === "string" && provider.icon) {
      PROVIDER_DESCRIPTOR_ICONS.set(provider.id, provider.icon)
    }
  }
}

/**
 * A Lucide icon as SVG markup. `x-html` replaces its content on every
 * re-render, so a `<i data-lucide>` placeholder there would come back
 * unrendered; inline the SVG when Lucide is loaded.
 */
function lucideIconHtml(name, extraClass = "") {
  const key = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
  const node = globalThis.lucide?.icons?.[key]
  if (!node) return `<i data-lucide="${name}" class="${extraClass}"></i>`
  const svg = globalThis.lucide.createElement(node)
  svg.setAttribute("class", `lucide lucide-${name} ${extraClass}`.trim())
  return svg.outerHTML
}

function brandIconFor(name) {
  if (BRAND_ICON_MAP[name]) return BRAND_ICON_MAP[name]
  return Object.values(BRAND_ICON_MAP).includes(name) ? name : ""
}

const ViewHelpers = {
  async addModelAliasFor(model, options) {
    const { connection, inputKey } = options
    if (!connection) return
    const value = (this[inputKey] || "").trim()
    if (!value) return
    const current = model.aliases || []
    if (current.some((alias) => alias.toLowerCase() === value.toLowerCase())) {
      this[inputKey] = ""
      return
    }
    if (await this.saveModelAliasesFor(model, [...current, value], options)) {
      this[inputKey] = ""
    }
  },

  async removeModelAliasFor(model, alias, options) {
    if (!options.connection) return
    const next = (model.aliases || []).filter((value) => value !== alias)
    await this.saveModelAliasesFor(model, next, options)
  },

  async saveModelAliasesFor(model, aliases, { connection, updateModel }) {
    try {
      await updateModel(connection.id, model.publicId, { aliases })
      model.aliases = aliases
      return true
    } catch (e) {
      this.showToast(e.message || I18n.t("error.update"), "error")
      return false
    }
  },

  t(key, params) {
    const app = document.querySelector("[x-data^=adminApp]")
    if (app) void Alpine.$data(app).lang
    return I18n.t(key, params)
  },

  /**
   * Account availability badge. A rate-limit cooldown and a quota exhaustion
   * are different states: cooldown lifts by itself and shows how long is left,
   * only quota exhaustion is a terminal red state.
   */
  availabilityBadge(account) {
    const reason = account?.availabilityReason
    const seconds = Number(account?.retryAfterSeconds || 0)
    if (reason === "quota") {
      return {
        text: this.t("accounts.status.exhausted"),
        className: "badge badge-danger",
        dot: "bg-[var(--apple-red)]",
      }
    }
    if (reason === "cooldown") {
      return {
        text:
          seconds > 0 ?
            this.t("accounts.status.cooldownWithSeconds", { seconds })
          : this.t("accounts.status.cooldown"),
        className: "badge badge-warning",
        dot: "bg-[var(--apple-orange)]",
      }
    }
    return null
  },

  showToast(msg, type) {
    const app = document.querySelector("[x-data^=adminApp]")
    if (app) Alpine.$data(app).showToast(msg, type)
  },

  formatTokens(tokens) {
    const numericTokens = Number(tokens || 0)
    if (numericTokens === 0) return "0"
    if (numericTokens >= 1000000) {
      return (numericTokens / 1000000).toFixed(1) + "M"
    }
    if (numericTokens >= 1000) {
      return (numericTokens / 1000).toFixed(1) + "K"
    }
    return numericTokens.toString()
  },

  resolveBrandIconName(provider, modelId) {
    const p = String(provider || "")
      .toLowerCase()
      .trim()
    if (p && BRAND_ICON_MAP[p]) {
      return BRAND_ICON_MAP[p]
    }
    const declared = brandIconFor(PROVIDER_DESCRIPTOR_ICONS.get(p) ?? "")
    if (declared) return declared
    const m = String(modelId || "")
      .toLowerCase()
      .trim()
    const slash = m.lastIndexOf("/")
    const model = slash >= 0 ? m.slice(slash + 1) : m
    for (const item of MODEL_FAMILY_ICONS) {
      if (model.startsWith(item.prefix)) {
        return item.icon
      }
    }
    if (p && Object.values(BRAND_ICON_MAP).includes(p)) {
      return p
    }
    return ""
  },

  brandIconHtml(provider, modelId, extraClass = "") {
    const iconName = this.resolveBrandIconName(provider, modelId)
    if (!iconName) {
      // A descriptor icon that is not a brand mark is a Lucide name.
      const p = String(provider || "")
        .toLowerCase()
        .trim()
      const name =
        /^[a-z0-9-]+$/.test(PROVIDER_DESCRIPTOR_ICONS.get(p) ?? "") ?
          PROVIDER_DESCRIPTOR_ICONS.get(p)
        : "box"
      return lucideIconHtml(name, extraClass)
    }
    const isColor = iconName.endsWith("-color") || PNG_BRAND_ICONS.has(iconName)
    const ext = PNG_BRAND_ICONS.has(iconName) ? "png" : "svg"
    const src = `/admin/static/icons/${iconName}.${ext}`
    if (isColor) {
      return `<span class="brand-icon ${extraClass}"><img src="${src}" alt="" draggable="false" /></span>`
    }
    return `<span class="brand-icon ${extraClass}"><span class="mask" style="--i: url('${src}')"></span></span>`
  },
}
