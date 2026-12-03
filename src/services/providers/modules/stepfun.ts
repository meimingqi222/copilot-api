import { fetchStepfunQuota } from "~/lib/quota/fetchers/stepfun"
import { refreshProviderQuota } from "~/lib/quota/refresh"
import { getStepfunFallbackModels } from "~/services/providers/model-catalogs/stepfun"
import type { OAuthFetchOptions } from "~/services/oauth/fetch"
import {
  applyFlowSettingsToConnection,
  createOAuthConnection,
  flowFetchOptions,
  type OAuthProviderStrategy,
} from "~/services/oauth/strategy-types"
import {
  applyStepfunOAuthBundle,
  ensureStepfunSession,
  normalizeStepfunRegion,
  resolveStepfunRegion,
  startStepfunLogin,
  stepfunApiBaseUrl,
  stepfunFetchOptions,
  waitForStepfunLogin,
  type StepfunRegion,
} from "~/services/oauth/stepfun"
import { prepareOAuthRefresh } from "~/services/providers/auth-update"
import type { ProviderModule } from "~/services/providers/module"
import { defineOAuthProviderModule } from "~/services/providers/modules/define"
import {
  discoverStepfunModels,
  stepfunNativeAdapter,
} from "~/services/protocols/stepfun-native"

interface StepfunDeviceCode {
  flowId: string
  pollToken: string
  region: StepfunRegion
}

function parseDeviceCode(value: string | undefined): StepfunDeviceCode {
  if (!value) {
    throw new Error("StepCode OAuth flow is missing its login token")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error("StepCode OAuth flow login token is unreadable")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("StepCode OAuth flow login token is invalid")
  }
  const record = parsed as Record<string, unknown>
  const flowId = typeof record.flowId === "string" ? record.flowId : ""
  const pollToken = typeof record.pollToken === "string" ? record.pollToken : ""
  if (!flowId || !pollToken) {
    throw new Error("StepCode OAuth flow login token is incomplete")
  }
  return {
    flowId,
    pollToken,
    region: normalizeStepfunRegion(record.region),
  }
}

const stepfunStrategy: OAuthProviderStrategy = {
  flowType: "device",
  async start({ proxyUrl, region }) {
    const resolved = normalizeStepfunRegion(region)
    const init = await startStepfunLogin(
      resolved,
      proxyUrl ? { proxyUrl } : undefined,
    )
    const expiresIn = Math.max(
      1,
      Math.floor((init.expiresAtMs - Date.now()) / 1000),
    )
    return {
      verificationUri: init.authorizeUrl,
      // deviceCode 只在内存中传给 exchange，不落盘；把 flow_id 和一次性
      // pollToken 一起带过去，交换时才能继续轮询。
      deviceCode: JSON.stringify({
        flowId: init.flowId,
        pollToken: init.pollToken,
        region: resolved,
      } satisfies StepfunDeviceCode),
      interval: init.pollIntervalSec,
      deviceExpiresIn: expiresIn,
      responseExpiresIn: expiresIn,
    }
  },
  async exchange({ flow, signal }) {
    const device = parseDeviceCode(flow.deviceCode)
    const region = normalizeStepfunRegion(flow.region ?? device.region)
    const options: OAuthFetchOptions = {
      ...flowFetchOptions(flow),
      ...(signal ? { signal } : {}),
    }
    const bundle = await waitForStepfunLogin(
      {
        region,
        flowId: device.flowId,
        pollToken: device.pollToken,
        authorizeUrl: flow.verificationUri ?? "",
        pollIntervalSec: flow.interval ?? 5,
        expiresAtMs: Date.now() + (flow.deviceExpiresIn ?? 600) * 1000,
      },
      options,
    )
    const connection = createOAuthConnection("stepfun", flow.label)
    applyFlowSettingsToConnection(connection, flow)
    applyStepfunOAuthBundle(connection, bundle)
    return connection
  },
}

const refreshAuth = prepareOAuthRefresh(async () => {
  // Step Plan 的 API key 不轮换；网页会话在 quota / claim 前按需续期。
})

export function getStepfunModule(): ProviderModule {
  const base = defineOAuthProviderModule({
    id: "stepfun",
    quota: { source: "poll" },
    adapter: stepfunNativeAdapter,
    oauth: stepfunStrategy,
    refreshAuth,
    fetchQuota: fetchStepfunQuota,
    discoverModels: discoverStepfunModels,
    fallbackModels: () => getStepfunFallbackModels("cn"),
    afterAuthentication(connection) {
      // 导入的连接可能带着另一个区域的 baseUrl；以签发区域为准。
      connection.baseUrl = stepfunApiBaseUrl(resolveStepfunRegion(connection))
    },
  })
  const createRuntime = base.createRuntime
  return {
    ...base,
    createRuntime: () => {
      const runtime = createRuntime()
      return {
        ...runtime,
        refreshModels: discoverStepfunModels,
        getFallbackModels: (connection) =>
          getStepfunFallbackModels(resolveStepfunRegion(connection)),
        refreshQuota: (connection, signal, options) =>
          refreshProviderQuota(connection, fetchStepfunQuota, signal, {
            ...options,
            async prepare(current, abort) {
              abort?.throwIfAborted()
              // 会话续期会改 credential.context，必须在取数前完成；
              // refreshProviderQuota 会在 prepare 后重新校验身份。
              await ensureStepfunSession(
                current,
                stepfunFetchOptions(current, abort),
              )
              abort?.throwIfAborted()
            },
          }),
      }
    },
  }
}
