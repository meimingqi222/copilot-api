function apiKeysView() {
  return {
    ...ViewHelpers,
    loading: false,
    apiKeys: [],
    models: [],
    showCreateModal: false,
    showEditModal: false,
    showModelsModal: false,
    showKeyModal: false,
    newRawKey: "",
    selectedKey: null,
    selectedModels: [],
    editingKey: null,
    newKey: {
      name: "",
      quotaLimit: "0",
      expiresDate: "",
      allowedModels: [],
    },
    modelSearch: "",
    modelSearchEdit: "",

    get filteredModels() {
      const q = (this.modelSearch || "").toLowerCase()
      if (!q) return this.models
      return this.models.filter(
        (m) =>
          m.id.toLowerCase().includes(q)
          || (m.name || "").toLowerCase().includes(q),
      )
    },

    get filteredModelsEdit() {
      const q = (this.modelSearchEdit || "").toLowerCase()
      if (!q) return this.models
      return this.models.filter(
        (m) =>
          m.id.toLowerCase().includes(q)
          || (m.name || "").toLowerCase().includes(q),
      )
    },

    async load() {
      this.loading = true
      try {
        const [keysData, modelsData] = await Promise.all([
          API.apiKeys.list(),
          API.apiKeys.models(),
        ])
        this.apiKeys = keysData.apiKeys || []
        this.models = modelsData.models || []
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.load"), "error")
      } finally {
        this.loading = false
        this.$nextTick(() => refreshAdminIcons(this.$el))
      }
    },

    openCreateModal() {
      this.newKey = {
        name: "",
        quotaLimit: "0",
        expiresDate: "",
        allowedModels: [],
      }
      this.modelSearch = ""
      this.showCreateModal = true
      this.$nextTick(() => refreshAdminIcons(this.$el))
    },

    parseExpiryInput(dateStr) {
      if (!dateStr) return undefined
      const ts = Date.parse(`${dateStr}T23:59:59`)
      return Number.isFinite(ts) ? ts : undefined
    },

    formatExpiryInput(ts) {
      if (!ts) return ""
      const d = new Date(ts)
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, "0")
      const day = String(d.getDate()).padStart(2, "0")
      return `${y}-${m}-${day}`
    },

    async createKey() {
      const name = this.newKey.name.trim()
      if (!name) {
        this.showToast(I18n.t("apiKeys.nameRequired"), "error")
        return
      }
      try {
        const payload = {
          name,
          quotaLimit: this.parseQuotaToNumber(this.newKey.quotaLimit),
          allowedModels: this.newKey.allowedModels,
        }
        const expiresAt = this.parseExpiryInput(this.newKey.expiresDate)
        if (expiresAt !== undefined) payload.expiresAt = expiresAt

        const res = await API.apiKeys.create(payload)
        this.showCreateModal = false
        this.newRawKey = res.apiKey
        this.showKeyModal = true
        this.showToast(I18n.t("apiKeys.createSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.create"), "error")
      }
    },

    openEditModal(key) {
      this.editingKey = {
        id: key.id,
        name: key.name,
        quotaLimit: this.formatQuotaToString(key.quotaLimit),
        expiresDate: this.formatExpiryInput(key.expiresAt),
        allowedModels: [...(key.allowedModels || [])],
      }
      this.modelSearchEdit = ""
      this.showEditModal = true
      this.$nextTick(() => refreshAdminIcons(this.$el))
    },

    toggleEditModel(modelId) {
      if (!this.editingKey) return
      const idx = this.editingKey.allowedModels.indexOf(modelId)
      this.editingKey.allowedModels =
        idx !== -1 ?
          this.editingKey.allowedModels.filter((id) => id !== modelId)
        : [...this.editingKey.allowedModels, modelId]
    },

    async saveEditKey() {
      if (!this.editingKey) return
      try {
        const expiresAt =
          this.editingKey.expiresDate ?
            this.parseExpiryInput(this.editingKey.expiresDate)
          : null
        await API.apiKeys.update(this.editingKey.id, {
          name: this.editingKey.name.trim(),
          quotaLimit: this.parseQuotaToNumber(this.editingKey.quotaLimit),
          allowedModels: this.editingKey.allowedModels,
          expiresAt,
        })
        this.showEditModal = false
        this.showToast(I18n.t("apiKeys.updateSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    async toggleEnabled(key) {
      try {
        await API.apiKeys.update(key.id, { enabled: !key.enabled })
        this.showToast(I18n.t("apiKeys.updateSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    openModelsModal(key) {
      this.selectedKey = key
      this.selectedModels = [...(key.allowedModels || [])]
      this.modelSearch = ""
      this.showModelsModal = true
      this.$nextTick(() => refreshAdminIcons(this.$el))
    },

    isModelSelected(modelId) {
      return this.selectedModels.includes(modelId)
    },

    toggleModel(modelId) {
      if (this.isModelSelected(modelId)) {
        this.selectedModels = this.selectedModels.filter((id) => id !== modelId)
        return
      }
      this.selectedModels = [...this.selectedModels, modelId]
    },

    async saveModels() {
      if (!this.selectedKey) return
      try {
        await API.apiKeys.update(this.selectedKey.id, {
          allowedModels: this.selectedModels,
        })
        this.showModelsModal = false
        this.showToast(I18n.t("apiKeys.updateSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    modelAccessText(key) {
      const count = key.allowedModels?.length || 0
      return count === 0 ? I18n.t("users.models.unrestricted") : String(count)
    },

    async rotateKey(key) {
      if (!confirm(I18n.t("apiKeys.confirmReset"))) return
      try {
        const res = await API.apiKeys.resetKey(key.id)
        this.newRawKey = res.apiKey
        this.showKeyModal = true
        this.showToast(I18n.t("apiKeys.resetSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    async resetTokens(key) {
      if (!confirm(I18n.t("apiKeys.confirmResetTokens"))) return
      try {
        await API.apiKeys.resetTokens(key.id)
        key.usedTokens = 0
        this.showToast(I18n.t("users.resetTokensSuccess"), "success")
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    async deleteKey(key) {
      if (!confirm(I18n.t("apiKeys.confirmDelete"))) return
      try {
        await API.apiKeys.delete(key.id)
        this.showToast(I18n.t("apiKeys.deleteSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.delete"), "error")
      }
    },

    async copyKey() {
      try {
        await navigator.clipboard.writeText(this.newRawKey)
        this.showToast(I18n.t("copySuccess"), "success")
      } catch {
        const el = document.createElement("textarea")
        el.value = this.newRawKey
        document.body.append(el)
        el.select()
        document.execCommand("copy")
        el.remove()
        this.showToast(I18n.t("copySuccess"), "success")
      }
    },

    formatTime(ts) {
      if (!ts) return "-"
      const app = document.querySelector("[x-data^=adminApp]")
      return app ?
          Alpine.$data(app).formatTime(ts)
        : new Date(ts).toLocaleString()
    },

    parseQuotaToNumber(val) {
      if (val === undefined || val === null || val === "") return 0
      const str = String(val).trim().toLowerCase()
      if (str === "0") return 0
      const match = str.match(/^(\d+(?:\.\d+)?)([kmb]?)$/)
      if (!match) return Number.parseInt(str, 10) || 0
      const num = Number.parseFloat(match[1])
      const suffix = match[2]
      if (suffix === "k") return Math.round(num * 1000)
      if (suffix === "m") return Math.round(num * 1_000_000)
      if (suffix === "b") return Math.round(num * 1_000_000_000)
      return Math.round(num)
    },

    formatQuotaToString(val) {
      const num = Number(val || 0)
      if (num === 0) return "0"
      if (num >= 1_000_000_000 && num % 1_000_000_000 === 0)
        return num / 1_000_000_000 + "B"
      if (num >= 1_000_000 && num % 1_000_000 === 0)
        return num / 1_000_000 + "M"
      if (num >= 1000 && num % 1000 === 0) return num / 1000 + "K"
      return String(num)
    },

    isExpired(key) {
      return typeof key.expiresAt === "number" && key.expiresAt <= Date.now()
    },
  }
}
