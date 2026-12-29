// API Client
const setViewerTimezone = (qs) => {
  const tz =
    typeof Intl !== "undefined" ?
      Intl.DateTimeFormat().resolvedOptions().timeZone
    : undefined
  if (tz) qs.set("tz", tz)
}

const API = {
  baseUrl: "/admin/api",
  _cache: new Map(),
  _inflight: new Map(),

  clearCache(key) {
    if (key) {
      this._cache.delete(key)
      this._inflight.delete(key)
    } else {
      this._cache.clear()
      this._inflight.clear()
    }
  },

  _cachedGet(key, ttlMs, fetcher) {
    const now = Date.now()
    const hit = this._cache.get(key)
    if (hit && now - hit.at < ttlMs) {
      return Promise.resolve(hit.value)
    }
    const inflight = this._inflight.get(key)
    if (inflight) return inflight
    let rawPromise
    try {
      rawPromise = Promise.resolve(fetcher())
    } catch (error) {
      return Promise.reject(error)
    }
    const pending = rawPromise
      .then((value) => {
        this._cache.set(key, { at: Date.now(), value })
        return value
      })
      .finally(() => {
        if (this._inflight.get(key) === pending) {
          this._inflight.delete(key)
        }
      })
    this._inflight.set(key, pending)
    return pending
  },

  // Helper: Extract error message from response
  extractErrorMessage(errorText, responseStatus) {
    let errorData = { error: errorText || `HTTP ${responseStatus}` }
    try {
      errorData = JSON.parse(errorText)
    } catch {
      // Not JSON, use raw text
    }

    // Extract error message with fallbacks
    let message = errorText
    switch ("string") {
      case typeof errorData.error: {
        message = errorData.error

        break
      }
      case typeof errorData.error?.message: {
        message = errorData.error.message

        break
      }
      case typeof errorData.message: {
        message = errorData.message

        break
      }
      // No default
    }

    const error = new Error(message || `HTTP ${responseStatus}`)
    error.data = errorData
    return error
  },

  // Helper: Make request
  async request(endpoint, options = {}) {
    const url = `${this.baseUrl}${endpoint}`
    const config = {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
    }

    if (config.body && typeof config.body === "object") {
      config.body = JSON.stringify(config.body)
    }

    const response = await fetch(url, config)

    if (response.status === 401) {
      globalThis.location.href = "/admin/login"
      throw new Error("Unauthorized")
    }
    if (response.status === 403) {
      const errorText = await response.text()
      if (errorText.includes("Authentication required") || endpoint === "/me") {
        globalThis.location.href = "/admin/login"
        throw new Error("Unauthorized")
      }
      const error = this.extractErrorMessage(errorText, response.status)
      error.status = response.status
      throw error
    }

    if (!response.ok) {
      const errorText = await response.text()
      const error = this.extractErrorMessage(errorText, response.status)
      // 状态码要带出去：轮询的 404/400 是终态，不能当成网络抖动一直重试。
      error.status = response.status
      throw error
    }

    const contentType = response.headers.get("content-type")
    if (contentType && contentType.includes("application/json")) {
      return await response.json()
    }
    return await response.text()
  },

  // Dashboard
  dashboard: {
    get: () => {
      const qs = new URLSearchParams()
      setViewerTimezone(qs)
      const query = qs.toString()
      return API.request(`/dashboard${query ? "?" + query : ""}`)
    },
  },

  // Current user profile & self-service password
  me: {
    get: () => API.request("/me"),
    changePassword: (data) =>
      API.request("/me/password", { method: "POST", body: data }),
  },

  // Self-service distributed API keys (per-user)
  apiKeys: {
    list: () => API.request("/api-keys"),
    models: () => API.request("/api-keys/models"),
    create: (data) => API.request("/api-keys", { method: "POST", body: data }),
    update: (id, data) =>
      API.request(`/api-keys/${id}`, { method: "PUT", body: data }),
    delete: (id) => API.request(`/api-keys/${id}`, { method: "DELETE" }),
    resetKey: (id) =>
      API.request(`/api-keys/${id}/reset-key`, { method: "POST" }),
    resetTokens: (id) =>
      API.request(`/api-keys/${id}/reset-tokens`, { method: "POST" }),
  },

  // Users (admin only)
  users: {
    list: () => API.request("/users"),
    models: () => API.request("/users/models"),
    create: (data) => API.request("/users", { method: "POST", body: data }),
    update: (id, data) =>
      API.request(`/users/${id}`, { method: "PUT", body: data }),
    delete: (id) => API.request(`/users/${id}`, { method: "DELETE" }),
    resetKey: (id) => API.request(`/users/${id}/reset-key`, { method: "POST" }),
    resetPassword: (id, data) =>
      API.request(`/users/${id}/reset-password`, {
        method: "POST",
        body: data,
      }),
    resetTokens: (id) =>
      API.request(`/users/${id}/reset-tokens`, { method: "POST" }),
  },

  // Accounts
  accounts: {
    list: (options = {}) =>
      API.request(
        options?.includeModels === false ?
          "/accounts?includeModels=0"
        : "/accounts",
      ),
    create: (data) => API.request("/accounts", { method: "POST", body: data }),
    update: (id, data) =>
      API.request(`/accounts/${id}`, { method: "PUT", body: data }),
    delete: (id) => API.request(`/accounts/${id}`, { method: "DELETE" }),
    poll: (deviceCode) =>
      API.request(`/accounts/poll/${deviceCode}`, { method: "POST" }),
    refresh: (id) => API.request(`/accounts/${id}/refresh`, { method: "POST" }),
    activate: (id) =>
      API.request(`/accounts/${id}/activate`, { method: "POST" }),
    getModels: (id) => API.request(`/accounts/${id}/models`),
    updateModel: (id, publicId, data) =>
      API.request(`/accounts/${id}/models/${encodeURIComponent(publicId)}`, {
        method: "PUT",
        body: data,
      }),
    export: async () => {
      const response = await fetch(`${API.baseUrl}/accounts/export`)
      if (response.status === 401 || response.status === 403) {
        globalThis.location.href = "/admin/login"
        throw new Error("Unauthorized")
      }
      if (!response.ok) {
        const errorText = await response.text()
        throw API.extractErrorMessage(errorText, response.status)
      }
      return response
    },
    exportOne: async (id) => {
      const response = await fetch(`${API.baseUrl}/accounts/${id}/export`)
      if (response.status === 401 || response.status === 403) {
        globalThis.location.href = "/admin/login"
        throw new Error("Unauthorized")
      }
      if (!response.ok) {
        const errorText = await response.text()
        throw API.extractErrorMessage(errorText, response.status)
      }
      return response
    },
    import: (data) =>
      API.request("/accounts/import", { method: "POST", body: data }),
    importCpa: (data) =>
      API.request("/accounts/import-cpa", { method: "POST", body: data }),
    /**
     * Upload a LobsterAI client SQLite file and get the credentials it holds.
     * Sent as a raw binary body — the generic `request` helper would JSON-encode
     * it, so this posts the File directly.
     */
    parseLobsteraiDb: async (file) => {
      const response = await fetch(
        `${API.baseUrl}/accounts/parse-lobsterai-db`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: file,
        },
      )
      if (response.status === 401 || response.status === 403) {
        globalThis.location.href = "/admin/login"
        throw new Error("Unauthorized")
      }
      if (!response.ok) {
        const errorText = await response.text()
        throw API.extractErrorMessage(errorText, response.status)
      }
      return response.json()
    },
  },

  providers: {
    list: () =>
      API._cachedGet("providers.list", 300_000, () =>
        API.request("/providers"),
      ),
  },

  providerConnections: {
    list: () => API.request("/provider-connections"),
    get: (id) => API.request(`/provider-connections/${id}`),
    presets: () =>
      API._cachedGet("providerConnections.presets", 300_000, () =>
        API.request("/provider-connections/presets"),
      ),
    fetchModels: (data) =>
      API.request("/provider-connections/fetch-models", {
        method: "POST",
        body: data,
      }),
    create: (data) =>
      API.request("/provider-connections", { method: "POST", body: data }),
    update: (id, data) =>
      API.request(`/provider-connections/${id}`, {
        method: "PUT",
        body: data,
      }),
    delete: (id) =>
      API.request(`/provider-connections/${id}`, { method: "DELETE" }),
    refreshModels: (id) =>
      API.request(`/provider-connections/${id}/refresh-models`, {
        method: "POST",
      }),
    addCredential: (connectionId, data) =>
      API.request(`/provider-connections/${connectionId}/credentials`, {
        method: "POST",
        body: data,
      }),
    updateCredential: (connectionId, credentialId, data) =>
      API.request(
        `/provider-connections/${connectionId}/credentials/${credentialId}`,
        { method: "PUT", body: data },
      ),
    deleteCredential: (connectionId, credentialId) =>
      API.request(
        `/provider-connections/${connectionId}/credentials/${credentialId}`,
        { method: "DELETE" },
      ),
    enableCredential: (connectionId, credentialId) =>
      API.request(
        `/provider-connections/${connectionId}/credentials/${credentialId}/enable`,
        { method: "POST" },
      ),
    disableCredential: (connectionId, credentialId) =>
      API.request(
        `/provider-connections/${connectionId}/credentials/${credentialId}/disable`,
        { method: "POST" },
      ),
    resetCredentialStatus: (connectionId, credentialId) =>
      API.request(
        `/provider-connections/${connectionId}/credentials/${credentialId}/reset-status`,
        { method: "POST" },
      ),
    testConnection: (id, credentialId, modelId) =>
      API.request(`/provider-connections/${id}/test`, {
        method: "POST",
        body: {
          ...(credentialId ? { credentialId } : {}),
          ...(modelId ? { modelId } : {}),
        },
      }),
    export: async () => {
      const response = await fetch(`${API.baseUrl}/provider-connections/export`)
      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        throw new Error(err.error || `HTTP ${response.status}`)
      }
      return response
    },
    exportOne: async (id) => {
      const response = await fetch(
        `${API.baseUrl}/provider-connections/${id}/export`,
      )
      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        throw new Error(err.error || `HTTP ${response.status}`)
      }
      return response
    },
    import: (data) =>
      API.request("/provider-connections/import", {
        method: "POST",
        body: data,
      }),
    addModel: (id, data) =>
      API.request(`/provider-connections/${id}/models`, {
        method: "POST",
        body: data,
      }),
    batchAddModels: (id, models) =>
      API.request(`/provider-connections/${id}/models/batch`, {
        method: "POST",
        body: { models },
      }),
    parseModelsWithAI: (text, connectionId, modelId) =>
      API.request(`/provider-connections/parse-models`, {
        method: "POST",
        body: {
          text,
          ...(connectionId ? { connectionId } : {}),
          ...(modelId ? { modelId } : {}),
        },
      }),
    updateModel: (id, publicId, data) =>
      API.request(
        `/provider-connections/${id}/models/${encodeURIComponent(publicId)}`,
        { method: "PUT", body: data },
      ),
    deleteModel: (id, publicId) =>
      API.request(
        `/provider-connections/${id}/models/${encodeURIComponent(publicId)}`,
        { method: "DELETE" },
      ),
    revealCredential: (id, credId) =>
      API.request(`/provider-connections/${id}/credentials/${credId}/value`),
  },

  modelAliases: {
    list: () => API.request("/model-aliases"),
    create: (data) =>
      API.request("/model-aliases", { method: "POST", body: data }),
    update: (id, data) =>
      API.request(`/model-aliases/${id}`, { method: "PUT", body: data }),
    delete: (id) => API.request(`/model-aliases/${id}`, { method: "DELETE" }),
    resolve: (model) =>
      API.request("/model-aliases/resolve", {
        method: "POST",
        body: { model },
      }),
  },

  // Routing groups
  routingGroups: {
    list: () => API.request("/routing-groups"),
    get: (id) => API.request(`/routing-groups/${encodeURIComponent(id)}`),
    upsert: (group) =>
      API.request("/routing-groups", { method: "POST", body: group }),
    update: (id, group) =>
      API.request(`/routing-groups/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: group,
      }),
    delete: (id) =>
      API.request(`/routing-groups/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    restore: (id) =>
      API.request(`/routing-groups/${encodeURIComponent(id)}/restore`, {
        method: "POST",
      }),
    replace: (groups) =>
      API.request("/routing-groups", { method: "PUT", body: { groups } }),
    references: () => API.request("/routing-groups/references"),
    hidden: () => API.request("/routing-groups/hidden"),
    models: () => API.request("/routing-groups/models"),
    lookup: (model) =>
      API.request(`/routing-groups/lookup?model=${encodeURIComponent(model)}`),
    meta: () =>
      API._cachedGet("routingGroups.meta", 300_000, () =>
        API.request("/routing-groups/meta"),
      ),
  },

  accountFlows: {
    poll: (flowId) =>
      API.request(`/account-flows/${flowId}/poll`, { method: "POST" }),
  },

  // Quota
  quota: {
    get: () => API.request("/quota"),
    refresh: () => API.request("/quota/refresh", { method: "POST" }),
    refreshOne: (id) => API.request(`/quota/${id}/refresh`, { method: "POST" }),
    resetOne: (id) => API.request(`/quota/${id}/reset`, { method: "POST" }),
  },

  // ZCode limited-time plan claiming
  zcode: {
    captcha: () => API.request("/zcode/captcha"),
    installBrowser: () =>
      API.request("/zcode/captcha/install", { method: "POST" }),
    preview: (id) =>
      API.request(`/zcode/claims/${id}/preview`, { method: "POST" }),
    claim: (id, body = {}) =>
      API.request(`/zcode/claims/${id}/claim`, { method: "POST", body }),
  },

  oauth: {
    start: (provider, data = {}) =>
      API.request(`/oauth/${provider}/start`, { method: "POST", body: data }),
    poll: (provider, flowId) =>
      API.request(`/oauth/${provider}/poll/${flowId}`),
    complete: (provider, data) =>
      API.request(`/oauth/${provider}/complete`, {
        method: "POST",
        body: data,
      }),
    cancel: (provider, data) =>
      API.request(`/oauth/${provider}/cancel`, {
        method: "POST",
        body: data,
      }),
  },

  // Built-in web sign-in (scan a vendor QR code with the proxy's browser).
  webLogin: {
    start: (provider, data = {}) =>
      API.request(`/web-login/${provider}/start`, {
        method: "POST",
        body: data,
      }),
    poll: (provider, flowId) =>
      API.request(`/web-login/${provider}/poll/${flowId}`),
    cancel: (provider, data) =>
      API.request(`/web-login/${provider}/cancel`, {
        method: "POST",
        body: data,
      }),
  },

  // Usage Statistics
  usage: {
    summary: (params = {}) => {
      const opts = typeof params === "string" ? { range: params } : params
      const qs = new URLSearchParams()
      if (opts.range) qs.set("range", opts.range)
      if (opts.month) qs.set("month", opts.month)
      if (opts.startDate) qs.set("startDate", opts.startDate)
      if (opts.endDate) qs.set("endDate", opts.endDate)
      // Viewer timezone so day boundaries match the browser's local days
      // even when the server runs in another timezone.
      setViewerTimezone(qs)
      const query = qs.toString()
      return API.request(`/usage/summary${query ? "?" + query : ""}`)
    },
    performance: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.range) qs.set("range", params.range)
      if (params.month) qs.set("month", params.month)
      if (params.startDate) qs.set("startDate", params.startDate)
      if (params.endDate) qs.set("endDate", params.endDate)
      setViewerTimezone(qs)
      const query = qs.toString()
      return API.request(`/usage/performance${query ? "?" + query : ""}`)
    },
    performanceTrend: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.model) qs.set("model", params.model)
      if (params.provider) qs.set("provider", params.provider)
      if (params.range) qs.set("range", params.range)
      if (params.month) qs.set("month", params.month)
      if (params.startDate) qs.set("startDate", params.startDate)
      if (params.endDate) qs.set("endDate", params.endDate)
      if (params.intervalMinutes)
        qs.set("intervalMinutes", params.intervalMinutes)
      setViewerTimezone(qs)
      const query = qs.toString()
      return API.request(`/usage/performance/trend${query ? "?" + query : ""}`)
    },
    getPricing: () => API.request("/usage/pricing"),
    updatePricing: (model, pricing) =>
      API.request(`/usage/pricing/${encodeURIComponent(model)}`, {
        method: "PUT",
        body: pricing,
      }),
    deletePricing: (model) =>
      API.request(`/usage/pricing/${encodeURIComponent(model)}`, {
        method: "DELETE",
      }),
  },

  // Logs
  logs: {
    get: (filters = {}) => {
      const params = new URLSearchParams()
      if (filters.level) params.set("level", filters.level)
      if (filters.search) params.set("search", filters.search)
      if (filters.limit) params.set("limit", filters.limit.toString())
      if (filters.offset !== undefined)
        params.set("offset", filters.offset.toString())
      if (filters.apiKind) params.set("apiKind", filters.apiKind)
      if (filters.outcome) params.set("outcome", filters.outcome)
      if (filters.provider) params.set("provider", filters.provider)
      if (filters.requestId) params.set("requestId", filters.requestId)
      if (filters.modelMismatch !== undefined && filters.modelMismatch !== "")
        params.set("modelMismatch", filters.modelMismatch)
      if (filters.timeFrom) params.set("timeFrom", filters.timeFrom)
      if (filters.timeTo) params.set("timeTo", filters.timeTo)

      const query = params.toString()
      return API.request(`/logs${query ? "?" + query : ""}`)
    },
    getRecent: (limit = 10) => API.request(`/logs?limit=${limit}`),
    /** Bodies are fetched on demand; the log list never carries them. */
    bodies: (requestId) =>
      API.request(`/logs/${encodeURIComponent(requestId)}/bodies`),
    exportLogs: async (filters = {}) => {
      const params = new URLSearchParams()
      if (filters.level) params.set("level", filters.level)
      if (filters.search) params.set("search", filters.search)
      if (filters.apiKind) params.set("apiKind", filters.apiKind)
      if (filters.outcome) params.set("outcome", filters.outcome)
      if (filters.provider) params.set("provider", filters.provider)
      if (filters.requestId) params.set("requestId", filters.requestId)
      if (filters.modelMismatch !== undefined && filters.modelMismatch !== "")
        params.set("modelMismatch", filters.modelMismatch)
      if (filters.timeFrom) params.set("timeFrom", filters.timeFrom)
      if (filters.timeTo) params.set("timeTo", filters.timeTo)
      if (filters.limit) params.set("limit", filters.limit.toString())
      const response = await fetch(
        `${API.baseUrl}/logs/export?${params.toString()}`,
      )
      if (!response.ok) {
        const err = await response.text()
        throw API.extractErrorMessage(err, response.status)
      }
      return response
    },
  },

  // System logs and diagnostics (the 日志与诊断 view's other tabs)
  systemLogs: {
    params(filters = {}) {
      const params = new URLSearchParams()
      for (const key of [
        "level",
        "sub",
        "q",
        "req",
        "conn",
        "connName",
        "job",
        "run",
      ])
        if (filters[key]) params.set(key, filters[key])
      if (filters.before) params.set("before", String(filters.before))
      if (filters.limit) params.set("limit", String(filters.limit))
      return params
    },
    get: (filters = {}) =>
      API.request(`/system-logs?${API.systemLogs.params(filters)}`),
    streamUrl: (filters = {}) =>
      `${API.baseUrl}/system-logs/stream?${API.systemLogs.params(filters)}`,
    exportLogs: async (filters = {}) => {
      const response = await fetch(
        `${API.baseUrl}/system-logs/export?${API.systemLogs.params(filters)}`,
      )
      if (!response.ok)
        throw API.extractErrorMessage(await response.text(), response.status)
      return response
    },
  },
  diagnostics: {
    status: () => API.request("/diagnostics/status"),
    preview: (options) =>
      API.request("/diagnostics/bundle", {
        method: "POST",
        body: { ...options, preview: true },
      }),
    download: async (options) => {
      const response = await fetch(`${API.baseUrl}/diagnostics/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
      })
      if (!response.ok)
        throw API.extractErrorMessage(await response.text(), response.status)
      return response
    },
  },

  // Trace (live request feed for the 请求追踪 view)
  trace: {
    recent: (limit = 60) => API.request(`/trace/recent?limit=${limit}`),
    history: (filters = {}) => {
      const params = new URLSearchParams()
      if (filters.timeFrom !== undefined)
        params.set("timeFrom", filters.timeFrom)
      if (filters.timeTo !== undefined) params.set("timeTo", filters.timeTo)
      return API.request(`/trace/history?${params}`)
    },
    /** Subscribe to the live SSE feed. Returns the EventSource (call .close()). */
    stream: (handlers = {}) => {
      const source = new EventSource(`${API.baseUrl}/trace/stream`)
      if (handlers.onTrace) {
        source.addEventListener("trace", (event) => {
          try {
            handlers.onTrace(JSON.parse(event.data))
          } catch {
            // Ignore malformed frames; the next one will carry the truth.
          }
        })
      }
      if (handlers.onOpen) source.addEventListener("open", handlers.onOpen)
      if (handlers.onError) source.addEventListener("error", handlers.onError)
      return source
    },
  },

  // Guard
  guard: {
    clients: (type = "ip") => API.request(`/guard/clients?type=${type}`),
    principals: (limit = 500) =>
      API.request(`/guard/principals?limit=${limit}`),
    overview: () => API.request("/guard/overview"),
    tempBlocks: () => API.request("/guard/temp-blocks"),
    blockPrincipal: (data) =>
      API.request("/guard/temp-blocks", { method: "POST", body: data }),
    unblockPrincipal: (principal) =>
      API.request("/guard/temp-blocks", {
        method: "DELETE",
        body: { principal },
      }),
    guardConfig: () => API.request("/guard/config"),
    shadowStats: () => API.request("/guard/shadow-stats"),
    updateGuardConfig: (data) =>
      API.request("/guard/config", { method: "PUT", body: data }),
    blacklist: () => API.request("/guard/blacklist"),
    block: (data) =>
      API.request("/guard/blacklist", { method: "POST", body: data }),
    unblock: (data) =>
      API.request("/guard/blacklist", { method: "DELETE", body: data }),
    uaWhitelist: () => API.request("/guard/ua-whitelist"),
    addUaWhitelist: (pattern) =>
      API.request("/guard/ua-whitelist", { method: "POST", body: { pattern } }),
    removeUaWhitelist: (pattern) =>
      API.request("/guard/ua-whitelist", {
        method: "DELETE",
        body: { pattern },
      }),
  },

  // Auth
  auth: {
    check: async () => {
      try {
        return await API.me.get()
      } catch {
        return null
      }
    },
    logout: () => fetch("/admin/logout", { method: "POST" }),
  },
}

// API is already a global variable
