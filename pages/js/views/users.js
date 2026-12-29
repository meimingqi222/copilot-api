function usersView() {
  return {
    ...ViewHelpers,
    loading: false,
    users: [],
    showCreateModal: false,
    showKeyModal: false,
    showEditModal: false,
    showResetPasswordModal: false,
    resetPasswordUser: null,
    resetPasswordValue: "",
    resetPasswordMustChange: true,
    newApiKey: "",
    editingUser: null,
    newUser: {
      username: "",
      password: "",
      mustChangePassword: true,
      role: "user",
      quotaLimit: "0",
    },

    async load() {
      this.loading = true
      try {
        const usersData = await API.users.list()
        this.users = usersData.users || []
      } catch {
        this.showToast(I18n.t("error.load"), "error")
      } finally {
        this.loading = false
        this.$nextTick(() => refreshAdminIcons(this.$el))
      }
    },

    openCreateModal() {
      this.newUser = {
        username: "",
        password: "",
        mustChangePassword: true,
        role: "user",
        quotaLimit: "0",
      }
      this.showCreateModal = true
    },

    async createUser() {
      const username = this.newUser.username.trim()
      if (!username) {
        this.showToast(I18n.t("error.create"), "error")
        return
      }
      if (!this.newUser.password || this.newUser.password.length < 6) {
        this.showToast(I18n.t("account.password.tooShort"), "error")
        return
      }
      try {
        const res = await API.users.create({
          username,
          password: this.newUser.password,
          mustChangePassword: Boolean(this.newUser.mustChangePassword),
          role: this.newUser.role,
          quotaLimit: this.parseQuotaToNumber(this.newUser.quotaLimit),
        })
        this.showCreateModal = false
        if (res.apiKey) {
          this.newApiKey = res.apiKey
          this.showKeyModal = true
        }
        this.showToast(I18n.t("users.createSuccess"), "success")
        await this.load()
        this.$nextTick(() => refreshAdminIcons(this.$el))
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.create"), "error")
      }
    },

    openResetPasswordModal(user) {
      this.resetPasswordUser = user
      this.resetPasswordValue = ""
      this.resetPasswordMustChange = true
      this.showResetPasswordModal = true
      this.$nextTick(() => refreshAdminIcons(this.$el))
    },

    async submitResetPassword() {
      if (!this.resetPasswordUser) return
      if (!this.resetPasswordValue || this.resetPasswordValue.length < 6) {
        this.showToast(I18n.t("account.password.tooShort"), "error")
        return
      }
      try {
        await API.users.resetPassword(this.resetPasswordUser.id, {
          password: this.resetPasswordValue,
          mustChangePassword: Boolean(this.resetPasswordMustChange),
        })
        this.showResetPasswordModal = false
        this.showToast(I18n.t("users.resetPasswordSuccess"), "success")
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.update"), "error")
      }
    },

    async toggleEnabled(user) {
      try {
        await API.users.update(user.id, { enabled: !user.enabled })
        this.showToast(I18n.t("users.updateSuccess"), "success")
        await this.load()
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async resetKey(user) {
      if (!confirm(I18n.t("users.confirmReset"))) return
      try {
        const res = await API.users.resetKey(user.id)
        this.newApiKey = res.apiKey
        this.showKeyModal = true
        this.showToast(I18n.t("users.resetSuccess"), "success")
        this.$nextTick(() => refreshAdminIcons(this.$el))
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async resetTokens(user) {
      if (!confirm(I18n.t("users.confirmResetTokens"))) return
      try {
        await API.users.resetTokens(user.id)
        user.usedTokens = 0
        this.showToast(I18n.t("users.resetTokensSuccess"), "success")
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async deleteUser(user) {
      if (!confirm(I18n.t("users.confirmDelete"))) return
      try {
        await API.users.delete(user.id)
        this.showToast(I18n.t("users.deleteSuccess"), "success")
        await this.load()
      } catch (error) {
        this.showToast(error?.message || I18n.t("error.delete"), "error")
      }
    },

    openEditModal(user) {
      this.editingUser = {
        id: user.id,
        username: user.username,
        role: user.role,
        quotaLimit: this.formatQuotaToString(user.quotaLimit),
      }
      this.showEditModal = true
      this.$nextTick(() => refreshAdminIcons(this.$el))
    },

    async saveEditUser() {
      if (!this.editingUser) return
      try {
        await API.users.update(this.editingUser.id, {
          username: this.editingUser.username.trim(),
          role: this.editingUser.role,
          quotaLimit: this.parseQuotaToNumber(this.editingUser.quotaLimit),
        })
        this.showEditModal = false
        this.showToast(I18n.t("users.updateSuccess"), "success")
        await this.load()
      } catch {
        this.showToast(I18n.t("error.update"), "error")
      }
    },

    async copyKey() {
      try {
        await navigator.clipboard.writeText(this.newApiKey)
        this.showToast(I18n.t("copySuccess"), "success")
      } catch {
        // Fallback
        const el = document.createElement("textarea")
        el.value = this.newApiKey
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
  }
}

// Accounts View Component
