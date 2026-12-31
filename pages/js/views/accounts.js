function accountsView() {
  return {
    ...ViewHelpers,
    ...usageAutoRefresh("accounts"),
    loading: false,
    accounts: [],
    claudeCli: null,
    searchQuery: "",
    enabledFilter: "",
    providers: [],
    showAddModal: false,
    addStep: "select",
    providerCategory: "all",
    providerSearchQuery: "",
    authMethodTab: "oauth",
    patSubmitting: false,
    showImportModal: false,
    /** @type {Array<File>} selected import files (CPA supports multi-select) */
    importFiles: [],
    importSkipDuplicates: true,
    importRestoreProxy: false,
    importMode: "standard",
    defaultNewAccount() {
      return {
        label: "",
        provider: "copilot",
        credentials: {},
        settings: {},
      }
    },
    newAccount: {
      label: "",
      provider: "copilot",
      credentials: {},
      settings: {},
    },
    deviceFlowStep: "input",
    deviceFlowData: null,
    desktopSignInNonce: "",
    desktopSignInSubmitting: false,
    // 内置网页扫码登录（astudio / dumate / inkstone / wps-lingxi）
    webLoginFlowData: null,
    webLoginSubmitting: false,
    /** A pasted credential is being saved; scan sign-in waits for it. */
    claimCredentialBusy: false,
    oauthFlowData: null,
    oauthCallbackInput: "",
    oauthCallbackSubmitting: false,
    pollTimer: null,
    refreshingQuotaId: null,
    /** 原地重认证目标账号（null = 新建账号流程） */
    reauthAccount: null,
    mimoCookieInput: "",
    codebuddyJsonInput: "",
    lobsteraiJsonInput: "",
    lobsteraiDbLoading: false,

    parseMimoCookie() {
      const str = this.mimoCookieInput
      if (!str) return
      const re = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;]+))/g
      let m
      while ((m = re.exec(str)) !== null) {
        const val = m[2] ?? m[3] ?? m[4] ?? ""
        switch (m[1]) {
          case "serviceToken": {
            this.setAccountFieldValue(
              { key: "serviceToken", type: "secret" },
              val.trim(),
            )
            break
          }
          case "xiaomichatbot_ph": {
            this.setAccountFieldValue(
              { key: "xiaomichatbotPh", type: "secret" },
              val.trim(),
            )
            break
          }
          case "userId": {
            this.setAccountFieldValue(
              { key: "userId", type: "text" },
              val.trim(),
            )
            break
          }
          default: {
            break
          }
        }
      }
    },

    /** 解析 CodeBuddy auth JSON，自动填充 label / accessToken / refreshToken。 */
    parseCodebuddyJson() {
      const str = this.codebuddyJsonInput.trim()
      if (!str) return
      try {
        const obj = JSON.parse(str)
        // 支持多种格式：
        //   { account: { nickname }, auth: { accessToken, refreshToken } }  （CLI auth 文件完整结构）
        //   { accessToken, refreshToken }            （auth 子对象）
        //   { accessToken: "..." }                    （只含 accessToken）
        const auth = obj.auth ?? obj
        if (typeof auth.accessToken === "string" && auth.accessToken) {
          this.setAccountFieldValue(
            { key: "accessToken", type: "secret" },
            auth.accessToken.trim(),
          )
        }
        if (typeof auth.refreshToken === "string" && auth.refreshToken) {
          this.setAccountFieldValue(
            { key: "refreshToken", type: "secret" },
            auth.refreshToken.trim(),
          )
        }
        // 自动填充 label：优先用 account.nickname
        const account = obj.account
        if (
          account
          && typeof account.nickname === "string"
          && account.nickname
          && !this.newAccount.label
        ) {
          this.newAccount.label = `CodeBuddy-${account.nickname}`
        }
      } catch {
        // JSON 解析失败时静默忽略，用户可能还在输入
      }
    },

    /** 解析 LobsterAI 凭证 JSON，自动填充 label / accessToken / refreshToken。 */
    parseLobsteraiJson() {
      const str = this.lobsteraiJsonInput.trim()
      if (!str) return
      try {
        const obj = JSON.parse(str)
        // 支持多种格式：
        //   { access_token, refresh_token, nickname }  （auto-checkin 导出格式）
        //   { accessToken, refreshToken }              （客户端 camelCase）
        //   { LobsterAI: { access_token, ... } }       （按站点名嵌套）
        const inner =
          obj.access_token || obj.accessToken ? obj
          : obj.LobsterAI && typeof obj.LobsterAI === "object" ? obj.LobsterAI
          : obj
        const accessToken =
          inner.access_token ?? inner.accessToken ?? inner.token
        if (typeof accessToken === "string" && accessToken) {
          this.setAccountFieldValue(
            { key: "accessToken", type: "secret" },
            accessToken.trim(),
          )
        }
        const refreshToken = inner.refresh_token ?? inner.refreshToken
        if (typeof refreshToken === "string" && refreshToken) {
          this.setAccountFieldValue(
            { key: "refreshToken", type: "secret" },
            refreshToken.trim(),
          )
        }
        const nickname = inner.nickname
        if (
          typeof nickname === "string"
          && nickname
          && !this.newAccount.label
        ) {
          this.newAccount.label = `LobsterAI-${nickname}`
        }
      } catch {
        // JSON 解析失败时静默忽略，用户可能还在输入
      }
    },

    /**
     * 上传 LobsterAI 客户端数据库（lobsterai.sqlite），由服务端解析出凭证。
     *
     * 解析放在服务端：copilot-api 常部署在远端，读不到用户本机的库文件；
     * 且浏览器端解析 SQLite 需要额外的 WASM 依赖。
     */
    async lobsteraiDbSelected(event) {
      const file = event.target.files?.[0]
      if (!file) return
      this.lobsteraiDbLoading = true
      try {
        const result = await API.accounts.parseLobsteraiDb(file)
        const creds = result.credentials || {}
        for (const key of ["accessToken", "refreshToken"]) {
          if (typeof creds[key] === "string" && creds[key]) {
            this.setAccountFieldValue({ key, type: "secret" }, creds[key])
          }
        }
        // keyfrom / uuid / userId 随创建请求一起提交，刷新 token 时回传。
        for (const key of ["uuid", "userId", "firstKeyfrom", "latestKeyfrom"]) {
          if (typeof creds[key] === "string" && creds[key]) {
            this.newAccount.credentials = {
              ...this.newAccount.credentials,
              [key]: creds[key],
            }
          }
        }
        const nickname = result.profile?.nickname
        if (nickname && !this.newAccount.label) {
          this.newAccount.label = `LobsterAI-${nickname}`
        }
        this.showToast(
          I18n.t("accounts.provider.lobsterai.dbParsed"),
          "success",
        )
      } catch (error) {
        this.showToast(error?.message || String(error), "error")
      } finally {
        this.lobsteraiDbLoading = false
        // 允许重复选择同一个文件
        event.target.value = ""
      }
    },
    editingLabel: null,
    editLabelValue: "",
    modelSearch: {},
    expandedModels: {},
    loadedAccountModels: {},
    loadingAccountModels: {},
    // 账号模型管理(与 provider 共用同一套语义:开关/改名/别名;
    // 上游 ID 由供应商决定只读,不提供增删,后端亦有 guard)
    showAccountModels: false,
    accountModelsConn: null,
    accountModelsSearch: "",
    accountModelsEditingId: null,
    accountModelsEditValue: "",
    accountModelsAliasFor: null,
    accountModelsAliasInput: "",

    async load() {
      this.loading = true
      try {
        const [data, providerData] = await Promise.all([
          API.accounts.list({ includeModels: false }),
          API.providers.list(),
        ])
        this.accounts = data.accounts || []
        this.claudeCli = data.claudeCli ?? null
        this.providers = providerData.providers || []
        this.loadedAccountModels = {}
        registerProviderIcons(this.providers)
        this.lastUpdatedAt = Date.now()
        // If any card is already expanded, refresh its lazy model list.
        for (const [accId, expanded] of Object.entries(
          this.expandedModels || {},
        )) {
          if (expanded) {
            const acc = this.accounts.find((item) => item.id === accId)
            if (acc && !Array.isArray(acc.availableModels)) {
              void this.loadAccountCardModels(accId)
            }
          }
        }
      } catch {
        this.showToast(I18n.t("error.load"), "error")
      } finally {
        this.loading = false
        this.scheduleNextAutoRefresh?.()
        this.$nextTick(() => refreshAdminIcons(this.$el))
      }
    },

    init() {
      this.load()
      this.initAutoRefresh()
    },

    /**
     * Availability changes without an account edit (a cooldown expires, a quota
     * window resets). Poll only the list so the badge follows the quota page
     * instead of freezing on whatever was true when the view first opened.
     */
    async refreshCachedUsage() {
      if (
        this.showAddModal
        || this.showImportModal
        || this.showAccountModels
        || this.editingLabel
      )
        return
      const data = await API.accounts.list({ includeModels: false })
      const nextAccounts = data.accounts || []
      const nextClaudeCli = data.claudeCli ?? this.claudeCli
      let changed = false
      if (
        this.accounts.length !== nextAccounts.length
        || this.accounts.some((item, i) => item.id !== nextAccounts[i].id)
      ) {
        this.accounts = nextAccounts
        changed = true
      } else {
        for (let i = 0; i < nextAccounts.length; i++) {
          if (
            JSON.stringify(this.accounts[i]) !== JSON.stringify(nextAccounts[i])
          ) {
            this.accounts[i] = nextAccounts[i]
            changed = true
          }
        }
      }
      if (JSON.stringify(this.claudeCli) !== JSON.stringify(nextClaudeCli)) {
        this.claudeCli = nextClaudeCli
        changed = true
      }
      this.lastUpdatedAt = Date.now()
      if (changed) {
        this.$nextTick(() => refreshAdminIcons(this.$root || this.$el))
      }
    },

    providerIcon(providerId) {
      const provider = this.providers.find((item) => item.id === providerId)
      return (
        provider?.icon
        || (providerId === "codebuff" ? "bot"
        : providerId === "windsurf" ? "wind"
        : "github")
      )
    },

    providerName(provider) {
      const id = typeof provider === "string" ? provider : provider?.id
      const descriptor =
        typeof provider === "string" ?
          this.providers.find((item) => item.id === provider)
        : provider
      if (!id) return descriptor?.name || ""
      const key = `accounts.provider.${id}.name`
      const label = I18n.t(key)
      return label === key ? descriptor?.name || id : label
    },

    providerLabel(providerId) {
      return this.providerName(providerId)
    },

    /**
     * Preferred provider order for account sections. Keeps dense providers
     * (xai/codex with many models) separate from sparse ones so card heights
     * stay consistent within each group.
     * "codebuddy" 在这里代表 CodeBuddy 系列分组（国际版 + 国内版归在一起，
     * 卡片上用徽标区分版本）。
     */
    PROVIDER_ORDER: [
      "copilot",
      "codex",
      "xai",
      "claude",
      "antigravity",
      "kimi",
      "minimax",
      "stepfun",
      "qoder",
      "windsurf",
      "codebuff",
      "codebuddy",
      "mimo-aistudio",
    ],

    /** CodeBuddy 系列（国际版 + 国内版）的 provider id 集合 */
    CODEBUDDY_SERIES: ["codebuddy", "codebuddy-cn"],

    /**
     * provider → 分组 key：CodeBuddy 系列归到同一个 "codebuddy" 分组，
     * 其他 provider 保持原样。
     */
    providerGroupKey(provider) {
      const p = provider || "copilot"
      if (this.CODEBUDDY_SERIES.includes(p)) return "codebuddy"
      return p
    },

    /** 是否 CodeBuddy 系列（用于卡片徽标） */
    isCodebuddySeries(provider) {
      return this.CODEBUDDY_SERIES.includes(provider || "")
    },

    /** CodeBuddy 版本徽标文案：国际版 / 国内版 */
    codebuddyVariantLabel(provider) {
      if (provider === "codebuddy-cn")
        return this.t("accounts.provider.codebuddy.variant.cn")
      if (provider === "codebuddy")
        return this.t("accounts.provider.codebuddy.variant.intl")
      return ""
    },

    /** CodeBuddy 版本徽标样式：国际版蓝色 / 国内版橙色 */
    codebuddyVariantClass(provider) {
      if (provider === "codebuddy-cn") return "badge-warning"
      if (provider === "codebuddy") return "badge-info"
      return "badge-gray"
    },

    /** 分组标题：CodeBuddy 系列显示统一名称 */
    providerGroupLabel(groupKey) {
      if (groupKey === "codebuddy") {
        const label = this.t("accounts.provider.codebuddy.series")
        // I18n.t 缺 key 时原样返回 key，需显式判断
        return label === "accounts.provider.codebuddy.series" ? "CodeBuddy" : (
            label
          )
      }
      return this.providerLabel(groupKey)
    },

    getAccountsByProvider(provider) {
      return (this.accounts || []).filter(
        (a) => (a.provider || "copilot") === provider,
      )
    },

    /**
     * Providers that currently have at least one account, sorted.
     * Dense providers (many models / quota rows) use a wider grid.
     * CodeBuddy 系列（codebuddy / codebuddy-cn）合并为一个分组。
     */
    getProviderGroups() {
      const counts = new Map()
      const members = new Map()
      for (const account of this.filteredAccounts) {
        const key = this.providerGroupKey(account.provider)
        counts.set(key, (counts.get(key) || 0) + 1)
        if (!members.has(key)) members.set(key, [])
        members.get(key).push(account)
      }
      const known = this.PROVIDER_ORDER.filter((p) => counts.has(p))
      const extras = [...counts.keys()]
        .filter((p) => !this.PROVIDER_ORDER.includes(p))
        .sort()
      return [...known, ...extras].map((provider) => ({
        provider,
        count: counts.get(provider) || 0,
        accounts: members.get(provider) || [],
        dense: false,
      }))
    },

    get filteredAccounts() {
      const query = this.searchQuery.trim().toLowerCase()
      return this.accounts.filter((account) => {
        if (
          this.enabledFilter
          && String(account.enabled) !== this.enabledFilter
        ) {
          return false
        }
        return [
          account.label,
          account.id,
          account.provider,
          this.providerLabel(account.provider || "copilot"),
        ].some((value) =>
          String(value || "")
            .toLowerCase()
            .includes(query),
        )
      })
    },

    selectedProvider() {
      return (
        this.providers.find(
          (provider) => provider.id === this.newAccount.provider,
        ) || null
      )
    },

    selectedProviderFields() {
      return this.selectedProvider()?.accountFields || []
    },

    fieldLabel(field) {
      return I18n.t(field.labelKey) || field.key
    },

    getAccountFieldValue(field) {
      if (field.key in (this.newAccount.credentials || {})) {
        return this.newAccount.credentials[field.key]
      }
      return this.newAccount.settings?.[field.key]
    },

    setAccountFieldValue(field, value) {
      if (field.type === "secret") {
        this.newAccount.credentials = {
          ...this.newAccount.credentials,
          [field.key]: value,
        }
        return
      }

      this.newAccount.settings = {
        ...this.newAccount.settings,
        [field.key]: value,
      }
    },

    startEditLabel(account) {
      this.editingLabel = account.id
      this.editLabelValue = account.label
      this.$nextTick(() => {
        const input = this.$refs.labelInput
        if (input) input.focus()
      })
    },

    async saveLabel(account) {
      if (!this.editLabelValue.trim()) {
        this.editingLabel = null
        return
      }
      const newLabel = this.editLabelValue.trim()
      try {
        await API.accounts.update(account.id, { label: newLabel })
        this.showToast(
          I18n.t("accounts.updateSuccess") || "Account name updated",
          "success",
        )
        account.label = newLabel
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      } finally {
        this.editingLabel = null
      }
    },

    needsManualOAuthCallback(provider = this.newAccount.provider) {
      if (
        globalThis.__copilotCapabilities
        && globalThis.__copilotCapabilities.localOAuthCallback === false
      ) {
        return true
      }
      return this.getProviderMeta(provider).manualOAuthCallback === true
    },

    /** 该提供方是否支持服务端扫码登录（厂商只有网页会话、没有 OAuth）。 */
    needsWebLogin(provider = this.newAccount.provider) {
      if (
        globalThis.__copilotCapabilities
        && globalThis.__copilotCapabilities.webLogin === false
      ) {
        return false
      }
      return this.getProviderMeta(provider).webLogin === true
    },

    /** Token-import text: the provider's own wording when it has one (Claude's setup-token), else the PAT wording. */
    patText(key) {
      const own = `accounts.pat.${this.newAccount.provider}.${key}`
      const text = I18n.t(own)
      return text === own ? I18n.t(`accounts.pat.${key}`) : text
    },

    /** The provider's own OAuth wording when it has one, else the shared text. */
    oauthText(suffix, sharedKey) {
      const own = `accounts.oauth.${this.newAccount.provider}${suffix}`
      const text = I18n.t(own)
      return text === own ? I18n.t(`accounts.oauth.${sharedKey}`) : text
    },

    oauthManualInstruction() {
      return this.oauthText("ManualInstruction", "manualInstruction")
    },

    oauthCallbackLabel() {
      return this.oauthText("CallbackLabel", "callbackLabel")
    },

    oauthCallbackPlaceholder() {
      return this.oauthText("CallbackPlaceholder", "callbackPlaceholder")
    },

    oauthCallbackHint() {
      return this.oauthText("CallbackHint", "callbackHint")
    },

    async cancelOAuthFlow() {
      const provider = this.newAccount.provider
      const flowId = this.oauthFlowData?.flowId
      // A live OAuth flow can be canceled only for providers whose login is
      // OAuth (authMode "oauth"); a direct provider has no flow to cancel.
      if (!flowId || this.selectedProvider()?.authMode !== "oauth") {
        return
      }
      try {
        await API.oauth.cancel(provider, { flowId })
      } catch {
        // Ignore cancel errors.
      }
    },

    /**
     * 发起扫码登录：服务端起临时无头浏览器出二维码，扫码成功后直接把会话
     * 换成账号。与手工粘贴同一个提供方的两套凭证校验，谁先谁后都行。
     */
    async startWebLogin() {
      const provider = this.newAccount.provider
      if (this.webLoginSubmitting || this.claimCredentialBusy) return
      this.webLoginSubmitting = true
      if (this.pollTimer) clearTimeout(this.pollTimer)
      this.pollTimer = null
      try {
        const res = await API.webLogin.start(provider, {
          label: this.newAccount.label.trim() || undefined,
          proxyUrl: this.newAccount.settings?.proxyUrl?.trim() || undefined,
        })
        if (!res?.flowId) throw new Error(I18n.t("error.create"))
        this.webLoginFlowData = res
        this.oauthCallbackInput = ""
        this.deviceFlowStep = "pending"
        this.pollWebLoginFlow()
      } catch (error) {
        this.showToast(
          error instanceof Error ?
            error.message
          : I18n.t("accounts.webLogin.startError"),
          "error",
        )
      } finally {
        this.webLoginSubmitting = false
      }
    },

    pollWebLoginFlow() {
      const provider = this.newAccount.provider
      const flowId = this.webLoginFlowData?.flowId
      let pollInterval = (this.webLoginFlowData?.interval || 3) * 1000

      const doPoll = async () => {
        if (this.deviceFlowStep !== "pending" || !flowId) return
        try {
          const res = await API.webLogin.poll(provider, flowId)
          if (res.status === "complete") {
            await this.finishWebLogin(res)
            return
          }
          if (res.status === "error" || res.status === "expired") {
            await this.cancelWebLoginFlow()
            this.deviceFlowStep = "input"
            this.webLoginFlowData = null
            this.showToast(
              res.error || I18n.t("accounts.webLogin.failed"),
              "error",
            )
            return
          }
          if (res.interval) pollInterval = res.interval * 1000
        } catch (error) {
          // 400/404/410 是终态（流程已结束/超时/兑换失败），必须收尾；
          // 其余（网络抖动、网关 5xx）继续等：扫码本身可能比一次轮询周期长。
          const status = error?.status
          if (status === 400 || status === 404 || status === 410) {
            await this.cancelWebLoginFlow()
            this.deviceFlowStep = "input"
            this.webLoginFlowData = null
            this.showToast(
              error?.message || I18n.t("accounts.webLogin.failed"),
              "error",
            )
            return
          }
        }
        this.pollTimer = setTimeout(doPoll, pollInterval)
      }
      doPoll()
    },

    async finishWebLogin(result) {
      if (this.pollTimer) clearTimeout(this.pollTimer)
      this.pollTimer = null
      this.webLoginFlowData = null
      this.deviceFlowStep = "success"
      await this.load()
    },

    async cancelWebLoginFlow() {
      const provider = this.newAccount.provider
      const flowId = this.webLoginFlowData?.flowId
      if (this.pollTimer) clearTimeout(this.pollTimer)
      this.pollTimer = null
      this.webLoginFlowData = null
      if (!flowId) return
      try {
        await API.webLogin.cancel(provider, { flowId })
      } catch {
        // 取消失败不影响前端状态：流程到期会自己清掉。
      }
    },

    getProviderMeta(providerId) {
      const provider = this.providers.find((entry) => entry.id === providerId)
      let badgeKey = "accounts.badge.oauth"
      if (provider?.authMode === "device_flow") {
        badgeKey = "accounts.badge.deviceFlow"
      } else if (provider?.authMode === "direct") {
        badgeKey = "accounts.badge.token"
      }
      return (
        provider?.presentation || {
          category: "popular",
          badgeKey,
        }
      )
    },

    filteredProviders() {
      const query = this.providerSearchQuery.trim().toLowerCase()
      return (this.providers || []).filter((p) => {
        if (p.id === "doubao-work") return false
        // 合并 CodeBuddy：codebuddy-cn 不单独出卡片，统一归入 codebuddy
        if (p.id === "codebuddy-cn") {
          return false
        }
        const meta = this.getProviderMeta(p.id)
        if (
          this.providerCategory !== "all"
          && meta.category !== this.providerCategory
        ) {
          return false
        }
        if (!query) return true
        const name = (p.name || p.id).toLowerCase()
        const id = p.id.toLowerCase()
        if (p.id === "codebuddy") {
          if (
            "codebuddy-cn".includes(query)
            || "国内".includes(query)
            || "国际".includes(query)
            || "tencent".includes(query)
            || "腾讯".includes(query)
            || "workbuddy".includes(query)
          ) {
            return true
          }
        }
        return name.includes(query) || id.includes(query)
      })
    },

    selectProviderForAdd(providerId) {
      // 选择 CodeBuddy 系列时，默认设为国内版 codebuddy-cn
      this.newAccount.provider =
        providerId === "codebuddy" ? "codebuddy-cn" : providerId
      this.authMethodTab = "oauth"
      this.addStep = "configure"
      this.$nextTick(() => {
        if (window.lucide) refreshAdminIcons(this.$el)
      })
    },

    setCodebuddyVariant(variant) {
      this.newAccount.provider = variant
      this.$nextTick(() => {
        if (window.lucide) refreshAdminIcons(this.$el)
      })
    },

    async backToProviderSelect() {
      if (this.desktopSignInSubmitting) return
      await this.cancelDesktopSignIn()
      // 扫码登录握着服务端的临时浏览器，返回选择页必须关掉，不能留给 TTL。
      await this.cancelWebLoginFlow()
      this.addStep = "select"
      this.$nextTick(() => {
        if (window.lucide) refreshAdminIcons(this.$el)
      })
    },

    getProviderHint() {
      const meta = this.getProviderMeta(this.newAccount.provider)
      if (meta.hintKey) {
        return I18n.t(meta.hintKey)
      }
      return ""
    },

    getSubmitButtonText() {
      if (this.newAccount.provider === "doubao-work") {
        return I18n.t(
          this.desktopSignInNonce ?
            "accounts.doubaoWork.confirm"
          : "accounts.doubaoWork.start",
        )
      }
      if (this.isWindsurfCliImport()) {
        return I18n.t("accounts.saveAndImport")
      }
      const meta = this.getProviderMeta(this.newAccount.provider)
      if (meta.hasManualMode && this.authMethodTab === "manual") {
        if (meta.importMethod === "pat") return this.patText("login")
        return I18n.t("accounts.saveAndImport") || "保存并导入"
      }
      const authMode = this.selectedProvider()?.authMode
      if (authMode === "oauth") {
        return I18n.t("accounts.oauth.authorize")
      }
      if (authMode === "device_flow") {
        return I18n.t("accounts.deviceFlow.step2")
      }
      return I18n.t("create")
    },

    handleAccountSubmit() {
      if (this.newAccount.provider === "doubao-work") {
        return this.submitDesktopSignIn()
      }
      const meta = this.getProviderMeta(this.newAccount.provider)
      const isManual = meta.hasManualMode && this.authMethodTab === "manual"
      if (isManual && meta.importMethod === "pat") {
        if (this.patSubmitting) return
        const pat = (this.newAccount.credentials.pat || "").trim()
        if (!pat) {
          this.showToast(this.patText("required"), "error")
          return
        }
        this.newAccount.credentials.pat = pat
        this.patSubmitting = true
        return this.submitAccount(true).finally(() => {
          this.patSubmitting = false
        })
      }
      return this.submitAccount(isManual)
    },

    async submitDesktopSignIn() {
      if (this.desktopSignInSubmitting) return
      this.desktopSignInSubmitting = true
      const nonce = this.desktopSignInNonce
      try {
        const res = await API.accounts.create({
          provider: "doubao-work",
          label: this.newAccount.label.trim() || undefined,
          credentials:
            nonce ?
              { desktopAction: "confirm", desktopNonce: nonce }
            : { desktopAction: "start" },
        })
        if (
          !nonce
          && res?.status === "awaiting_desktop_sign_in"
          && typeof res.nonce === "string"
          && res.nonce
        ) {
          this.desktopSignInNonce = res.nonce
        } else if (nonce && (!res?.status || res.status === "complete")) {
          this.desktopSignInNonce = ""
          this.deviceFlowStep = "success"
          await this.load()
        } else {
          throw new Error(I18n.t("error.create"))
        }
      } catch (error) {
        this.showToast(
          error instanceof Error ? error.message : I18n.t("error.create"),
          "error",
        )
      } finally {
        this.desktopSignInSubmitting = false
      }
    },

    async cancelDesktopSignIn() {
      const nonce = this.desktopSignInNonce
      if (!nonce) return
      this.desktopSignInNonce = ""
      try {
        await API.accounts.create({
          provider: "doubao-work",
          credentials: { desktopAction: "cancel", desktopNonce: nonce },
        })
      } catch (error) {
        this.showToast(
          error instanceof Error ? error.message : I18n.t("error.create"),
          "error",
        )
      }
    },

    /** 重置新增/重认证弹窗的全部临时状态。 */
    resetAddModalState() {
      // 关弹窗/换提供方/重开弹窗都要先把服务端的旧流程收掉：只清本地状态的话，
      // 那个临时浏览器会一直占着「该提供方已有登录」，下一次扫码直接撞墙。
      const provider = this.newAccount.provider
      const webLoginFlowId = this.webLoginFlowData?.flowId
      if (webLoginFlowId) {
        API.webLogin
          .cancel(provider, { flowId: webLoginFlowId })
          .catch(() => undefined)
      }
      if (this.oauthFlowData?.flowId) {
        void this.cancelOAuthFlow()
      }
      this.newAccount = this.defaultNewAccount()
      this.reauthAccount = null
      this.addStep = "select"
      this.providerCategory = "all"
      this.providerSearchQuery = ""
      this.authMethodTab = "oauth"
      this.deviceFlowStep = "input"
      this.deviceFlowData = null
      this.desktopSignInNonce = ""
      this.desktopSignInSubmitting = false
      this.webLoginFlowData = null
      this.webLoginSubmitting = false
      this.claimCredentialBusy = false
      this.oauthFlowData = null
      this.oauthCallbackInput = ""
      this.oauthCallbackSubmitting = false
      this.mimoCookieInput = ""
      this.codebuddyJsonInput = ""
      this.lobsteraiJsonInput = ""
      if (this.pollTimer) clearTimeout(this.pollTimer)
      this.pollTimer = null
    },

    openAddModal() {
      this.resetAddModalState()
      this.addStep = "select"
      this.showAddModal = true
      this.$nextTick(() => {
        if (window.lucide) refreshAdminIcons(this.$el)
      })
    },

    canReauthenticate(account) {
      return (
        account.authStatus === "error"
        && this.providers.some(
          (provider) =>
            provider.id === account.provider && provider.authMode === "oauth",
        )
      )
    },

    /**
     * 原地重认证：复用 OAuth 新增流程，但把新 token 写回原账号
     *（保留 id/label/用量统计）。仅 OAuth provider 且 authStatus=error 时展示。
     */
    openReauthModal(account) {
      this.resetAddModalState()
      this.newAccount.provider = account.provider
      this.newAccount.label = account.label || ""
      // provider 专属设置沿用原账号：MiniMax Code 的国内版 / 国际版凭证互不通用，
      // 重新认证必须打同一个账号域（区域存在 settings.region）。
      if (account.settings && typeof account.settings === "object") {
        this.newAccount.settings = { ...account.settings }
      }
      this.reauthAccount = account
      this.addStep = "configure"
      this.authMethodTab = "oauth"
      this.showAddModal = true
      this.$nextTick(() => {
        if (window.lucide) refreshAdminIcons(this.$el)
      })
    },

    isReauthFlow() {
      return Boolean(this.reauthAccount)
    },

    isWindsurfCliImport() {
      return (
        ["windsurf", "aws-quick", "kiro"].includes(this.newAccount.provider)
        && !this.isReauthFlow()
        && this.getAccountFieldValue({ key: "importCli" }) === true
      )
    },

    async closeAddModal() {
      if (this.desktopSignInSubmitting) return
      await this.cancelDesktopSignIn()
      if (this.deviceFlowStep === "pending") {
        await this.cancelOAuthFlow()
        await this.cancelWebLoginFlow()
      }

      this.resetAddModalState()
      this.showAddModal = false
    },

    async submitAccount(forceManual = false) {
      this.pollTimer = null
      try {
        const authMode = this.selectedProvider()?.authMode
        const importCli = this.isWindsurfCliImport()
        if (authMode === "oauth" && !forceManual && !importCli) {
          try {
            await this.startOAuthFlow()
          } catch (error) {
            const message =
              error instanceof Error ? error.message : I18n.t("error.create")
            this.showToast(message, "error")
          }
          return
        }

        const provider = this.newAccount.provider || "copilot"
        const payload = {
          label: this.newAccount.label.trim() || undefined,
          provider,
          credentials: Object.fromEntries(
            Object.entries(this.newAccount.credentials || {}).filter(
              ([, value]) => value !== "" && value !== undefined,
            ),
          ),
          settings: Object.fromEntries(
            Object.entries(this.newAccount.settings || {}).filter(
              ([, value]) => value !== "" && value !== undefined,
            ),
          ),
        }
        if (importCli) payload.credentials.importCli = true
        this.claimCredentialBusy = true
        let res
        try {
          res = await API.accounts.create(payload)
        } finally {
          this.claimCredentialBusy = false
        }
        if (this.selectedProvider()?.authMode === "device_flow") {
          if (!res?.flowId || !res?.userCode || !res?.verificationUri) {
            throw new Error("Invalid device flow response")
          }
          this.deviceFlowData = res
          this.deviceFlowStep = "pending"
          this.pollDeviceFlow()
          return
        }
        if (res?.status && res.status !== "complete") {
          throw new Error("Unexpected account creation status")
        }
        this.deviceFlowStep = "success"
        await this.load()
      } catch {
        this.showToast(I18n.t("error.create"), "error")
      }
    },

    pollDeviceFlow() {
      let pollInterval = this.deviceFlowData?.interval * 1000 || 5000

      const doPoll = async () => {
        if (this.deviceFlowStep !== "pending") {
          return
        }
        try {
          const flowId =
            this.deviceFlowData.flowId || this.deviceFlowData.deviceCode
          const res = await API.accountFlows.poll(flowId)
          if (res.status === "complete") {
            this.deviceFlowStep = "success"
            // Refresh accounts list to show the new account
            await this.load()
            return
          }
          if (res.status === "expired") {
            this.deviceFlowStep = "input"
            this.showToast(
              I18n.t("accounts.deviceFlow.expired")
                || "Device flow expired. Please try again.",
              "error",
            )
            return
          }
          // Update interval if server asks for slow_down
          if (res.interval) {
            pollInterval = res.interval * 1000
          }
        } catch {
          // Continue polling
        }
        // Schedule next poll with current interval
        this.pollTimer = setTimeout(doPoll, pollInterval)
      }

      this.pollTimer = setTimeout(doPoll, pollInterval)
    },

    async startOAuthFlow() {
      const provider = this.newAccount.provider
      const proxyUrl = this.newAccount.settings?.proxyUrl?.trim()
      const manual = this.needsManualOAuthCallback(provider)
      const settings = this.newAccount.settings || {}
      const payload = {
        label: this.newAccount.label.trim() || undefined,
        proxyUrl: proxyUrl || undefined,
        manual,
      }
      // These accounts pick a regional authorization server before login.
      if (
        provider === "minimax"
        || provider === "codearts"
        || provider === "stepfun"
      ) {
        payload.region = settings.region || undefined
      }
      if (this.reauthAccount) {
        payload.reauthAccountId = this.reauthAccount.id
      }
      const res = await API.oauth.start(provider, payload)
      if (!res?.flowId) {
        throw new Error("Invalid OAuth flow response")
      }
      this.oauthFlowData = res
      this.oauthCallbackInput = ""
      this.deviceFlowStep = "pending"
      if (res.authUrl) {
        globalThis.open(res.authUrl, "_blank", "noopener,noreferrer")
      } else if (res.verificationUri) {
        globalThis.open(res.verificationUri, "_blank", "noopener,noreferrer")
      }
      this.pollOAuthFlow()
    },

    async finishOAuthAccount(result) {
      // OAuth start accepts proxyUrl, not arbitrary settings. Apply the paid
      // opt-in only after authentication, for both manual and polled completion.
      if (this.newAccount.provider === "windsurf") {
        const accountId = result.accountId || result.account?.id
        if (!accountId) throw new Error("Missing OAuth account ID")
        const { importCli: _importCli, ...settings } =
          this.newAccount.settings || {}
        await API.accounts.update(accountId, {
          settings: {
            ...settings,
            cacheKeepalive: settings.cacheKeepalive === true,
          },
        })
      }
      this.deviceFlowStep = "success"
      await this.load()
    },

    async submitOAuthCallback() {
      const provider = this.newAccount.provider
      const flowId = this.oauthFlowData?.flowId
      const callback = this.oauthCallbackInput.trim()
      if (!flowId || !callback) {
        this.showToast(
          provider === "xai" ?
            I18n.t("accounts.oauth.xaiCallbackRequired")
          : I18n.t("accounts.oauth.callbackRequired"),
          "error",
        )
        return
      }

      this.oauthCallbackSubmitting = true
      try {
        const res = await API.oauth.complete(provider, {
          flowId,
          callback,
        })
        if (res.status === "complete") {
          await this.finishOAuthAccount(res)
          return
        }
        // Multi-hop sign-in (Amazon Quick): open the next page, keep waiting.
        if (res.status === "pending" && res.authUrl) {
          this.oauthFlowData = { ...this.oauthFlowData, authUrl: res.authUrl }
          this.oauthCallbackInput = ""
          globalThis.open(res.authUrl, "_blank", "noopener,noreferrer")
          this.showToast(I18n.t("accounts.oauth.nextStepOpened"), "info")
          return
        }
        throw new Error(res.error || "OAuth completion failed")
      } catch (error) {
        const message =
          error instanceof Error ?
            error.message
          : I18n.t("accounts.oauth.error")
        this.showToast(message, "error")
      } finally {
        this.oauthCallbackSubmitting = false
      }
    },

    pollOAuthFlow() {
      const provider = this.newAccount.provider
      const flowId = this.oauthFlowData?.flowId
      let pollInterval = (this.oauthFlowData?.interval || 5) * 1000

      const doPoll = async () => {
        if (this.deviceFlowStep !== "pending" || !flowId) {
          return
        }
        try {
          const res = await API.oauth.poll(provider, flowId)
          if (res.status === "complete") {
            await this.finishOAuthAccount(res)
            return
          }
          if (res.status === "error") {
            await this.cancelOAuthFlow()
            this.deviceFlowStep = "input"
            this.oauthFlowData = null
            this.showToast(res.error || I18n.t("accounts.oauth.error"), "error")
            return
          }
          if (res.status === "expired") {
            await this.cancelOAuthFlow()
            this.deviceFlowStep = "input"
            this.oauthFlowData = null
            this.showToast(I18n.t("accounts.oauth.expired"), "error")
            return
          }
          if (res.interval) {
            pollInterval = res.interval * 1000
          }
        } catch {
          // Continue polling
        }
        this.pollTimer = setTimeout(doPoll, pollInterval)
      }

      this.pollTimer = setTimeout(doPoll, pollInterval)
    },

    formatQuotaSummary(account) {
      return QuotaDisplay.formatSummary(account, (key, params) =>
        this.t(key, params),
      )
    },

    async refreshAccountQuota(account) {
      if (!account?.id || account.supportsQuota === false) return
      this.refreshingQuotaId = account.id
      try {
        const result = await API.quota.refreshOne(account.id)
        const idx = this.accounts.findIndex((item) => item.id === account.id)
        if (idx !== -1) {
          this.accounts[idx] = {
            ...this.accounts[idx],
            quotaInfo: result.quotaInfo ?? this.accounts[idx].quotaInfo,
            quotaState: result.quotaState ?? this.accounts[idx].quotaState,
          }
        }
        this.showToast(I18n.t("accounts.quotaRefreshSuccess"), "success")
      } catch {
        this.showToast(I18n.t("accounts.quotaRefreshError"), "error")
      } finally {
        this.refreshingQuotaId = null
      }
    },

    async toggleEnabled(account) {
      const nextEnabled = !account.enabled
      try {
        await API.accounts.update(account.id, { enabled: nextEnabled })
        this.showToast(
          account.enabled ?
            I18n.t("accounts.disableSuccess")
          : I18n.t("accounts.enableSuccess"),
          "success",
        )
        account.enabled = nextEnabled
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async savePriority(account) {
      const priority = Math.max(0, Math.min(100, account.priority ?? 0))
      try {
        await API.accounts.update(account.id, { priority })
        this.showToast(
          I18n.t("accounts.prioritySuccess") || "Priority updated",
          "success",
        )
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    /**
     * Whether an xAI account is set to use the official API endpoint.
     * Defaults to false (Grok CLI chat-proxy).
     */
    isXaiUsingApi(account) {
      return account.settings?.useApi === true
    },

    async setWindsurfCacheKeepalive(account, enabled) {
      try {
        const result = await API.accounts.update(account.id, {
          settings: { cacheKeepalive: enabled === true },
        })
        account.settings = result.account.settings
        this.showToast(I18n.t("accounts.updateSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    /**
     * Toggle an xAI account between the Grok CLI chat-proxy (default) and the
     * official API endpoint for HTTP chat. WebSocket traffic always uses the
     * official API regardless of this setting.
     */
    async toggleXaiUseApi(account) {
      const nextUseApi = !this.isXaiUsingApi(account)
      try {
        await API.accounts.update(account.id, {
          settings: { useApi: nextUseApi },
        })
        account.settings = { ...account.settings, useApi: nextUseApi }
        this.showToast(
          I18n.t("accounts.updateSuccess") || "Account updated",
          "success",
        )
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    /**
     * 连接级代理：留空即清除该字段，退回系统设置里的默认代理。
     * 后端 settings 白名单已接受 proxyUrl（空字符串会清成 undefined）。
     */
    async saveAccountProxyUrl(account, value) {
      const proxyUrl = String(value ?? "").trim()
      try {
        const result = await API.accounts.update(account.id, {
          settings: { proxyUrl },
        })
        account.settings = result.account.settings
        account.proxyUrl = result.account.proxyUrl ?? null
        this.showToast(I18n.t("accounts.proxyUrlSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    claudeTransport(account) {
      return account.settings?.claudeTransport === "http" ? "http" : "cli"
    },

    claudeCliMode(account) {
      return account.settings?.claudeCliMode === "print" ?
          "print"
        : "interactive"
    },

    async setClaudeCliMode(account, mode) {
      if (!["print", "interactive"].includes(mode)) return
      try {
        const result = await API.accounts.update(account.id, {
          settings: { claudeCliMode: mode },
        })
        account.settings = result.account.settings
        this.showToast(I18n.t("accounts.claudeCliModeSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    claudeCliStatus(account) {
      if (!this.claudeCli) return null
      if (this.claudeCli.httpForced) return "httpForced"
      if (this.claudeTransport(account) === "http") return "http"
      return this.claudeCli.installed ? "installed" : "missing"
    },

    async toggleClaudeTransport(account) {
      const nextTransport =
        this.claudeTransport(account) === "cli" ? "http" : "cli"
      try {
        const result = await API.accounts.update(account.id, {
          settings: { claudeTransport: nextTransport },
        })
        account.settings = result.account.settings
        this.showToast(I18n.t("accounts.claudeTransportSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    antigravityTransport(account) {
      return account.settings?.antigravityTransport === "http" ? "http" : "acp"
    },

    async toggleAntigravityTransport(account) {
      const nextTransport =
        this.antigravityTransport(account) === "acp" ? "http" : "acp"
      try {
        const result = await API.accounts.update(account.id, {
          settings: { antigravityTransport: nextTransport },
        })
        account.settings = result.account.settings
        this.showToast(
          I18n.t("accounts.antigravityTransportSuccess"),
          "success",
        )
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    codexTransport(account) {
      return account.settings?.codexTransport === "aeon" ? "aeon" : "responses"
    },

    async toggleCodexTransport(account) {
      const nextTransport =
        this.codexTransport(account) === "aeon" ? "responses" : "aeon"
      try {
        const result = await API.accounts.update(account.id, {
          settings: { codexTransport: nextTransport },
        })
        account.settings = result.account.settings
        this.showToast(I18n.t("accounts.codexTransportSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async decreasePriority(account) {
      const newPriority = Math.max(0, (account.priority ?? 0) - 1)
      account.priority = newPriority
      await this.savePriority(account)
    },

    async increasePriority(account) {
      const newPriority = Math.min(100, (account.priority ?? 0) + 1)
      account.priority = newPriority
      await this.savePriority(account)
    },

    async deleteAccount(id) {
      if (!confirm(I18n.t("accounts.confirmDelete"))) return
      try {
        await API.accounts.delete(id)
        this.showToast(I18n.t("accounts.deleteSuccess"), "success")
        this.accounts = this.accounts.filter((item) => item.id !== id)
      } catch {
        this.showToast(I18n.t("error.delete"), "error")
      }
    },

    async exportAccounts() {
      try {
        const response = await API.accounts.export()
        const blob = await response.blob()
        const disposition = response.headers.get("Content-Disposition") || ""
        const match = disposition.match(/filename="?([^"]+)"?/)
        const filename = match ? match[1] : "copilot-api-accounts.json"
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = filename
        a.click()
        URL.revokeObjectURL(url)
        this.showToast(I18n.t("accounts.exportSuccess"), "success")
      } catch (e) {
        this.showToast(e.message || I18n.t("error.load"), "error")
      }
    },

    async exportOneAccount(account) {
      try {
        const response = await API.accounts.exportOne(account.id)
        const blob = await response.blob()
        const disposition = response.headers.get("Content-Disposition") || ""
        const match = disposition.match(/filename="?([^"]+)"?/)
        const filename = match ? match[1] : "copilot-api-account.json"
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = filename
        a.click()
        URL.revokeObjectURL(url)
        this.showToast(I18n.t("accounts.exportOneSuccess"), "success")
      } catch (e) {
        this.showToast(e.message || I18n.t("error.load"), "error")
      }
    },

    openImportModal() {
      this.importFiles = []
      this.importSkipDuplicates = true
      this.importRestoreProxy = false
      this.importMode = "standard"
      this.showImportModal = true
      this.$nextTick(() => {
        if (this.$refs.importFileInput) this.$refs.importFileInput.value = ""
      })
    },

    closeImportModal() {
      this.showImportModal = false
      this.importFiles = []
    },

    importFileSelected(event) {
      const list = event.target.files
      this.importFiles = list && list.length > 0 ? Array.from(list) : []
    },

    /** Collect CPA auth records from one or many JSON files (CPA auths/* style). */
    async parseCpaImportFiles(files) {
      const records = []
      const parseErrors = []
      for (const file of files) {
        try {
          const text = await file.text()
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed)) {
            records.push(...parsed)
          } else if (parsed && typeof parsed === "object") {
            if (Array.isArray(parsed.accounts)) {
              records.push(...parsed.accounts)
            } else if (Array.isArray(parsed.auths)) {
              records.push(...parsed.auths)
            } else {
              // Single CPA auth object (typical auths/foo.json)
              records.push(parsed)
            }
          } else {
            parseErrors.push(file.name)
          }
        } catch {
          parseErrors.push(file.name)
        }
      }
      return { records, parseErrors }
    },

    async parseStandardImportFiles(files) {
      const accounts = []
      const parseErrors = []
      for (const file of files) {
        try {
          const text = await file.text()
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed)) {
            accounts.push(...parsed)
          } else if (parsed && Array.isArray(parsed.accounts)) {
            accounts.push(...parsed.accounts)
          } else {
            parseErrors.push(file.name)
          }
        } catch {
          parseErrors.push(file.name)
        }
      }
      return { accounts, parseErrors }
    },

    async submitImport() {
      if (!this.importFiles || this.importFiles.length === 0) {
        this.showToast(I18n.t("accounts.importNoFile"), "error")
        return
      }

      try {
        let result
        if (this.importMode === "cpa") {
          const { records, parseErrors } = await this.parseCpaImportFiles(
            this.importFiles,
          )
          if (parseErrors.length > 0 && records.length === 0) {
            this.showToast(I18n.t("accounts.importInvalidFile"), "error")
            return
          }
          if (records.length === 0) {
            this.showToast(I18n.t("accounts.importInvalidFile"), "error")
            return
          }
          result = await API.accounts.importCpa({
            records,
            overwrite: !this.importSkipDuplicates,
          })
          if (parseErrors.length > 0) {
            result = {
              ...result,
              failed: (result.failed || 0) + parseErrors.length,
            }
          }
        } else {
          const { accounts, parseErrors } = await this.parseStandardImportFiles(
            this.importFiles,
          )
          if (accounts.length === 0) {
            this.showToast(I18n.t("accounts.importInvalidFile"), "error")
            return
          }
          result = await API.accounts.import({
            accounts,
            overwrite: !this.importSkipDuplicates,
            restoreProxy: this.importRestoreProxy,
          })
          if (parseErrors.length > 0) {
            result = {
              ...result,
              failed: (result.failed || 0) + parseErrors.length,
            }
          }
        }

        let msg = I18n.t("accounts.importSuccess", { count: result.imported })
        if (result.skipped > 0)
          msg += I18n.t("accounts.importSkipped", { count: result.skipped })
        if (result.failed > 0)
          msg += I18n.t("accounts.importFailed", { count: result.failed })
        this.showToast(msg, result.imported > 0 ? "success" : "info")
        this.closeImportModal()
        await this.load()
      } catch (e) {
        this.showToast(e.message || I18n.t("error.create"), "error")
      }
    },

    accountModelCount(account) {
      if (Array.isArray(account?.availableModels)) {
        return account.availableModels.length
      }
      return typeof account?.availableModelsCount === "number" ?
          account.availableModelsCount
        : 0
    },

    hasAccountModels(account) {
      return this.accountModelCount(account) > 0
    },

    mapConnectionModelsToCardModels(models) {
      return (models || []).map((m) => ({
        id: m.publicId,
        name: m.name || m.publicId,
        vendor: m.vendor || "",
        pickerEnabled: m.pickerEnabled !== false,
        pickerCategory: m.pickerCategory,
        supportedEndpoints: (m.endpoints || []).map((ep) => {
          if (ep === "messages") return "/v1/messages"
          if (ep === "chat") return "/chat/completions"
          if (ep === "responses") return "/responses"
          return ep
        }),
      }))
    },

    async loadAccountCardModels(accountId) {
      if (
        !accountId
        || typeof API?.accounts?.getModels !== "function"
        || this.loadingAccountModels[accountId]
      )
        return
      this.loadingAccountModels = {
        ...this.loadingAccountModels,
        [accountId]: true,
      }
      try {
        const res = await API.accounts.getModels(accountId)
        this.loadedAccountModels = {
          ...this.loadedAccountModels,
          [accountId]: this.mapConnectionModelsToCardModels(res.models || []),
        }
        this.$nextTick(() => refreshAdminIcons(this.$root || this.$el))
      } catch (e) {
        console.warn("Failed to load account models:", e)
      } finally {
        this.loadingAccountModels = {
          ...this.loadingAccountModels,
          [accountId]: false,
        }
      }
    },

    isModelsExpanded(accountId) {
      return Boolean(this.expandedModels[accountId])
    },

    toggleModelsExpanded(accountId) {
      const nextExpanded = !this.expandedModels[accountId]
      this.expandedModels = {
        ...this.expandedModels,
        [accountId]: nextExpanded,
      }
      if (nextExpanded) {
        const account = (this.accounts || []).find(
          (item) => item.id === accountId,
        )
        if (
          account
          && !Array.isArray(account.availableModels)
          && (account.availableModelsCount ?? 0) > 0
          && !this.loadedAccountModels[accountId]
        ) {
          void this.loadAccountCardModels(accountId)
        }
        this.$nextTick(() => refreshAdminIcons(this.$root || this.$el))
      }
    },

    getFilteredModels(account) {
      const source =
        Array.isArray(account?.availableModels) ?
          account.availableModels
        : this.loadedAccountModels[account?.id] || []
      const q = (this.modelSearch[account.id] || "").toLowerCase()
      if (!q) return source
      return source.filter((m) => {
        return (
          (m.id || "").toLowerCase().includes(q)
          || (m.name || "").toLowerCase().includes(q)
          || (m.vendor || "").toLowerCase().includes(q)
        )
      })
    },

    // ── 账号模型管理 ─────────────────────────────────────────────
    // 走 accounts 模型子路由(与 provider 管理抽屉同一套语义:开关/改名/别名),
    // 上游 ID 只读、不提供增删,卡片上的 availableModels 保持只读展示。

    async openAccountModels(account) {
      try {
        const res = await API.accounts.getModels(account.id)
        this.accountModelsConn = {
          id: account.id,
          models: res.models || [],
        }
        this.accountModelsSearch = ""
        this.accountModelsEditingId = null
        this.accountModelsEditValue = ""
        this.accountModelsAliasFor = null
        this.accountModelsAliasInput = ""
        this.showAccountModels = true
        this.$nextTick(() => refreshAdminIcons(this.$root))
      } catch (e) {
        this.showToast(e.message || I18n.t("error.load"), "error")
      }
    },

    closeAccountModels() {
      this.showAccountModels = false
      this.accountModelsConn = null
    },

    get accountModelsFiltered() {
      const models = this.accountModelsConn?.models || []
      const q = (this.accountModelsSearch || "").trim().toLowerCase()
      if (!q) return models
      return models.filter(
        (m) =>
          (m.publicId || "").toLowerCase().includes(q)
          || (m.upstreamId || "").toLowerCase().includes(q)
          || (m.aliases || []).some((alias) => alias.toLowerCase().includes(q)),
      )
    },

    async reloadAccountModels() {
      if (!this.accountModelsConn) return
      try {
        const res = await API.accounts.getModels(this.accountModelsConn.id)
        this.accountModelsConn.models = res.models || []
        await this.load()
      } catch (e) {
        this.showToast(e.message || I18n.t("error.load"), "error")
      }
    },

    async accountModelsToggle(m) {
      if (!this.accountModelsConn) return
      try {
        await API.accounts.updateModel(this.accountModelsConn.id, m.publicId, {
          enabled: !m.enabled,
        })
        m.enabled = !m.enabled
        await this.load()
      } catch (e) {
        this.showToast(e.message || I18n.t("error.update"), "error")
      }
    },

    startAccountRename(m) {
      this.accountModelsEditingId = m.publicId
      this.accountModelsEditValue = m.publicId
      this.accountModelsAliasFor = null
      this.accountModelsAliasInput = ""
    },

    cancelAccountRename() {
      this.accountModelsEditingId = null
      this.accountModelsEditValue = ""
    },

    async saveAccountRename(m) {
      if (!this.accountModelsConn) return
      const next =
        (this.accountModelsEditValue || "").trim()
        || m.metadata?.providerPublicId
        || m.upstreamId
        || m.publicId
      if (next === m.publicId) {
        this.cancelAccountRename()
        return
      }
      try {
        await API.accounts.updateModel(this.accountModelsConn.id, m.publicId, {
          publicId: next,
        })
        this.cancelAccountRename()
        await this.reloadAccountModels()
        this.showToast(
          I18n.t("accounts.updateSuccess") || "Account updated",
          "success",
        )
      } catch (e) {
        this.showToast(e.message || I18n.t("error.update"), "error")
      }
    },

    toggleAccountAliasEditor(m) {
      if (this.accountModelsAliasFor === m.publicId) {
        this.accountModelsAliasFor = null
        this.accountModelsAliasInput = ""
      } else {
        this.cancelAccountRename()
        this.accountModelsAliasFor = m.publicId
        this.accountModelsAliasInput = ""
      }
    },

    async addAccountModelAlias(m) {
      await this.addModelAliasFor(m, {
        connection: this.accountModelsConn,
        inputKey: "accountModelsAliasInput",
        updateModel: (...args) => API.accounts.updateModel(...args),
      })
    },

    async removeAccountModelAlias(m, alias) {
      await this.removeModelAliasFor(m, alias, {
        connection: this.accountModelsConn,
        updateModel: (...args) => API.accounts.updateModel(...args),
      })
    },

    isUniqueSubtitle(subtitle) {
      if (!subtitle) return false
      return (
        (this.accounts || []).filter((a) => a.subtitle === subtitle).length
        === 1
      )
    },
  }
}

// Connections View Component
