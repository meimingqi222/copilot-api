#!/usr/bin/env node

import { defineCommand } from "citty"
import clipboard from "clipboardy"
import invariant from "tiny-invariant"

import { bunWebsocket } from "~/lib/bun-websocket"
import { flushAllPersistentMaps } from "~/lib/cache/persistent-map"
import { initLogger, logger, setRuntimeLogLevel } from "~/lib/logger"
import {
  getSystemSettings,
  initializeSystemConfig,
  SYSTEM_CONFIG_KEY,
} from "~/lib/system-config"
import { enforceLogStorageLimits } from "~/lib/log-rotation"
import { startMemoryDiagnostics } from "~/lib/memory-diagnostics"
import { loadModelAliases } from "~/lib/model-aliases"
import { startXaiVersionUpdater } from "~/lib/xai-client-version"
import { startAntigravityVersionUpdater } from "~/services/antigravity/version"
import { runRegistry } from "~/services/claude/cli/run-registry"

import { hashAdminPasswordInEnv } from "./lib/admin-password"
import { loadGuard } from "./lib/guard"
import { ensurePaths } from "./lib/paths"
import { acquireServerLock, releaseServerLock } from "./lib/process-lock"
import {
  flushManagedConnectionsOnShutdown,
  initializeManagedConnections,
  initializeProviderConnections,
  listAccountManagedConnections,
  scheduleConnectionModelDiscovery,
} from "./lib/provider-connections"
import { scheduleQuotaRefresh } from "./lib/quota/scheduler"
import { ensureDirectProviderConnections } from "./lib/provider-defaults"
import { initProxyFromEnv } from "./lib/proxy"
import { setAntigravityCallbackBaseUrl } from "./services/antigravity/acp/server-address"
import { runRegistry as antigravityAcpRunRegistry } from "./services/antigravity/acp/run-registry"
import { stopQuickOutpost } from "./services/aws-quick/desktop"
import { closeClaudeCliSignIns } from "./services/claude/cli/sign-in"
import { setClaudeCallbackBaseUrl } from "./services/claude/cli/server-address"
import {
  loadAdminPasswordFromDb,
  saveAdminPasswordToDb,
} from "./lib/request-auth"
import { generateEnvScript } from "./lib/shell"
import { state } from "./lib/state"
import { statsStore } from "./lib/stats-store"
import { globalTimers } from "./lib/timer-registry"
import { flushUserTokens, loadUsers, startUserTokenFlusher } from "./lib/users"
import {
  cacheModels,
  cacheVSCodeVersion,
  scheduleModelsRefresh,
} from "./lib/utils"
import { server } from "./server"
import { listBuiltinProviderModules } from "./services/providers/builtins"
import {
  cancelAllConnectionTokenRefreshes,
  refreshCopilotTokenForConnection,
} from "./services/copilot/token-refresh"
import { cancelAllOAuthRefreshTimers } from "./services/oauth/refresh-scheduler"
import { closeAllWebLoginFlows } from "./services/web-login/flow"
import { startMimoManager, stopMimoManager } from "./services/mimo/manager"
import { initializeProtocolAdapters } from "./services/protocols"

/**
 * Providers `--provider` can preselect at startup.
 *
 * One array drives both the declared type and the runtime validation, so the
 * accepted set and the type can no longer drift the way a hand-written union
 * plus an `if` chain could. Deliberately narrower than `PROVIDER_IDS`: only
 * these three have startup defaults in `state.providerDefaults` (or act as the
 * fallback). Every other provider is added through the admin panel instead.
 */
const BOOTSTRAP_PROVIDERS = ["copilot", "codebuff", "windsurf"] as const

type BootstrapProvider = (typeof BOOTSTRAP_PROVIDERS)[number]

interface RunServerOptions {
  port: number
  verbose: boolean
  bootstrapProvider: BootstrapProvider
  accountType: string
  manual: boolean
  claudeCode: boolean
  showToken: boolean
  proxyEnv: boolean
  apiKey?: string
  adminPassword?: string
  /** quota (default) | fill-first | round-robin | least-used */
  routingStrategy?: string
  /** Stick session → credential for prompt-cache hits (default true). */
  sessionAffinity?: boolean
  /** Affinity stickiness mode: session (default) | turn | auto | off. */
  affinity?: string
  /** Codex-only identity confuse; requires affinity or fill-first. */
  identityConfuse?: boolean
  codebuffBaseUrl?: string
  codebuffAuthToken?: string
  codebuffCliVersion?: string
  codebuffAgentId?: string
  codebuffModel?: string
  codebuffCostMode?: string
  codebuffAllowFallbacks: boolean
  windsurfApiKey?: string
  windsurfBaseUrl?: string
  windsurfModel?: string
}

async function runServer(options: RunServerOptions): Promise<void> {
  // 启动 Antigravity 版本动态追踪（从 Hub manifest 拉取最新版本号）
  startAntigravityVersionUpdater()

  // Handle unhandled promise rejections
  process.on("unhandledRejection", (reason: unknown) => {
    if (
      reason instanceof DOMException
      && reason.name === "AbortError"
      && reason.message === "The connection was closed."
    ) {
      // Client disconnected, normal behavior
      return
    }
    logger.error("Unhandled rejection:", reason)
  })
  // The file sink writes synchronously, so the fatal line and its stack are
  // on disk before the process ends as it would have without a handler.
  process.on("uncaughtException", (error: Error) => {
    logger.fatal("Uncaught exception; exiting:", error)
    process.exit(1)
  })

  if (options.proxyEnv) {
    initProxyFromEnv()
  }

  startXaiVersionUpdater()

  state.accountType = options.accountType
  if (options.accountType !== "individual") {
    logger.info(`Using ${options.accountType} plan GitHub account`)
  }

  state.providerDefaults.codebuff.baseUrl =
    options.codebuffBaseUrl ?? state.providerDefaults.codebuff.baseUrl
  state.providerDefaults.codebuff.authToken = options.codebuffAuthToken
  state.providerDefaults.codebuff.cliVersion =
    options.codebuffCliVersion ?? state.providerDefaults.codebuff.cliVersion
  state.providerDefaults.codebuff.agentId =
    options.codebuffAgentId ?? state.providerDefaults.codebuff.agentId
  state.providerDefaults.codebuff.model =
    options.codebuffModel ?? state.providerDefaults.codebuff.model
  state.providerDefaults.codebuff.costMode =
    options.codebuffCostMode ?? state.providerDefaults.codebuff.costMode
  state.providerDefaults.codebuff.allowFallbacks =
    options.codebuffAllowFallbacks

  state.providerDefaults.windsurf.apiKey = options.windsurfApiKey
  state.providerDefaults.windsurf.baseUrl =
    options.windsurfBaseUrl ?? state.providerDefaults.windsurf.baseUrl
  state.providerDefaults.windsurf.defaultModel =
    options.windsurfModel ?? state.providerDefaults.windsurf.defaultModel

  if (options.bootstrapProvider === "codebuff") {
    logger.info(
      `Using codebuff defaults: ${state.providerDefaults.codebuff.baseUrl}`,
    )
  }
  if (options.bootstrapProvider === "windsurf") {
    logger.info(
      `Using windsurf defaults: ${state.providerDefaults.windsurf.baseUrl}`,
    )
  }

  state.manualApprove = options.manual
  state.showToken = options.showToken
  state.legacyApiKey = options.apiKey
  state.adminPassword = options.adminPassword ?? options.apiKey

  // Same-model pools use quota-aware routing with session affinity by default.
  const strategyRaw = (options.routingStrategy ?? "quota").trim().toLowerCase()
  state.routing.strategy =
    strategyRaw === "round-robin" || strategyRaw === "rr" ? "round-robin"
    : strategyRaw === "quota" ? "quota"
    : strategyRaw === "least-used" || strategyRaw === "leastused" ? "least-used"
    : "fill-first"
  if (options.sessionAffinity !== undefined) {
    state.routing.sessionAffinity = options.sessionAffinity
  }
  if (options.affinity !== undefined) {
    const affinityRaw = options.affinity.trim().toLowerCase()
    state.routing.affinity =
      affinityRaw === "turn" ? "turn"
      : affinityRaw === "auto" ? "auto"
      : affinityRaw === "off" ? "off"
      : "session"
  }
  if (options.identityConfuse !== undefined) {
    state.routing.identityConfuse = options.identityConfuse
  }
  logger.info(
    `Cache routing (L0): strategy=${state.routing.strategy}, session-affinity=${state.routing.sessionAffinity}, affinity=${state.routing.affinity}, ttlMs=${state.routing.sessionAffinityTtlMs}, identity-confuse=${state.routing.identityConfuse} (Codex L1 only)`,
  )

  if (state.legacyApiKey) {
    logger.info("API key protection enabled")
    logger.warn(
      "⚠ Legacy API_KEY mode is deprecated. Use the admin panel to create per-user API keys for better security and auditability.",
    )
  }

  if (state.adminPassword) {
    logger.info("Admin login password is configured")
    const plaintextPassword = state.adminPassword
    await hashAdminPasswordInEnv(plaintextPassword)
    saveAdminPasswordToDb(plaintextPassword)
    logger.info("Admin password synchronized to database")
  } else {
    loadAdminPasswordFromDb()
    if (state.adminPassword) {
      logger.info("Admin login password loaded from database")
    }
  }

  // Scrub sensitive values from process.env to reduce exposure in memory
  for (const key of ["API_KEY", "ADMIN_PASSWORD"]) {
    if (process.env[key]) {
      Reflect.deleteProperty(process.env, key)
    }
  }

  await ensurePaths()
  await acquireServerLock()
  statsStore.init()
  // Load users early so default admin id is ready for ownerUserId backfills
  // when connections, aliases, and routing groups load below.
  await loadUsers()
  startUserTokenFlusher()
  initializeSystemConfig({
    value: statsStore.getConfig(SYSTEM_CONFIG_KEY),
    verbose: options.verbose,
    save: (value) => statsStore.setConfig(SYSTEM_CONFIG_KEY, value),
    onChange: (settings) => {
      setRuntimeLogLevel(settings.logLevel)
      enforceLogStorageLimits()
    },
  })
  initLogger({ verbose: options.verbose })
  setRuntimeLogLevel(getSystemSettings().logLevel)
  startMemoryDiagnostics()
  if (options.verbose) {
    logger.info("Verbose logging enabled")
  }
  await cacheVSCodeVersion()

  // Load account-managed connections from disk (configure via Web UI)
  await initializeManagedConnections()

  await ensureDirectProviderConnections()

  // Load provider connections (generic OpenAI/Anthropic-compatible providers)
  await initializeProviderConnections()
  // Re-run connection-dependent stats migrations now that connections are loaded.
  statsStore.runConnectionMigrations()
  loadModelAliases()
  initializeProtocolAdapters()

  // Refresh Copilot tokens for copilot-native connections
  for (const connection of listAccountManagedConnections()) {
    if (connection.protocol !== "copilot-native") {
      continue
    }

    try {
      await refreshCopilotTokenForConnection(connection)
    } catch (err) {
      logger.debug(
        `Failed to get Copilot token for connection "${connection.name}"`,
        err,
      )
    }
  }

  // Every provider that refreshes tokens on a timer declares the capability on
  // its module; startup walks the registry instead of naming providers here.
  // One provider's failure must not skip the others, so each call is isolated.
  for (const module of listBuiltinProviderModules()) {
    if (!module.scheduleStartupRefresh) continue
    try {
      await module.scheduleStartupRefresh()
    } catch (err) {
      logger.warn(
        `Failed to schedule startup token refresh for "${module.id}":`,
        err,
      )
    }
  }

  // Start background quota refresh
  scheduleQuotaRefresh()

  cacheModels()

  // models.dev 目录要在首次模型刷新前就绪（磁盘缓存是同步加载的，
  // 网络刷新在后台进行）：MiniMax 等 provider 的模型表会从这里取。
  const { initModelsDevPricing } = await import("~/lib/models-dev")
  initModelsDevPricing()

  // Refresh models for all accounts and schedule periodic refresh
  scheduleModelsRefresh()
  scheduleConnectionModelDiscovery()

  // Start background MIMO manager
  startMimoManager()

  if (state.models) {
    logger.info(
      `Available models: \n${state.models.data.map((model) => `- ${model.id}`).join("\n")}`,
    )
  } else {
    logger.warn(
      "No models available — add a GitHub account via Web UI to get started",
    )
  }

  // Load guard blacklist
  await loadGuard()

  const serverUrl = `http://localhost:${options.port}`

  if (options.claudeCode) {
    invariant(
      state.models,
      "No models available. Add a GitHub account via Web UI first, or provide a token via --github-token",
    )

    const selectedModel = await logger.prompt(
      "Select a model to use with Claude Code",
      {
        type: "select",
        options: state.models.data.map((model) => model.id),
      },
    )

    const selectedSmallModel = await logger.prompt(
      "Select a small model to use with Claude Code",
      {
        type: "select",
        options: state.models.data.map((model) => model.id),
      },
    )

    const command = generateEnvScript(
      {
        ANTHROPIC_BASE_URL: serverUrl,
        ANTHROPIC_AUTH_TOKEN: "dummy",
        ANTHROPIC_MODEL: selectedModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: selectedModel,
        ANTHROPIC_SMALL_FAST_MODEL: selectedSmallModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: selectedSmallModel,
        DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      "claude",
    )

    try {
      clipboard.writeSync(command)
      logger.success("Copied Claude Code command to clipboard!")
    } catch {
      logger.warn(
        "Failed to copy to clipboard. Here is the Claude Code command:",
      )
      logger.log(command)
    }
  }

  if (state.legacyApiKey) {
    logger.box(
      `🔐 API key protection is enabled.\nAdmin login: ${serverUrl}/admin/login\nAdmin password source: ADMIN_PASSWORD (or --admin-password). Fallback: API_KEY`,
    )
  } else {
    logger.box(
      `🌐 Admin Dashboard: ${serverUrl}/admin\n(Or add API key to require authentication)`,
    )
  }

  const bunServer = Bun.serve({
    fetch: server.fetch,
    websocket: bunWebsocket,
    port: options.port,
    hostname: process.env.HOST || undefined,
    idleTimeout: 0,
  })

  // The Claude CLI transport's MCP helper calls back into this server; only
  // here is the actually-bound port known (a `--port 0` run picks its own).
  setClaudeCallbackBaseUrl(`http://127.0.0.1:${bunServer.port}`)
  setAntigravityCallbackBaseUrl(`http://127.0.0.1:${bunServer.port}`)

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info("Shutting down...")
    runRegistry.clear()
    antigravityAcpRunRegistry.disposeAll()
    cancelAllConnectionTokenRefreshes()
    cancelAllOAuthRefreshTimers()
    globalTimers.clearAll()
    stopMimoManager()
    stopQuickOutpost()
    try {
      await flushAllPersistentMaps()
      await flushManagedConnectionsOnShutdown()
      await flushUserTokens()
    } catch (error) {
      logger.warn("Failed to flush state on shutdown", {
        error: (error as Error).message,
      })
    }
    try {
      await closeAllWebLoginFlows()
    } catch (error) {
      logger.warn("Failed to close web-login flows on shutdown", {
        error: (error as Error).message,
      })
    }
    try {
      await closeClaudeCliSignIns()
    } catch (error) {
      logger.warn("Failed to close Claude sign-in flows on shutdown", {
        error: (error as Error).message,
      })
    }
    statsStore.close()
    await releaseServerLock()
    await Promise.race([bunServer.stop(), Bun.sleep(5_000)])
    process.exit(0)
  }
  process.on("SIGTERM", () => {
    void shutdown()
  })
  process.on("SIGINT", () => {
    void shutdown()
  })
}

/**
 * Map the `--provider` flag onto a bootstrap provider.
 *
 * An unrecognised value is a hard error. Silently falling back to `copilot`
 * meant `--provider clade` looked like it worked; only `undefined` (flag
 * absent) means "no preselection".
 */
function resolveBootstrapProvider(provider?: string): BootstrapProvider {
  if (provider === undefined) return "copilot"
  if ((BOOTSTRAP_PROVIDERS as ReadonlyArray<string>).includes(provider)) {
    return provider as BootstrapProvider
  }
  logger.error(
    `Unknown --provider "${provider}". Expected one of: ${BOOTSTRAP_PROVIDERS.join(
      ", ",
    )}.`,
  )
  process.exit(1)
}

export const start = defineCommand({
  meta: {
    name: "start",
    description: "Start the Copilot API server",
  },
  args: {
    port: {
      alias: "p",
      type: "string",
      default: "4141",
      description: "Port to listen on",
    },
    verbose: {
      alias: "v",
      type: "boolean",
      default: false,
      description: "Enable verbose logging",
    },
    provider: {
      type: "string",
      default: "copilot",
      description: "Provider to use (copilot, codebuff, windsurf)",
    },
    "account-type": {
      alias: "a",
      type: "string",
      default: "individual",
      description: "Account type to use (individual, business, enterprise)",
    },
    manual: {
      type: "boolean",
      default: false,
      description: "Enable manual request approval",
    },
    "github-token": {
      alias: "g",
      type: "string",
      description: "(deprecated) Use the Web UI to configure accounts",
    },
    "github-tokens": {
      type: "string",
      description: "(deprecated) Use the Web UI to configure accounts",
    },
    "tokens-file": {
      type: "string",
      description: "(deprecated) Use the Web UI to configure accounts",
    },
    "claude-code": {
      alias: "c",
      type: "boolean",
      default: false,
      description:
        "Generate a command to launch Claude Code with Copilot API config",
    },
    "show-token": {
      type: "boolean",
      default: false,
      description: "Show GitHub and Copilot tokens on fetch and refresh",
    },
    "api-key": {
      type: "string",
      description:
        "Require callers to provide this API key via Authorization: Bearer <key>",
    },
    "admin-password": {
      type: "string",
      description:
        "Password for /admin/login (falls back to API key if not set)",
    },
    "proxy-env": {
      type: "boolean",
      default: false,
      description: "Initialize proxy from environment variables",
    },
    "codebuff-base-url": {
      type: "string",
      default: process.env.CODEBUFF_BASE_URL ?? "https://www.codebuff.com",
      description: "Codebuff API base URL",
    },
    "codebuff-auth-token": {
      type: "string",
      default: process.env.CODEBUFF_AUTH_TOKEN,
      description: "Codebuff auth token",
    },
    "codebuff-cli-version": {
      type: "string",
      default: process.env.CODEBUFF_CLI_VERSION ?? "0.0.33",
      description: "Codebuff CLI version for User-Agent",
    },
    "codebuff-agent-id": {
      type: "string",
      default: process.env.CODEBUFF_AGENT_ID ?? "base",
      description: "Codebuff agent ID",
    },
    "codebuff-model": {
      type: "string",
      default: process.env.CODEBUFF_MODEL ?? "z-ai/glm-5.1",
      description: "Codebuff default model",
    },
    "codebuff-cost-mode": {
      type: "string",
      default: process.env.CODEBUFF_COST_MODE ?? "normal",
      description: "Codebuff cost mode",
    },
    "codebuff-allow-fallbacks": {
      type: "boolean",
      default: process.env.CODEBUFF_ALLOW_FALLBACKS !== "false",
      description: "Codebuff provider.allow_fallbacks",
    },
    "windsurf-api-key": {
      type: "string",
      default: process.env.WINDSURF_API_KEY,
      description: "Windsurf API key",
    },
    "windsurf-base-url": {
      type: "string",
      default: process.env.WINDSURF_BASE_URL ?? "https://server.codeium.com",
      description: "Windsurf API base URL",
    },
    "windsurf-model": {
      type: "string",
      default: process.env.WINDSURF_MODEL ?? "swe-1-6-fast",
      description: "Windsurf default model",
    },
    "routing-strategy": {
      type: "string",
      default: process.env.ROUTING_STRATEGY ?? "quota",
      description:
        "Credential selection: quota (default), fill-first, round-robin, or least-used",
    },
    "session-affinity": {
      type: "boolean",
      default: process.env.SESSION_AFFINITY !== "false",
      description:
        "Stick sessions to the same credential for prompt-cache hits (default true)",
    },
    affinity: {
      type: "string",
      default: process.env.AFFINITY ?? "session",
      description:
        "Session affinity mode: session (default) | turn | auto | off",
    },
    "identity-confuse": {
      type: "boolean",
      default: process.env.IDENTITY_CONFUSE === "true",
      description:
        "Codex L1 only: remap prompt_cache_key per account (default false; needs affinity or fill-first)",
    },
  },
  run({ args }) {
    const bootstrapProvider = resolveBootstrapProvider(args.provider)
    return runServer({
      port: Number.parseInt(args.port, 10),
      verbose: args.verbose,
      bootstrapProvider,
      accountType: args["account-type"],
      manual: args.manual,
      claudeCode: args["claude-code"],
      showToken: args["show-token"],
      proxyEnv: args["proxy-env"],
      apiKey: args["api-key"] || process.env.API_KEY,
      adminPassword: args["admin-password"] || process.env.ADMIN_PASSWORD,
      routingStrategy: args["routing-strategy"],
      sessionAffinity: args["session-affinity"],
      affinity: args["affinity"],
      identityConfuse: args["identity-confuse"],
      codebuffBaseUrl: args["codebuff-base-url"],
      codebuffAuthToken: args["codebuff-auth-token"],
      codebuffCliVersion: args["codebuff-cli-version"],
      codebuffAgentId: args["codebuff-agent-id"],
      codebuffModel: args["codebuff-model"],
      codebuffCostMode: args["codebuff-cost-mode"],
      codebuffAllowFallbacks: args["codebuff-allow-fallbacks"],
      windsurfApiKey: args["windsurf-api-key"],
      windsurfBaseUrl: args["windsurf-base-url"],
      windsurfModel: args["windsurf-model"],
    })
  },
})
