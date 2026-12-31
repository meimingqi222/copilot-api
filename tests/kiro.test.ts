import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Database } from "bun:sqlite"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import {
  __resetProviderConnectionsForTest,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { fetchKiroQuota } from "~/lib/quota/fetchers/kiro"
import { getOAuthStrategy } from "~/services/oauth/provider-strategies"
import { createOAuthConnection } from "~/services/oauth/strategy-types"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import {
  getBuiltinProviderModule,
  listBuiltinProviderModules,
} from "~/services/providers/builtins"
import { kiroCallbackConfig } from "~/services/providers/callbacks/kiro"
import { getKiroFallbackModels } from "~/services/providers/model-catalogs/kiro"
import { kiroNativeAdapter } from "~/services/protocols/kiro-native"
import type { AnthropicMessagesPayload } from "~/services/protocols/types"
import {
  advanceKiroOAuth,
  applyKiroStoredCredential,
  cliDbPath,
  createKiroOAuthStart,
  entryOfKiroSignIn,
  exchangeKiroOAuth,
  ideDir,
  importKiroSignIn,
  importLocalKiroSignIn,
  KIRO_EXPIRED,
  KIRO_EXPIRED_CLI,
  kiroCredentialsInput,
  kiroExecutable,
  kiroIdentityFromConnection,
  kiroOAuthStrategy,
  kiroRefreshAuth,
  kiroStoredFromConnection,
  parseKiroImportTexts,
  readKiroCliAuth,
  readKiroIdeAuth,
  refreshKiroStoredCredential,
  saveBackKiroCredential,
  whoIsKiro,
  type ImportedKiroSignIn,
  type KiroIdentityFields,
  type KiroImportEntry,
  type KiroOAuthStart,
} from "~/services/kiro/auth"
import {
  kiroAuthTwoRegions,
  kiroRegionProfiles,
  kiroRegionRefused,
  markKiroRegionOverage,
  markKiroRegionRefused,
  markKiroRegionSpent,
  resetKiroRegionStatesForTest,
  resolveKiroAuth,
  type ResolveKiroAuthOptions,
} from "~/services/kiro/account"
import {
  KIRO_AUTH_SERVICE,
  KIRO_AWS_REGION,
  KIRO_BUDGETS,
  KIRO_BUILDER_ID_PROFILE,
  KIRO_BUILDER_ID_START,
  KIRO_CALLBACK_PORTS,
  KIRO_CALLBACK_PORT,
  KIRO_CHAT_TIMEOUT,
  KIRO_CREDIT_REGIONS,
  KIRO_EARLY_MS,
  KIRO_GAP_MS,
  KIRO_IDE_APP,
  KIRO_IDE_KAS,
  KIRO_IDE_NODE,
  KIRO_IDE_SDK_UA,
  KIRO_IDE_VERSION,
  KIRO_KEY_REGIONS,
  KIRO_LEAD_MS,
  KIRO_MACHINE_ID,
  KIRO_PACE,
  KIRO_PORTAL,
  KIRO_PROBE_MS,
  KIRO_REFUSED_MS,
  KIRO_SCOPES,
  KIRO_SPENT_MS,
  KIRO_STATUS_TEXT,
  KIRO_THINKING_LEVELS,
  KIRO_TOO_LONG,
  KIRO_TRIES,
  KIRO_UA_DESKTOP,
  KIRO_USER_RATE,
  KIRO_USER_RATE_WAIT,
  kiroArnOf,
  kiroBareEmail,
  kiroFirstProfile,
  kiroHostRegion,
  kiroIsBuilderId,
  kiroIsThinksModel,
  kiroIdeApp,
  kiroIdeSdkUa,
  kiroMachineId,
  kiroManagementUrl,
  kiroNameOf,
  kiroOidcUrl,
  kiroPlanName,
  kiroRefreshUrl,
  kiroRegionOf,
  kiroRuntimeUrl,
  kiroSameProfiles,
  kiroTokenType,
  kiroTwoRegions,
  kiroUidOf,
} from "~/services/kiro/constants"
import {
  kiroErrorResponse,
  kiroErrorType,
  kiroFailedBefore,
  kiroFailure,
  kiroRequestId,
  kiroSaidWait,
  kiroTooLongSaid,
  kiroUsedUpSaid,
  kiroUserRate,
  kiroWaitOf,
  type KiroFailure,
} from "~/services/kiro/errors"
import {
  KiroError,
  kiroAuthHeaders,
  kiroControlCall,
  kiroFetch,
  kiroKeyProfile,
  kiroManagementCall,
  kiroProfileOf,
  kiroProfilesOf,
  kiroUsageLimits,
} from "~/services/kiro/http"
import {
  discoverKiroModels,
  kiroNativeSettingsFor,
  kiroRateOf,
  kiroThinkingBudgetFor,
  listKiroModels,
  loadKiroModelCatalog,
  resetKiroModelCachesForTest,
} from "~/services/kiro/models"
import {
  KIRO_NO_RESULT,
  KIRO_PROCEED,
  KIRO_RESULT_LIMIT,
  KIRO_SYSTEM_ACK,
  KIRO_UNDERSTOOD,
  buildKiroBody,
  buildKiroRequest,
  kiroConversationId,
  kiroPromptTokens,
  kiroReasoningScope,
  kiroResponsesBody,
  kiroSent,
  kiroSessionOf,
  kiroThinkingBudget,
  kiroToolId,
  kiroToolName,
  kiroToolNames,
  sealKiroReasoning,
  unsealKiroReasoning,
  type KiroConversationState,
  type KiroRequestInput,
  type KiroRequestOutput,
} from "~/services/kiro/request"
import {
  kiroSearchAnswer,
  kiroWebSearch,
  type KiroSearchFailure,
  type KiroSearchResult,
} from "~/services/kiro/search"
import {
  KIRO_SEARCH_NAME,
  KIRO_SEARCH_PURPOSE,
  KIRO_SEARCH_QUERY,
  KIRO_SEARCH_SPEC,
  KIRO_SEARCH_TYPE,
  KIRO_SEARCH_USES,
  hostedSearch,
  inKiroDomain,
  keepKiroSearched,
  kiroSearchedResultText,
  kiroSearchedText,
  kiroSearchFailedText,
  kiroSecretless,
  resetKiroSearchCacheForTest,
  type KiroHostedSearchResult,
} from "~/services/kiro/search-spec"
import {
  KiroThinkParser,
  collectKiroMessage,
  kiroAnthropicUsage,
  kiroCrMessages,
  kiroEvents,
  kiroGarMessages,
  openKiroReplyStream,
  type KiroEventsParams,
  type KiroSseFrame,
} from "~/services/kiro/stream"
import {
  KIRO_CREATE_RESPONSE,
  kiroCreateResponseFor,
  kiroCrReason,
  kiroCrRefusal,
  kiroPaced,
  kiroReadFeatures,
  kiroSdkHeaders,
  kiroSendKiro,
  kiroSleep,
  kiroWaitTurn,
  resetKiroFeatureCacheForTest,
  resetKiroPacingForTest,
  type KiroPacedResult,
  type KiroSendParams,
} from "~/services/kiro/transport"
import {
  kiroRegionsUsage,
  kiroUsageOf,
  readKiroUsage,
  type KiroRegionRead,
  type KiroRegionsUsage,
  type KiroRegionStateSummary,
  type KiroUsageRead,
} from "~/services/kiro/usage"
import type {
  KiroAuthContext,
  KiroStoredCredential,
} from "~/services/kiro/types"

const originalFetch = globalThis.fetch
const originalHome = process.env.HOME
const originalAppData = process.env.APPDATA
// Tests send back-to-back requests; per-account pacing is covered separately.
process.env.KIRO_MIN_INTERVAL_MS = "0"

afterEach(() => {
  globalThis.fetch = originalFetch
  process.env.HOME = originalHome
  if (originalAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = originalAppData
  __resetProviderConnectionsForTest()
  resetKiroRegionStatesForTest()
  resetKiroModelCachesForTest()
  resetKiroFeatureCacheForTest()
  resetKiroSearchCacheForTest()
  resetKiroPacingForTest()
})

function readLocalKiroRow(db: Database, key: string): unknown {
  const statement = db.prepare("SELECT value FROM auth_kv WHERE key = ?")
  try {
    return statement.get(key)
  } finally {
    statement.finalize()
  }
}

function executeLocalKiroSql(db: Database, sql: string, key?: string): void {
  const statement = db.prepare(sql)
  try {
    if (key === undefined) statement.run()
    else statement.run(key)
  } finally {
    statement.finalize()
  }
}

const MODEL = "claude-sonnet-4.5"
const PROFILE = "arn:aws:codewhisperer:us-east-1:111111111111:profile/TEST"
const EU_PROFILE = "arn:aws:codewhisperer:eu-central-1:111111111111:profile/EU"
const EPH = { type: "ephemeral" } as const
const POINT = { type: "default" } as const

function frame(headers: Record<string, string>, payload: unknown): Uint8Array {
  const enc = new TextEncoder()
  const hs: Array<Uint8Array> = []
  for (const [k, v] of Object.entries(headers)) {
    const name = enc.encode(k)
    const val = enc.encode(v)
    const h = new Uint8Array(1 + name.length + 1 + 2 + val.length)
    h[0] = name.length
    h.set(name, 1)
    h[1 + name.length] = 7
    new DataView(h.buffer).setUint16(2 + name.length, val.length)
    h.set(val, 4 + name.length)
    hs.push(h)
  }
  const hlen = hs.reduce((n, h) => n + h.length, 0)
  const body = enc.encode(JSON.stringify(payload))
  const total = 12 + hlen + body.length + 4
  const out = new Uint8Array(total)
  const v = new DataView(out.buffer)
  v.setUint32(0, total)
  v.setUint32(4, hlen)
  let i = 12
  for (const h of hs) {
    out.set(h, i)
    i += h.length
  }
  out.set(body, i)
  return out
}

const ev = (type: string, payload: unknown): Uint8Array =>
  frame({ ":message-type": "event", ":event-type": type }, payload)

const exceptionFrame = (type: string, message: string): Uint8Array =>
  frame({ ":message-type": "exception", ":exception-type": type }, { message })

const streamOf = (
  ...frames: Array<Uint8Array | Array<Uint8Array>>
): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      for (const f of frames.flat()) c.enqueue(f)
      c.close()
    },
  })

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const sseResponse = (...events: Array<Record<string, unknown>>): Response =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
      + "data: [DONE]\n\n",
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  )

async function collect<T>(items: AsyncIterable<T>): Promise<Array<T>> {
  const out: Array<T> = []
  for await (const item of items) out.push(item)
  return out
}

function stateOf(
  req: KiroRequestInput,
  options: {
    model?: string
    profile?: string
    budget?: number
    conversation?: string
    scope?: string
  } = {},
): KiroConversationState {
  return buildKiroRequest({
    req,
    model: options.model ?? MODEL,
    profile: options.profile ?? "",
    budget: options.budget ?? 0,
    conversation: options.conversation ?? "",
    scope: options.scope ?? "scope",
  }).conversationState
}

function kiroConnection(
  stored: Partial<KiroStoredCredential> = {},
  overrides: Partial<ProviderConnection> = {},
): ProviderConnection {
  const now = Date.now()
  const credential: ApiCredential = {
    id: "cred-kiro",
    authMode: "header",
    value: stored.access ?? "access-token",
    enabled: true,
    status: "ready",
    context: {
      method: stored.method ?? "social",
      loginProvider: stored.loginProvider ?? "Google",
      region: stored.region ?? "us-east-1",
      profileArn: stored.profile ?? PROFILE,
      profileArnUsEast1: stored.profiles?.["us-east-1"] ?? PROFILE,
      profileArnEuCentral1: stored.profiles?.["eu-central-1"] ?? "",
      clientId: stored.clientId ?? "",
      clientSecret: stored.clientSecret ?? "",
      tokenURL: stored.tokenURL ?? "",
      scope: stored.scope ?? "",
      refreshToken: stored.refresh ?? "refresh-token",
      expiresAt: stored.expires ?? now + 3600_000,
      oauthAccountId: "me@example.com (Google)",
      email: "me@example.com (Google)",
    },
    createdAt: now,
    updatedAt: now,
  }
  return {
    id: "kiro-test",
    name: "Kiro",
    protocol: "kiro-native",
    baseUrl: "",
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [credential],
    models: [],
    metadata: { provider: "kiro" },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

const authContext = (
  overrides: Partial<KiroAuthContext> = {},
): KiroAuthContext => ({
  token: "t",
  tokenType: "",
  idc: false,
  profile: PROFILE,
  region: "us-east-1",
  ...overrides,
})

const storedCredential = (
  overrides: Partial<KiroStoredCredential> = {},
): KiroStoredCredential => ({
  access: "access",
  refresh: "refresh",
  expires: Date.now() + 3600_000,
  method: "social",
  loginProvider: "Google",
  region: "us-east-1",
  profile: PROFILE,
  clientId: "",
  clientSecret: "",
  tokenURL: "",
  scope: "",
  builderID: false,
  ...overrides,
})

describe("Kiro provider wiring", () => {
  test("module, strategy, callback, descriptor and fallback models are registered", () => {
    const module = getBuiltinProviderModule("kiro")
    expect(module).toBeDefined()
    expect(module!.descriptor.id).toBe("kiro")
    expect(module!.descriptor.name).toBe("Kiro")
    expect(module!.adapter.protocol).toBe("kiro-native")
    expect(module!.quota?.source).toBe("poll")
    expect(module!.descriptor.features).toContain("native_messages")
    expect(getOAuthStrategy("kiro")).toBe(kiroOAuthStrategy)
    expect(getOAuthStrategy("kiro")?.flowType).toBe("paste")
    expect(listBuiltinProviderModules().some((m) => m.id === "kiro")).toBe(true)
    expect(kiroNativeAdapter.protocol).toBe("kiro-native")
    expect(kiroNativeAdapter.translation).toEqual({
      promptsForJsonObject: true,
      rejectsHistoricalReasoning: true,
      preservesReasoningEffort: true,
    })
    expect(getKiroFallbackModels()).toEqual([
      {
        publicId: "auto",
        upstreamId: "auto",
        name: "Auto",
        vendor: "kiro",
        endpoints: ["messages"],
        enabled: true,
        pickerEnabled: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        metadata: { reasoning: true },
      },
    ])
  })

  test("callback config packs the pasted query into code and rejects empty callbacks", () => {
    expect(kiroCallbackConfig.port).toBe(KIRO_CALLBACK_PORT)
    expect(kiroCallbackConfig.hostname).toBe("127.0.0.1")
    expect(kiroCallbackConfig.callbackPath).toBe("/oauth/callback")
    const params = new URLSearchParams({
      code: "the-code",
      state: "the-state",
      login_option: "builderid",
      issuer_url: "https://view.awsapps.com/start",
      idc_region: "us-east-1",
      error: "",
      error_description: "",
    })
    const parsed = kiroCallbackConfig.parseQuery?.(params)
    expect(parsed?.state).toBe("the-state")
    expect(JSON.parse(parsed!.code)).toEqual({
      code: "the-code",
      state: "the-state",
      loginOption: "builderid",
      issuerUrl: "https://view.awsapps.com/start",
      idcRegion: "us-east-1",
      error: "",
      errorDescription: "",
    })
    expect(
      kiroCallbackConfig.parseQuery?.(new URLSearchParams()),
    ).toBeUndefined()
    expect(
      kiroCallbackConfig.parseQuery?.(
        new URLSearchParams({ error: "access_denied", state: "s" }),
      ),
    ).toMatchObject({ state: "s" })
  })

  test("Kiro constants keep the IDE identity and region validation", () => {
    expect(KIRO_PORTAL).toBe("https://app.kiro.dev")
    expect(KIRO_AUTH_SERVICE).toBe(
      "https://prod.us-east-1.auth.desktop.kiro.dev",
    )
    expect(KIRO_CALLBACK_PORTS).toContain(KIRO_CALLBACK_PORT)
    expect(KIRO_SCOPES).toContain("codewhisperer:conversations")
    expect(KIRO_CREDIT_REGIONS).toEqual(["us-east-1", "eu-central-1"])
    expect(KIRO_KEY_REGIONS).toEqual(["us-east-1", "eu-central-1"])
    expect(KIRO_EARLY_MS).toBe(2 * 60_000)
    expect(KIRO_LEAD_MS).toBe(10 * 60_000)
    expect(KIRO_PROBE_MS).toBe(10 * 60_000)
    expect(KIRO_SPENT_MS).toBe(60 * 60_000)
    expect(KIRO_REFUSED_MS).toBe(60 * 60_000)
    expect(KIRO_TRIES).toBe(3)
    expect(KIRO_PACE.base).toBe(1000)
    expect(KIRO_THINKING_LEVELS).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
    expect(KIRO_BUDGETS.xhigh).toBe(50_000)
    expect(KIRO_STATUS_TEXT[429]).toBe("Too Many Requests")
    expect(KIRO_MACHINE_ID).toMatch(/^[0-9a-f]{64}$/)
    expect(KIRO_IDE_VERSION).toBe("1.4.121")
    expect(KIRO_IDE_KAS).toBe("0.66.89")
    expect(KIRO_IDE_NODE).toBe("24.22.1")
    expect(KIRO_IDE_APP).toContain(KIRO_IDE_VERSION)
    expect(KIRO_IDE_SDK_UA).toContain("api/kiroruntime#1.0.0")
    const accountMachine = kiroMachineId("conn-a")
    expect(accountMachine).toMatch(/^[0-9a-f]{64}$/)
    expect(accountMachine).not.toBe(KIRO_MACHINE_ID)
    expect(kiroMachineId("conn-a")).toBe(accountMachine)
    expect(kiroMachineId("conn-b")).not.toBe(accountMachine)
    expect(kiroIdeApp(accountMachine)).toContain(accountMachine)
    expect(kiroIdeSdkUa(accountMachine)).toContain(kiroIdeApp(accountMachine))
    expect(KIRO_GAP_MS).toBe(1000)
    expect(KIRO_CHAT_TIMEOUT).toBe(120_000)
    expect(KIRO_UA_DESKTOP).toBe("Kiro-Desktop/0.2.13 (darwin; arm64)")
    expect(KIRO_AWS_REGION.test("us-east-1")).toBe(true)
    expect(KIRO_AWS_REGION.test("eu-central-1")).toBe(true)
    expect(KIRO_AWS_REGION.test("evil.example.com")).toBe(false)
    expect(kiroHostRegion("eu-central-1")).toBe("eu-central-1")
    expect(() => kiroHostRegion("evil/../x")).toThrow("isn't an AWS region")
    expect(kiroOidcUrl("eu-central-1")).toBe(
      "https://oidc.eu-central-1.amazonaws.com",
    )
    expect(kiroRuntimeUrl("us-east-1")).toBe(
      "https://runtime.us-east-1.kiro.dev",
    )
    expect(kiroManagementUrl("us-east-1")).toBe(
      "https://management.us-east-1.kiro.dev",
    )
    expect(kiroRefreshUrl("us-east-1")).toBe(
      "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken",
    )
    expect(KIRO_BUILDER_ID_START).toBe("https://view.awsapps.com/start")
    expect(KIRO_BUILDER_ID_PROFILE).toContain(":profile/")
  })

  test("identity helpers name accounts, regions, ARNs and token types", () => {
    expect(kiroIsBuilderId("BuilderId")).toBe(true)
    expect(kiroIsBuilderId("google")).toBe(false)
    expect(kiroTwoRegions("idc", false)).toBe(true)
    expect(kiroTwoRegions("idc", true)).toBe(false)
    expect(kiroTwoRegions("social", false)).toBe(false)
    expect(kiroUidOf(" Google ")).toBe("google")
    expect(kiroNameOf("me@example.com", "google")).toBe(
      "me@example.com (Google)",
    )
    expect(kiroNameOf("me@example.com", "builderid")).toBe(
      "me@example.com (Builder ID)",
    )
    expect(kiroNameOf("me@example.com", "enterprise")).toBe(
      "me@example.com (IAM Identity Center)",
    )
    expect(kiroNameOf("me@example.com", "unknown")).toBe("me@example.com")
    expect(kiroBareEmail("me@example.com")).toBe(true)
    expect(kiroBareEmail("me@example.com (Google)")).toBe(false)
    expect(kiroArnOf(PROFILE)).toBe(PROFILE)
    expect(kiroArnOf("not-an-arn")).toBe("")
    expect(kiroRegionOf(PROFILE, "us-east-1")).toBe("us-east-1")
    expect(kiroRegionOf(EU_PROFILE, "us-east-1")).toBe("eu-central-1")
    expect(kiroRegionOf("", "eu-west-1")).toBe("eu-central-1")
    expect(kiroRegionOf("", "us-east-1")).toBe("us-east-1")
    expect(kiroTokenType("apikey")).toBe("API_KEY")
    expect(kiroTokenType("external-idp")).toBe("EXTERNAL_IDP")
    expect(kiroTokenType("machine-token")).toBe("KIRO_MACHINE_TOKEN")
    expect(kiroTokenType("social")).toBe("")
    expect(kiroPlanName("KIRO FREE")).toBe("Kiro Free")
    expect(kiroPlanName("KIRO PRO+")).toBe("Kiro Pro+")
    expect(kiroFirstProfile({ "eu-central-1": EU_PROFILE })).toBe(EU_PROFILE)
    expect(kiroFirstProfile({ "us-east-1": PROFILE })).toBe(PROFILE)
    expect(kiroFirstProfile(undefined)).toBe("")
    expect(
      kiroSameProfiles({ "us-east-1": PROFILE }, { "us-east-1": PROFILE }),
    ).toBe(true)
    expect(kiroSameProfiles({ "us-east-1": PROFILE }, {})).toBe(false)
    expect(kiroIsThinksModel("claude-opus-5.5")).toBe(true)
    expect(kiroIsThinksModel("auto")).toBe(true)
    expect(kiroIsThinksModel("deepseek-3.2")).toBe(false)
  })
})

describe("Kiro request builder", () => {
  test("instructions become their own acknowledged turn and the billing line is stripped", () => {
    const SYSTEM = [
      {
        type: "text",
        text: "x-anthropic-billing-header: cc_version=2.1.327.07e; cc_entrypoint=cli; cch=272b3;",
      },
      {
        type: "text",
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
      },
      {
        type: "text",
        text: "\nYou are an interactive agent that helps users with software engineering tasks.",
      },
    ]
    const one = stateOf({
      model: MODEL,
      system: SYSTEM,
      messages: [{ role: "user", content: "What is 2+2?" }],
    })
    expect(one.history).toEqual([
      {
        userInputMessage: {
          content:
            "You are Claude Code, Anthropic's official CLI for Claude.\n\n\nYou are an interactive agent that helps users with software engineering tasks.",
          modelId: MODEL,
          origin: "AI_EDITOR",
        },
      },
      { assistantResponseMessage: { content: KIRO_SYSTEM_ACK } },
    ])
    expect(one.currentMessage.userInputMessage.content).toBe("What is 2+2?")
    const second = stateOf({
      model: MODEL,
      system: SYSTEM,
      messages: [
        { role: "user", content: "Summarize this conversation in a title" },
      ],
    })
    expect(second.history).toEqual(one.history)

    for (const system of [undefined, "", [], [SYSTEM[0]]]) {
      const s = stateOf({
        model: MODEL,
        system,
        messages: [{ role: "user", content: "hi" }],
      })
      expect(s.history).toBeUndefined()
      expect(s.currentMessage.userInputMessage.content).toBe("hi")
    }
  })

  test("a thinking budget opens the instructions' turn or becomes one alone", () => {
    const withSystem = stateOf(
      {
        model: MODEL,
        system: "Be brief.",
        messages: [{ role: "user", content: "hi" }],
      },
      { budget: 20_000 },
    )
    expect(withSystem.history?.[0]?.userInputMessage?.content).toBe(
      "<thinking_mode>enabled</thinking_mode><max_thinking_length>20000</max_thinking_length>\nBe brief.",
    )
    const alone = stateOf(
      { model: MODEL, messages: [{ role: "user", content: "hi" }] },
      { budget: 20_000 },
    )
    expect(alone.history).toEqual([
      {
        userInputMessage: {
          content:
            "<thinking_mode>enabled</thinking_mode><max_thinking_length>20000</max_thinking_length>",
          modelId: MODEL,
          origin: "AI_EDITOR",
        },
      },
      { assistantResponseMessage: { content: KIRO_SYSTEM_ACK } },
    ])
  })

  test("the CreateResponse body puts instructions at the head of the first message", () => {
    const built = buildKiroRequest({
      req: {
        model: MODEL,
        system: "Be brief.",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "again" },
        ],
      },
      model: MODEL,
      profile: PROFILE,
      budget: 0,
      conversation: "c1",
      scope: "scope",
    })
    const body = kiroResponsesBody(built)
    expect(body.input).toEqual([
      { role: "user", content: "Be brief.\n\nhi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ])
    expect(body.model).toBe(MODEL)
    expect(body.stream).toBe(true)
    expect(body.origin).toBe("AI_EDITOR")
    expect(body.profileArn).toBe(PROFILE)
    expect(body.metadata).toEqual({
      "kiro:agent_mode": "vibe",
      "kiro:conversation_id": built.conversationState.conversationId,
    })
    const plain = buildKiroRequest({
      req: {
        model: MODEL,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "again" },
        ],
      },
      model: MODEL,
      profile: "",
      budget: 0,
      conversation: "c1",
      scope: "scope",
    })
    expect(kiroResponsesBody(plain).input).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ])
  })

  test("caller prompt-cache marks become cachePoints on the messages they end up in", () => {
    const BASH_SCHEMA = {
      type: "object",
      properties: { command: { type: "string" } },
    }
    const claudeCode: KiroRequestInput = {
      model: MODEL,
      system: [
        {
          type: "text",
          text: "x-anthropic-billing-header: cc_version=2;",
        },
        {
          type: "text",
          text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          cache_control: EPH,
        },
        {
          type: "text",
          text: "You are an agent working with the user …",
          cache_control: EPH,
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nAttribution …</system-reminder>",
            },
            { type: "text", text: "run echo hi" },
          ],
        },
        {
          role: "system",
          content:
            "# Environment\nYou have been invoked in the following environment: …",
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_01",
              name: "Bash",
              input: { command: "sleep 6; echo hi", description: "say hi" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              tool_use_id: "toolu_01",
              type: "tool_result",
              is_error: false,
              content: "hi",
            },
          ],
        },
        {
          role: "system",
          content: [
            {
              type: "text",
              text: "PreToolUse:Bash hook additional context: …",
              cache_control: EPH,
            },
          ],
        },
      ],
      tools: [
        {
          name: "Bash",
          description: "Run a command",
          input_schema: BASH_SCHEMA,
        },
      ],
    }
    const s = stateOf(claudeCode)
    expect(s.history?.[0]?.userInputMessage?.cachePoint).toEqual(POINT)
    expect(s.history?.[1]?.assistantResponseMessage).toEqual({
      content: KIRO_SYSTEM_ACK,
    })
    expect(s.history?.[2]?.userInputMessage?.cachePoint).toBeUndefined()
    expect(s.currentMessage.userInputMessage.cachePoint).toEqual(POINT)
    expect(
      s.currentMessage.userInputMessage.userInputMessageContext?.tools,
    ).toEqual([
      {
        toolSpecification: {
          name: "Bash",
          description: "Run a command",
          inputSchema: { json: BASH_SCHEMA },
        },
      },
    ])
  })

  test("a marked tool is followed by a cachePoint and at most four cachePoints stay", () => {
    const marked = stateOf({
      system: "You are Codex.",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: EPH }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "hello", cache_control: EPH }],
        },
        { role: "user", content: "and now?" },
      ],
      tools: [
        { name: "a", input_schema: { type: "object", properties: {} } },
        {
          name: "b",
          input_schema: { type: "object", properties: {} },
          cache_control: EPH,
        },
      ],
    })
    expect(
      marked.currentMessage.userInputMessage.userInputMessageContext?.tools?.map(
        (tool) => Object.keys(tool)[0],
      ),
    ).toEqual(["toolSpecification", "toolSpecification", "cachePoint"])
    expect(marked.history?.[0]?.userInputMessage?.cachePoint).toBeUndefined()
    expect(
      marked.history?.[1]?.assistantResponseMessage?.cachePoint,
    ).toBeUndefined()
    expect(marked.history?.[2]?.userInputMessage?.cachePoint).toEqual(POINT)
    expect(marked.history?.[3]?.assistantResponseMessage?.cachePoint).toEqual(
      POINT,
    )
    expect(marked.currentMessage.userInputMessage.cachePoint).toBeUndefined()

    const messages: Array<{ role: string; content: unknown }> = []
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: `q${i}`, cache_control: EPH }],
      })
      messages.push({ role: "assistant", content: `a${i}` })
    }
    messages.push({
      role: "user",
      content: [{ type: "text", text: "last", cache_control: EPH }],
    })
    const capped = stateOf({
      messages,
      tools: [
        {
          name: "t",
          input_schema: { type: "object", properties: {} },
          cache_control: EPH,
        },
      ],
    })
    const body = JSON.stringify(capped)
    expect(body.match(/cachePoint/g)?.length).toBe(4)
    expect(capped.currentMessage.userInputMessage.cachePoint).toEqual(POINT)
    expect(
      capped.currentMessage.userInputMessage.userInputMessageContext?.tools?.some(
        (tool) => tool.cachePoint,
      ),
    ).toBe(false)
    expect(
      capped.history
        ?.filter((entry) => entry.userInputMessage?.cachePoint)
        .map((entry) => entry.userInputMessage?.content),
    ).toEqual(["q3", "q4", "q5"])

    const unmarked = stateOf({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo" },
        { role: "user", content: "again" },
      ],
    })
    expect(JSON.stringify(unmarked)).not.toContain("cachePoint")
  })

  test("long tool names are shortened consistently and round-trip through kiroToolNames", () => {
    const LONG =
      "mcp__plugin_cloudflare_cloudflare-docs__search_cloudflare_documentation"
    const LONG2 =
      "mcp__plugin_cloudflare_cloudflare-docs__migrate_pages_to_workers_guide"
    const req: KiroRequestInput = {
      model: "claude-opus-4.5",
      messages: [
        { role: "user", content: "search" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: LONG,
              input: { q: "workers" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "found" },
          ],
        },
      ],
      tools: [
        {
          name: LONG,
          description: "Search Cloudflare docs",
          input_schema: { type: "object", properties: {} },
        },
        {
          name: LONG2,
          description: "Guide",
          input_schema: { type: "object", properties: {} },
        },
        {
          name: "Read",
          description: "read",
          input_schema: { type: "object", properties: {} },
        },
      ],
    }
    const s = stateOf(req)
    const tools =
      s.currentMessage.userInputMessage.userInputMessageContext?.tools ?? []
    const names = tools.map((tool) => tool.toolSpecification?.name ?? "")
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(names[2]).toBe("Read")
    expect(new Set(names).size).toBe(3)
    expect(names[0]).toBe(kiroToolName(LONG))
    expect(
      names[0]!.startsWith("mcp__plugin_cloudflare_cloudflare-docs__"),
    ).toBe(true)
    expect(kiroToolName(LONG)).toBe(kiroToolName(LONG))
    expect(kiroToolName(LONG)).not.toBe(kiroToolName(LONG2))
    expect(kiroToolName("a.b")).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(kiroToolName("Read")).toBe("Read")
    expect(s.history?.[1]?.assistantResponseMessage?.toolUses?.[0]?.name).toBe(
      names[0],
    )
    expect(
      s.currentMessage.userInputMessage.userInputMessageContext
        ?.toolResults?.[0]?.toolUseId,
    ).toBe("toolu_1")
    const mapping = kiroToolNames(req)
    expect(mapping.get(names[0]!)).toBe(LONG)
    expect(mapping.get(names[1]!)).toBe(LONG2)
    expect(mapping.has("Read")).toBe(false)
  })

  test("tool ids keep valid ids and hash others", () => {
    expect(kiroToolId("toolu_1")).toBe("toolu_1")
    expect(kiroToolId("call.view:1-2")).toBe("call.view:1-2")
    const hashed = kiroToolId("bad id/with spaces")
    expect(hashed).toMatch(/^t_[A-Za-z0-9_-]{32}$/)
    expect(kiroToolId("bad id/with spaces")).toBe(hashed)
  })

  test("split assistant tool_use turns merge and unanswered calls get a result", () => {
    const split = (): KiroRequestInput => ({
      messages: [
        { role: "user", content: "read a and b" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_a",
              name: "read",
              input: { path: "a" },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_b",
              name: "read",
              input: { path: "b" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_a", content: "A!" },
            { type: "tool_result", tool_use_id: "toolu_b", content: "B!" },
          ],
        },
      ],
    })
    const s = stateOf(split())
    expect(s.history?.map((entry) => Object.keys(entry)[0])).toEqual([
      "userInputMessage",
      "assistantResponseMessage",
    ])
    expect(
      s.history?.[1]?.assistantResponseMessage?.toolUses?.map(
        (call) => call.toolUseId,
      ),
    ).toEqual(["toolu_a", "toolu_b"])
    expect(
      s.currentMessage.userInputMessage.userInputMessageContext?.toolResults?.map(
        (result) => `${result.toolUseId}=${result.content[0]?.text}`,
      ),
    ).toEqual(["toolu_a=A!", "toolu_b=B!"])
    expect(JSON.stringify(s)).not.toContain(KIRO_NO_RESULT)

    const req = split()
    const content = req.messages![3]!.content as Array<Record<string, unknown>>
    content.shift()
    const missing =
      stateOf(req).currentMessage.userInputMessage.userInputMessageContext
        ?.toolResults
    expect(
      missing?.map(
        (result) => `${result.toolUseId}=${result.content[0]?.text}`,
      ),
    ).toEqual(["toolu_b=B!", `toolu_a=${KIRO_NO_RESULT}`])

    const onlyResult = stateOf({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "done" },
        { role: "user", content: "again" },
      ],
    })
    expect(onlyResult.currentMessage.userInputMessage.content).toBe("again")
    const emptyUser = stateOf({
      messages: [
        { role: "assistant", content: "hello" },
        { role: "user", content: [] },
      ],
    })
    expect(emptyUser.currentMessage.userInputMessage.content).toBe(KIRO_PROCEED)
    expect(KIRO_UNDERSTOOD).toBe("Understood.")
  })

  test("tool schemas gain an object root without mutating the caller request", () => {
    const req: KiroRequestInput = {
      model: "auto",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          name: "echo",
          description: "echo",
          input_schema: {
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
        {
          name: "nullable",
          description: "n",
          input_schema: {
            type: ["object", "null"],
            properties: { x: { type: "string" } },
          },
        },
        { name: "bare", description: "b" },
        {
          name: "kept",
          description: "k",
          input_schema: {
            type: "object",
            additionalProperties: false,
            $defs: { id: { type: "string" } },
            properties: {
              a: { anyOf: [{ type: "string" }, { type: "null" }] },
              b: { oneOf: [{ $ref: "#/$defs/id" }, { type: "integer" }] },
              c: { properties: { d: { type: "string" } } },
              e: { type: "string", nullable: true },
            },
            required: ["a"],
          },
        },
        {
          name: "stringy",
          description: "s",
          input_schema: { type: "string" },
        },
        {
          name: "union",
          description: "u",
          input_schema: {
            anyOf: [
              { properties: { x: { type: "string" } }, required: ["x"] },
              { properties: { y: { type: "number" } } },
            ],
          },
        },
      ],
    }
    const before = structuredClone(req)
    const s = stateOf(req)
    expect(req).toEqual(before)
    const schemas =
      s.currentMessage.userInputMessage.userInputMessageContext?.tools?.map(
        (tool) => tool.toolSpecification?.inputSchema.json,
      )
    expect(schemas).toEqual([
      {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      { type: "object", properties: { x: { type: "string" } } },
      { type: "object", properties: {} },
      {
        type: "object",
        additionalProperties: false,
        $defs: { id: { type: "string" } },
        properties: {
          a: { anyOf: [{ type: "string" }, { type: "null" }] },
          b: { oneOf: [{ $ref: "#/$defs/id" }, { type: "integer" }] },
          c: { properties: { d: { type: "string" } } },
          e: { type: "string", nullable: true },
        },
        required: ["a"],
      },
      { type: "string" },
      {
        type: "object",
        anyOf: [
          { properties: { x: { type: "string" } }, required: ["x"] },
          { properties: { y: { type: "number" } } },
        ],
      },
    ])
  })

  test("tool result images attach to the answering message and keep their order", () => {
    const PNG =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    const JPG =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k="
    const viewImage = (content: unknown): KiroRequestInput => ({
      model: MODEL,
      system: [{ type: "text", text: "You are Codex." }],
      messages: [
        { role: "user", content: "screenshot" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_view1",
              name: "view_image",
              input: { path: "/tmp/icon.png" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_view1",
              content,
              cache_control: EPH,
            },
          ],
        },
      ],
      tools: [
        {
          name: "view_image",
          description: "View a local image",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
    })
    const pngBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG },
    }
    const jpgBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: JPG },
    }
    const only = stateOf(viewImage([pngBlock]))
    const onlyUser = only.currentMessage.userInputMessage
    expect(onlyUser.images).toEqual([{ format: "png", source: { bytes: PNG } }])
    expect(onlyUser.userInputMessageContext?.toolResults).toEqual([
      {
        toolUseId: "call_view1",
        status: "success",
        content: [
          {
            text: "(this tool returned an image, attached to this message)",
          },
        ],
      },
    ])
    const both = stateOf(
      viewImage([
        { type: "text", text: "Screenshot of Finder" },
        pngBlock,
        jpgBlock,
      ]),
    )
    const bothUser = both.currentMessage.userInputMessage
    expect(bothUser.userInputMessageContext?.toolResults?.[0]?.content).toEqual(
      [
        {
          text: "Screenshot of Finder\n\n(this tool returned 2 images, attached to this message)",
        },
      ],
    )
    expect(bothUser.images?.map((image) => image.format)).toEqual([
      "png",
      "jpeg",
    ])
    const urlOnly = stateOf(
      viewImage([
        {
          type: "image",
          source: { type: "url", url: "https://example.invalid/a.png" },
        },
      ]),
    )
    expect(urlOnly.currentMessage.userInputMessage.images).toBeUndefined()
    expect(
      urlOnly.currentMessage.userInputMessage.userInputMessageContext
        ?.toolResults?.[0]?.content,
    ).toEqual([{ text: "(no output)" }])
    const longText = stateOf(viewImage("x".repeat(KIRO_RESULT_LIMIT + 10)))
    expect(
      longText.currentMessage.userInputMessage.userInputMessageContext?.toolResults?.[0]?.content[0]?.text.endsWith(
        "\n… (cut)",
      ),
    ).toBe(true)
    // an image older than the latest one is replaced by a note
    const older = stateOf({
      messages: [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "read",
              input: {},
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [pngBlock] },
          ],
        },
        { role: "assistant", content: "seen" },
        {
          role: "user",
          content: [{ type: "image", source: pngBlock.source }],
        },
      ],
    })
    const oldResult = older.history?.find(
      (entry) => entry.userInputMessage?.userInputMessageContext,
    )?.userInputMessage?.userInputMessageContext?.toolResults?.[0]
    expect(oldResult?.content[0]?.text).toContain(
      "no longer attached; call the tool again to see it",
    )
  })

  test("structured output schemas are appended to the system prompt", () => {
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    }
    const told =
      "Respond with a single JSON value and nothing else, matching this JSON schema:\n"
      + JSON.stringify(schema)
      + "."
    const first = (req: KiroRequestInput, budget = 0) => {
      const s = stateOf(req, { budget })
      expect(s.history?.[1]?.assistantResponseMessage?.content).toBe(
        KIRO_SYSTEM_ACK,
      )
      expect(s.currentMessage.userInputMessage.content).toBe("hi")
      return s.history?.[0]?.userInputMessage?.content
    }
    expect(
      first({
        system: "Be brief.",
        messages: [{ role: "user", content: "hi" }],
        output_config: { format: { type: "json_schema", schema } },
      }),
    ).toBe("Be brief.\n\n" + told)
    expect(
      first({
        messages: [{ role: "user", content: "hi" }],
        output_config: {
          effort: "high",
          format: { type: "json_schema", schema },
        },
      }),
    ).toBe(told)
    expect(
      first(
        {
          messages: [{ role: "user", content: "hi" }],
          output_config: {
            effort: "high",
            format: { type: "json_schema", schema },
          },
        },
        30_000,
      ),
    ).toBe(
      "<thinking_mode>enabled</thinking_mode><max_thinking_length>30000</max_thinking_length>\n"
        + told,
    )
    expect(
      first({
        system: [{ type: "text", text: "Be brief." }],
        messages: [{ role: "user", content: "hi" }],
        output_format: { type: "json_schema", schema },
      }),
    ).toBe("Be brief.\n\n" + told)
    for (const extra of [
      {},
      { output_config: { effort: "low" } },
      { output_config: { format: { type: "json_schema" } } },
      { output_config: { format: { type: "text" } } },
    ]) {
      expect(
        first({
          system: "Be brief.",
          messages: [{ role: "user", content: "hi" }],
          ...extra,
        }),
      ).toBe("Be brief.")
    }
  })

  test("reasoning signatures seal, unseal and replay only in their own scope", () => {
    const scope = "scope-a"
    const sealed = sealKiroReasoning(
      { reasoningText: { text: "why", signature: "sig" } },
      scope,
    )
    expect(sealed.startsWith(`kiro:${scope}:`)).toBe(true)
    expect(unsealKiroReasoning(sealed, scope)).toEqual({
      reasoningText: { text: "why", signature: "sig" },
    })
    expect(unsealKiroReasoning(sealed, "other")).toBeUndefined()
    expect(unsealKiroReasoning("not-sealed", scope)).toBeUndefined()
    expect(
      unsealKiroReasoning(
        sealKiroReasoning({ redactedContent: "r" }, scope),
        scope,
      ),
    ).toEqual({ redactedContent: "r" })
    expect(
      unsealKiroReasoning(
        sealKiroReasoning(
          { reasoningText: { text: "t", signature: "" } },
          scope,
        ),
        scope,
      ),
    ).toBeUndefined()

    const request = (signature: string): KiroRequestInput => ({
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "why", signature },
            { type: "text", text: "hello" },
          ],
        },
        { role: "user", content: "again" },
      ],
    })
    const replayed = stateOf(request(sealed), { scope })
    expect(
      replayed.history?.[1]?.assistantResponseMessage?.reasoningContent,
    ).toEqual({ reasoningText: { text: "why", signature: "sig" } })
    const wrongScope = stateOf(request(sealed), { scope: "scope-b" })
    expect(
      wrongScope.history?.[1]?.assistantResponseMessage?.reasoningContent,
    ).toBeUndefined()
    // a sealed redacted block also replays
    const redacted = stateOf(
      request(sealKiroReasoning({ redactedContent: "r" }, scope)),
      { scope },
    )
    expect(
      redacted.history?.[1]?.assistantResponseMessage?.reasoningContent,
    ).toEqual({ redactedContent: "r" })
    // the server response keeps separate thinking blocks and strips the
    // billing header from system text
    const billing = stateOf({
      system:
        "x-anthropic-billing-header: cc_version=1; cch=abc;\nKeep it short.",
      messages: [{ role: "user", content: "hi" }],
    })
    expect(billing.history?.[0]?.userInputMessage?.content).toBe(
      "Keep it short.",
    )
  })

  test("reasoning scope hashes identity, login provider, profile, region and model", () => {
    const stored = storedCredential()
    const base = kiroReasoningScope("conn-1", authContext(), stored, MODEL)
    expect(base).toMatch(/^[0-9a-f]{32}$/)
    expect(kiroReasoningScope("conn-2", authContext(), stored, MODEL)).not.toBe(
      base,
    )
    expect(
      kiroReasoningScope(
        "conn-1",
        authContext(),
        storedCredential({ loginProvider: "Github" }),
        MODEL,
      ),
    ).not.toBe(base)
    expect(
      kiroReasoningScope(
        "conn-1",
        authContext({ profile: EU_PROFILE }),
        stored,
        MODEL,
      ),
    ).not.toBe(base)
    expect(
      kiroReasoningScope(
        "conn-1",
        authContext({ region: "eu-central-1" }),
        stored,
        MODEL,
      ),
    ).not.toBe(base)
    expect(
      kiroReasoningScope("conn-1", authContext(), stored, "claude-opus-5.5"),
    ).not.toBe(base)
    // imported source sign-ins and API keys scope by their token
    const source = storedCredential({ source: "kiro-cli" })
    expect(
      kiroReasoningScope("conn-1", authContext({ token: "a" }), source, MODEL),
    ).not.toBe(
      kiroReasoningScope("conn-1", authContext({ token: "b" }), source, MODEL),
    )
    const key = storedCredential({ method: "apikey" })
    expect(
      kiroReasoningScope("conn-1", authContext({ token: "k1" }), key, MODEL),
    ).not.toBe(
      kiroReasoningScope("conn-1", authContext({ token: "k2" }), key, MODEL),
    )
  })

  test("prompt tokens count ASCII at 4 chars, other code points at 1, images at 1600", async () => {
    const built = (req: KiroRequestInput): Promise<KiroRequestOutput> =>
      kiroSent({
        req: { model: MODEL, ...req },
        model: MODEL,
        profile: "",
        budget: 0,
        conversation: "c",
        scope: "scope",
      })
    expect(
      kiroPromptTokens(
        await built({
          messages: [{ role: "user", content: "a".repeat(4000) }],
        }),
      ),
    ).toBe(1000)
    expect(
      kiroPromptTokens(
        await built({
          messages: [{ role: "user", content: "你好世界".repeat(250) }],
        }),
      ),
    ).toBe(1000)
    const png = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "iVBORw0KGgo=".repeat(1000),
      },
    }
    expect(
      kiroPromptTokens(
        await built({
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "a".repeat(4000) }, png],
            },
          ],
        }),
      ),
    ).toBe(1000 + 1600)
    const text = "You are Claude Code. ".repeat(200)
    const without = kiroPromptTokens(
      await built({
        system: [{ type: "text", text }],
        messages: [{ role: "user", content: "hi" }],
      }),
    )
    const withLine = kiroPromptTokens(
      await built({
        system: [
          {
            type: "text",
            text: "x-anthropic-billing-header: cc_version=2.1.327.abc; cch=0f3a9;",
          },
          { type: "text", text },
        ],
        messages: [{ role: "user", content: "hi" }],
      }),
    )
    expect(withLine).toBe(without)
    const READ = {
      name: "Read",
      description: "read a file",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    }
    const offered = kiroPromptTokens(
      await built({
        messages: [{ role: "user", content: "read a" }],
        tools: [READ],
      }),
    )
    expect(offered).toBeGreaterThan(
      kiroPromptTokens(
        await built({ messages: [{ role: "user", content: "read a" }] }),
      ),
    )
    const called = kiroPromptTokens(
      await built({
        tools: [READ],
        messages: [
          { role: "user", content: "read a" },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_1",
                name: "Read",
                input: { path: "a" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: "b".repeat(4000),
              },
            ],
          },
        ],
      }),
    )
    expect(called).toBeGreaterThan(offered + 1000)
    expect(kiroPromptTokens(undefined)).toBe(0)
    expect(
      await buildKiroBody({
        req: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
        model: MODEL,
        profile: "",
        budget: 0,
        conversation: "c1",
        scope: "scope",
      }),
    ).toContain("conversationState")
  })

  test("conversation ids are stable per key and session headers resolve in order", () => {
    const first = kiroConversationId("session-1")
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(kiroConversationId("session-1")).toBe(first)
    expect(kiroConversationId("session-2")).not.toBe(first)
    expect(kiroConversationId("")).toMatch(/^[0-9a-f-]{36}$/)
    expect(
      kiroSessionOf(
        { "x-magpie-session": "forwarded", "x-session-id": "later" },
        (name) => (name === "x-magpie-conversation" ? "hono" : undefined),
      ),
    ).toBe("hono")
    expect(
      kiroSessionOf({ prompt_cache_key: "cache-key" }, (name) =>
        name === "x-session-id" ? "hono" : undefined,
      ),
    ).toBe("hono")
    expect(kiroSessionOf(undefined)).toBe("")
  })

  test("thinking budgets and native fields follow the model's listed effort levels", async () => {
    expect(
      kiroThinkingBudget(
        { thinking: { type: "enabled" }, output_config: { effort: "xhigh" } },
        "claude-opus-5.5",
      ),
    ).toBe(50_000)
    expect(
      kiroThinkingBudget(
        { thinking: { type: "adaptive" }, output_config: { effort: "xhigh" } },
        "claude-opus-5.5",
      ),
    ).toBe(50_000)
    expect(
      kiroThinkingBudget(
        { thinking: { type: "enabled", budget_tokens: 1234 } },
        "claude-opus-5.5",
      ),
    ).toBe(1234)
    expect(
      kiroThinkingBudget({ thinking: { type: "enabled" } }, "deepseek-3.2"),
    ).toBe(0)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "adaptive" }, output_config: { effort: "max" } },
        "claude-opus-5.5",
      ),
    ).toBe(50_000)

    const OPUS_SCHEMA = {
      type: "object",
      properties: {
        thinking: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["adaptive", "disabled"] },
          },
        },
        output_config: {
          type: "object",
          properties: {
            effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max"],
            },
          },
        },
      },
    }
    const model = (modelId: string, schema: unknown) => ({
      modelId,
      modelName: modelId,
      tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 128_000 },
      additionalModelRequestFieldsSchema: schema,
    })
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname !== "/List-Available-Models")
        throw new Error("unexpected " + url)
      return jsonResponse({
        defaultModel: { modelId: "auto" },
        models: [
          model("claude-opus-5.5", OPUS_SCHEMA),
          model("claude-sonnet-4.5", null),
        ],
      })
    }) as unknown as typeof fetch
    const listed = await listKiroModels(authContext({ tokenType: "" }))
    expect(listed.map((item) => item.id)).toEqual([
      "claude-opus-5.5",
      "claude-sonnet-4.5",
    ])
    expect(listed[0]?.native).toEqual({
      path: "output_config",
      levels: ["low", "medium", "high", "xhigh", "max"],
      adaptive: true,
    })
    expect(kiroNativeSettingsFor("claude-opus-5.5")).toEqual({
      path: "output_config",
      levels: ["low", "medium", "high", "xhigh", "max"],
      adaptive: true,
    })
    const body = (effort: string) =>
      stateOf({
        model: "claude-opus-5.5",
        system: "SESSION_INSTRUCTIONS",
        thinking: { type: "adaptive" },
        output_config: { effort },
        messages: [{ role: "user", content: "USER_QUESTION" }],
      })
    const catalog = await loadKiroModelCatalog(
      kiroConnection(),
      authContext({ tokenType: "" }),
    )
    const sent = (effort: string) =>
      buildKiroRequest({
        req: {
          model: "claude-opus-5.5",
          system: "SESSION_INSTRUCTIONS",
          thinking: { type: "adaptive" },
          output_config: { effort },
          messages: [{ role: "user", content: "USER_QUESTION" }],
        },
        model: "claude-opus-5.5",
        profile: "",
        budget: kiroThinkingBudget(
          {
            thinking: { type: "adaptive" },
            output_config: { effort },
          },
          "claude-opus-5.5",
        ),
        conversation: "c",
        scope: "scope",
        catalog,
      })
    const xhigh = sent("xhigh")
    const max = sent("max")
    expect(xhigh.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    })
    expect(max.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    })
    expect(JSON.stringify(xhigh)).not.toContain("max_thinking_length")
    expect(JSON.stringify(max)).not.toContain("thinking_mode")
    expect(body("xhigh").currentMessage.userInputMessage.content).toBe(
      "USER_QUESTION",
    )
    // a level the model doesn't list keeps the budget
    const odd = buildKiroRequest({
      req: {
        thinking: { type: "adaptive" },
        output_config: { effort: "ultra" },
        messages: [{ role: "user", content: "q" }],
      },
      model: "claude-opus-5.5",
      profile: "",
      budget: 20_000,
      conversation: "c",
      scope: "scope",
      catalog,
    })
    expect(odd.additionalModelRequestFields).toBeUndefined()
    expect(JSON.stringify(odd)).toContain(
      "<max_thinking_length>20000</max_thinking_length>",
    )
  })
})

describe("Kiro stream and error handling", () => {
  test("AWS event stream frames decode events and exceptions", async () => {
    const body = streamOf(
      ev("assistantResponseEvent", { content: "OK" }),
      ev("metadataEvent", { stopReason: "END_TURN" }),
    )
    const raw = await collect(kiroGarMessages(body))
    expect(raw).toEqual([
      { kind: "assistantResponseEvent", m: { content: "OK" } },
      { kind: "metadataEvent", m: { stopReason: "END_TURN" } },
    ])
    const failed = await collect(
      kiroGarMessages(
        streamOf(exceptionFrame("ThrottlingException", "Too many requests")),
      ),
    )
    expect(failed).toEqual([{ failed: "rate limited: Too many requests" }])
    const errorKind = await collect(
      kiroGarMessages(
        streamOf(
          frame(
            { ":message-type": "event", ":event-type": "error" },
            { message: "bad" },
          ),
        ),
      ),
    )
    expect(errorKind).toEqual([{ failed: "error: bad" }])
    // a malformed frame (total smaller than its header) is rejected
    const bad = new Uint8Array(16)
    new DataView(bad.buffer).setUint32(0, 12)
    await expect(collect(kiroGarMessages(streamOf(bad)))).rejects.toThrow(
      "a malformed event stream",
    )
    // truncated stream at EOF is rejected too
    const truncated = streamOf(
      ev("assistantResponseEvent", { content: "OK" }).slice(0, 8),
    )
    await expect(collect(kiroGarMessages(truncated))).rejects.toThrow(
      "unexpected EOF",
    )
  })

  test("semantic events build text, thinking, tools, usage and stop reason", async () => {
    const events = [
      ev("assistantResponseEvent", { content: "Hello" }),
      ev("reasoningContentEvent", { text: "thinking..." }),
      ev("reasoningContentEvent", { signature: "sig-1", text: "" }),
      ev("reasoningContentEvent", { redactedContent: "secret" }),
      ev("toolUseEvent", {
        toolUseId: "toolu_1",
        name: "Read",
        input: JSON.stringify({ path: "a" }),
      }),
      ev("metadataEvent", {
        stopReason: "END_TURN",
        tokenUsage: {
          uncachedInputTokens: 120,
          outputTokens: 3,
          cacheReadInputTokens: 9000,
          cacheWriteInputTokens: 0,
          totalTokens: 9123,
        },
      }),
      ev("meteringEvent", {
        unit: "credit",
        unitPlural: "credits",
        usage: 0.25,
      }),
      ev("meteringEvent", { unit: "credit", usage: 0.5 }),
      ev("meteringEvent", { unit: "token", usage: 900 }),
    ]
    const params: KiroEventsParams = {
      model: MODEL,
      budget: 0,
      scope: "scope",
    }
    const semantic = await collect(
      kiroEvents(kiroGarMessages(streamOf(...events)), params),
    )
    expect(semantic).toEqual([
      { kind: "text", text: "Hello" },
      { kind: "think", text: "thinking..." },
      {
        kind: "sig",
        text: sealKiroReasoning(
          { reasoningText: { text: "thinking...", signature: "sig-1" } },
          "scope",
        ),
      },
      {
        kind: "redacted",
        text: sealKiroReasoning({ redactedContent: "secret" }, "scope"),
      },
      { kind: "toolStart", id: "toolu_1", name: "Read" },
      { kind: "toolArgs", text: JSON.stringify({ path: "a" }) },
      {
        kind: "stop",
        reason: "tool_use",
        usage: {
          input: 120,
          output: 3,
          cacheRead: 9000,
          cacheWrite: 0,
          reported: true,
          credits: 0.75,
        },
      },
    ])
    const message = await collectKiroMessage(
      kiroEvents(kiroGarMessages(streamOf(...events)), params),
      MODEL,
      new Map(),
    )
    expect(message).toMatchObject({
      type: "message",
      role: "assistant",
      model: MODEL,
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Hello" },
        {
          type: "thinking",
          thinking: "thinking...",
          signature: expect.any(String),
        },
        { type: "redacted_thinking", data: expect.any(String) },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a" } },
      ],
      usage: {
        input_tokens: 120,
        output_tokens: 3,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: 0,
        credit: 0.75,
      },
    })
    expect(
      kiroAnthropicUsage({
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        reported: false,
      }),
    ).toEqual({
      input_tokens: 10,
      output_tokens: 2,
    })
    expect(
      kiroAnthropicUsage({
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        reported: false,
        searches: 2,
        credits: 0.1,
      }),
    ).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      server_tool_use: { web_search_requests: 2 },
      credit: 0.1,
    })
  })

  test("a reply with no token counts leaves the cache unknown and estimates input/output", async () => {
    const events = [
      ev("assistantResponseEvent", { content: "OK" }),
      ev("metadataEvent", { stopReason: "END_TURN" }),
      ev("contextUsageEvent", { contextUsagePercentage: 11.03 }),
      ev("meteringEvent", {
        unit: "credit",
        unitPlural: "credits",
        usage: 0.091,
      }),
    ]
    const params: KiroEventsParams = {
      model: MODEL,
      budget: 0,
      scope: "scope",
      prompt: 4000,
    }
    const message = await collectKiroMessage(
      kiroEvents(kiroGarMessages(streamOf(...events)), params),
      MODEL,
      new Map(),
    )
    expect(message.usage).toEqual({
      input_tokens: 4000,
      output_tokens: 1,
      credit: 0.091,
    })
    expect(message.usage).not.toHaveProperty("cache_read_input_tokens")
    expect(message.usage).not.toHaveProperty("cache_creation_input_tokens")
    expect(message.stop_reason).toBe("end_turn")

    const frames = await collect(
      await openKiroReplyStream(
        kiroEvents(kiroGarMessages(streamOf(...events)), params),
        MODEL,
        new Map(),
      ),
    )
    const types = frames.map((frame) => JSON.parse(frame.data).type as string)
    expect(types).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ])
    const delta = JSON.parse(
      frames.find((frame) => frame.event === "message_delta")!.data,
    )
    expect(delta.usage).toEqual({
      input_tokens: 4000,
      output_tokens: 1,
      credit: 0.091,
    })
    expect(delta.delta).toEqual({
      stop_reason: "end_turn",
      stop_sequence: null,
    })
  })

  test("thinking parser splits <thinking> tags across chunks", () => {
    const parser = new KiroThinkParser()
    expect(parser.feed("<thin")).toEqual([])
    expect(parser.feed("king>why</thin")).toEqual([
      { kind: "think", text: "why" },
    ])
    expect(parser.feed("king>answer")).toEqual([
      { kind: "text", text: "answer" },
    ])
    expect(parser.end()).toEqual([])
    const unclosed = new KiroThinkParser()
    expect(unclosed.feed("<thinking>still")).toEqual([
      { kind: "think", text: "still" },
    ])
    expect(unclosed.end()).toEqual([])
    const plain = new KiroThinkParser()
    expect(plain.feed("hello")).toEqual([{ kind: "text", text: "hello" }])
    expect(plain.end()).toEqual([])
    const partialTag = new KiroThinkParser()
    expect(partialTag.feed("<think")).toEqual([])
    expect(partialTag.end()).toEqual([{ kind: "text", text: "<think" }])
  })

  test("streamed thinking and tool calls become Anthropic SSE frames", async () => {
    const events = [
      ev("assistantResponseEvent", { content: "Let me look." }),
      ev("toolUseEvent", { toolUseId: "t1", name: "Read", input: '{"path":' }),
      ev("toolUseEvent", { toolUseId: "t1", name: "Read", input: '"a"}' }),
      ev("metadataEvent", { stopReason: "END_TURN" }),
    ]
    const frames = await collect(
      await openKiroReplyStream(
        kiroEvents(kiroGarMessages(streamOf(...events)), {
          model: MODEL,
          budget: 0,
          scope: "scope",
        }),
        MODEL,
        new Map([["Read", "Read"]]),
      ),
    )
    const decoded = frames.map((frame: KiroSseFrame) => JSON.parse(frame.data))
    expect(
      decoded.find((d) => d.type === "content_block_start")?.content_block,
    ).toEqual({
      type: "text",
      text: "",
    })
    expect(
      decoded
        .filter((d) => d.type === "content_block_start")
        .map((d) => d.content_block.type),
    ).toEqual(["text", "tool_use"])
    expect(
      decoded.find(
        (d) =>
          d.type === "content_block_start"
          && d.content_block.type === "tool_use",
      )?.content_block,
    ).toMatchObject({ id: "t1", name: "Read", input: {} })
    expect(
      decoded.filter((d) => d.delta?.type === "input_json_delta"),
    ).toMatchObject([
      { delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { delta: { type: "input_json_delta", partial_json: '"a"}' } },
    ])
  })

  test("the CreateResponse SSE parser reads deltas, reasoning, tools and completion", async () => {
    const signature = "sig-1"
    const encrypted = JSON.stringify({
      reasoningText: { text: "why", signature },
      redactedContent: "hidden",
    })
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"Hello"}',
      'data: {"type":"response.reasoning_text.delta","delta":"why"}',
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        item: { type: "reasoning", encrypted_content: encrypted },
      })}`,
      'data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_1","name":"Read","arguments":""}}',
      'data: {"type":"response.function_call_arguments.delta","delta":"{\\"path\\":\\"a\\"}"}',
      'data: {"type":"response.function_call_arguments.done"}',
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            "kiro:context_usage_percentage": 1,
            "kiro:credits": { value: 0.25, unit: "credit" },
          },
        },
      })}`,
      "data: [DONE]",
    ].join("\n")
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(sse))
        c.close()
      },
    })
    const raw = await collect(kiroCrMessages(body))
    expect(raw[0]).toEqual({
      kind: "assistantResponseEvent",
      m: { content: "Hello" },
    })
    expect(raw[1]).toEqual({
      kind: "reasoningContentEvent",
      m: { text: "why" },
    })
    expect(raw[2]).toEqual({
      kind: "reasoningContentEvent",
      m: {
        signature,
        encrypted: {
          reasoningText: { text: "why", signature },
          redactedContent: "hidden",
        },
      },
    })
    expect(raw[3]).toEqual({
      kind: "reasoningContentEvent",
      m: { redactedContent: "hidden" },
    })
    expect(raw[4]).toMatchObject({
      kind: "toolUseEvent",
      m: { toolUseId: "call_1", name: "Read", input: "" },
    })
    expect(raw[5]).toMatchObject({
      kind: "toolUseEvent",
      m: { toolUseId: "call_1", input: '{"path":"a"}' },
    })
    expect(raw[6]).toEqual({
      kind: "metadataEvent",
      m: { stopReason: "END_TURN" },
    })
    expect(raw[7]).toEqual({
      kind: "contextUsageEvent",
      m: { contextUsagePercentage: 1 },
    })
    expect(raw[8]).toEqual({
      kind: "meteringEvent",
      m: { usage: 0.25, unit: "credit" },
    })
    expect(raw).toHaveLength(9)

    // a refusal emits one text, an incomplete response maps its stop reason,
    // a function_call done without deltas emits its arguments once
    const more = [
      'data: {"type":"response.refusal.delta","delta":"no"}',
      'data: {"type":"response.refusal.done","refusal":"no"}',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"c2","name":"Read","arguments":"{}"}}',
      'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"c2","arguments":"{}"}}',
      `data: ${JSON.stringify({
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      })}`,
      'data: {"type":"response.failed","response":{"error":{"type":"too_many_requests","message":"slow down"}}}',
    ].join("\n")
    const moreRaw = await collect(
      kiroCrMessages(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(more))
            c.close()
          },
        }),
      ),
    )
    expect(moreRaw).toEqual([
      { kind: "assistantResponseEvent", m: { content: "no" } },
      {
        kind: "toolUseEvent",
        m: { toolUseId: "c2", name: "Read", input: "{}" },
      },
      { kind: "toolUseEvent", m: { toolUseId: "c2", input: "{}" } },
      { kind: "metadataEvent", m: { stopReason: "MAX_TOKENS" } },
      { failed: "rate limited: slow down" },
    ])
    // a line over 4 MiB is rejected
    await expect(
      collect(
        kiroCrMessages(
          new ReadableStream({
            start(c) {
              c.enqueue(
                new TextEncoder().encode("data: " + "x".repeat(4 << 20)),
              )
              c.close()
            },
          }),
        ),
      ),
    ).rejects.toThrow("a server-sent event over 4 MiB")
  })

  test("stream failures before the answer become statuses, too-long becomes 400", async () => {
    const ask = (body: ReadableStream<Uint8Array>, streaming = false) => {
      const events = kiroEvents(kiroGarMessages(body), {
        model: MODEL,
        budget: 0,
        scope: "scope",
      })
      return streaming ?
          openKiroReplyStream(events, MODEL, new Map())
        : collectKiroMessage(events, MODEL, new Map())
    }
    const statusOf = async (body: ReadableStream<Uint8Array>) => {
      try {
        await ask(body)
        return 200
      } catch (error) {
        return error instanceof Error && "response" in error ?
            (error as { response: Response }).response.status
          : 0
      }
    }
    expect(
      await statusOf(
        streamOf(exceptionFrame("ThrottlingException", "Too many requests")),
      ),
    ).toBe(429)
    expect(
      await statusOf(
        streamOf(
          exceptionFrame(
            "ServiceQuotaExceededException",
            "You have reached the limit",
          ),
        ),
      ),
    ).toBe(429)
    expect(
      await statusOf(
        streamOf(exceptionFrame("InternalServerException", "unexpected error")),
      ),
    ).toBe(502)
    expect(
      await statusOf(
        streamOf(exceptionFrame("ValidationException", "Input is too long.")),
      ),
    ).toBe(400)
    expect(
      await statusOf(
        streamOf(
          exceptionFrame(
            "ValidationException",
            "Improperly formed request. (CONTENT_LENGTH_EXCEEDS_THRESHOLD)",
          ),
        ),
      ),
    ).toBe(400)
    expect(
      await statusOf(
        streamOf(
          ev("metadataEvent", { stopReason: "MODEL_CONTEXT_WINDOW_EXCEEDED" }),
        ),
      ),
    ).toBe(400)
    const cut = await collectKiroMessage(
      kiroEvents(
        kiroGarMessages(
          streamOf(
            ev("assistantResponseEvent", { content: "Half an ans" }),
            ev("metadataEvent", {
              stopReason: "MODEL_CONTEXT_WINDOW_EXCEEDED",
            }),
          ),
        ),
        { model: MODEL, budget: 0, scope: "scope" },
      ),
      MODEL,
      new Map(),
    )
    expect(cut.stop_reason).toBe("model_context_window_exceeded")
    // streaming peeks the head, so an error before the answer throws
    await expect(
      ask(streamOf(exceptionFrame("InternalServerException", "boom")), true),
    ).rejects.toMatchObject({ response: { status: 502 } })
  })

  test("errors map too-long, capacity, quota and rate limits", () => {
    expect(kiroErrorType(400)).toBe("invalid_request_error")
    expect(kiroErrorType(429)).toBe("rate_limit_error")
    expect(kiroErrorType(503)).toBe("overloaded_error")
    expect(kiroErrorType(418)).toBe("api_error")
    expect(
      kiroFailure(
        400,
        JSON.stringify({ message: "Input is too long.", reason: "X" }),
      ),
    ).toEqual({
      status: 400,
      message: KIRO_TOO_LONG + "Input is too long. (X)",
    })
    expect(
      kiroFailure(
        500,
        JSON.stringify({ message: "INSUFFICIENT_MODEL_CAPACITY" }),
      ),
    ).toEqual({
      status: 503,
      message: "INSUFFICIENT_MODEL_CAPACITY",
    })
    expect(
      kiroFailure(
        402,
        JSON.stringify({
          message: "You have reached the limit.",
          reason: "MONTHLY_REQUEST_COUNT",
        }),
      ),
    ).toEqual({
      status: 429,
      message:
        "usage limit reached: You have reached the limit. (MONTHLY_REQUEST_COUNT)",
    })
    expect(
      kiroFailure(
        429,
        JSON.stringify({
          message: "Too many requests",
          reason: KIRO_USER_RATE,
        }),
        "req-1",
      ),
    ).toEqual({
      status: 429,
      message: kiroUserRate(
        "Too many requests (USER_REQUEST_RATE_EXCEEDED)",
        "req-1",
      ),
    })
    expect(kiroFailure(404, "")).toEqual({ status: 404, message: "Not Found" })
    const failure: KiroFailure = kiroFailure(500, "plain")
    expect(failure).toEqual({ status: 500, message: "plain" })
    expect(kiroUsedUpSaid("MONTHLY_REQUEST_COUNT")).toBe(true)
    expect(kiroTooLongSaid("input is too long")).toBe(true)

    const headers = new Headers({
      "x-amzn-kiro-ratelimit-retry-after": "12.5",
      "x-amz-retry-after": "3",
      "x-amzn-requestid": "rid",
    })
    expect(kiroSaidWait(headers, "{}")).toBe(12.5)
    expect(kiroRequestId(headers)).toBe("rid")
    expect(kiroWaitOf(new Headers(), KIRO_USER_RATE)).toBe(KIRO_USER_RATE_WAIT)
    expect(
      kiroSaidWait(
        new Headers(),
        JSON.stringify({ retryAfterMilliseconds: 500 }),
      ),
    ).toBe(500)
    expect(kiroSaidWait(new Headers({ "retry-after": "4" }), "{}")).toBe(4000)
    expect(
      kiroSaidWait(new Headers({ "retry-after": "0" }), "{}"),
    ).toBeUndefined()

    const tooLong = kiroFailedBefore(
      "input is too long for the model's context",
    )
    expect(tooLong.response.status).toBe(400)
    const rate = kiroFailedBefore(`x ${KIRO_USER_RATE}`)
    expect(rate.response.status).toBe(429)
    expect(rate.response.headers.get("Retry-After")).toBe("30")
    expect(kiroFailedBefore("quota exceeded").response.status).toBe(429)
    expect(kiroFailedBefore("unexpected").response.status).toBe(502)
    const err = kiroErrorResponse(429, "slow", 2500)
    expect(err.response.status).toBe(429)
    expect(err.response.headers.get("Retry-After")).toBe("3")
    expect(JSON.parse(err.responseBody)).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message: "slow" },
    })
  })

  test("CR refusal reason maps Kiro codes and keeps retry hints", () => {
    expect(kiroCrReason(413, undefined)).toBe(
      "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
    )
    expect(kiroCrReason(400, "context_length_exceeded")).toBe(
      "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
    )
    expect(kiroCrReason(400, "model_not_found")).toBe("INVALID_MODEL_ID")
    expect(kiroCrReason(400, "invalid_function_parameters")).toBe(
      "TOOL_SCHEMA_INVALID",
    )
    expect(kiroCrReason(400, "kiro:model_requires_user_opt_in")).toBe(
      "MODEL_REQUIRES_USER_OPT_IN",
    )
    expect(kiroCrReason(400, "server_is_overloaded")).toBe(
      "MODEL_TEMPORARILY_UNAVAILABLE",
    )
    expect(kiroCrReason(400, "rate_limit_exceeded")).toBe(
      "USER_REQUEST_RATE_EXCEEDED",
    )
    expect(kiroCrReason(400, "custom")).toBe("custom")
    expect(kiroCrReason(400, undefined)).toBeUndefined()
    expect(
      JSON.parse(
        kiroCrRefusal(
          429,
          JSON.stringify({
            error: { message: "slow", code: "rate_limit_exceeded" },
            retryAfterMilliseconds: 1500,
          }),
        ),
      ),
    ).toEqual({
      message: "slow",
      reason: "USER_REQUEST_RATE_EXCEEDED",
      retryAfterMilliseconds: 1500,
    })
    expect(JSON.parse(kiroCrRefusal(500, ""))).toEqual({
      message: "CreateResponse HTTP 500",
    })
  })
})

describe("Kiro transport", () => {
  test("SDK headers carry token type, invocation id and IDE user agent", () => {
    const headers = kiroSdkHeaders(
      authContext({ tokenType: "API_KEY" }),
      2,
      "inv-1",
    )
    expect(headers.Authorization).toBe("Bearer t")
    expect(headers.tokentype).toBe("API_KEY")
    expect(headers["amz-sdk-invocation-id"]).toBe("inv-1")
    expect(headers["amz-sdk-request"]).toBe("attempt=2; max=3")
    expect(headers["x-amz-user-agent"]).toBe(`aws-sdk-js/1.0.0 ${KIRO_IDE_APP}`)
    expect(headers["User-Agent"]).toBe(KIRO_IDE_SDK_UA)
    expect(headers["x-amzn-kiro-client-attribution"]).toBe("kiro-ide")
    const accountMachine = kiroMachineId("conn-x")
    const own = kiroSdkHeaders(
      authContext({ machineId: accountMachine }),
      1,
      "inv-2",
    )
    expect(own["User-Agent"]).toContain(accountMachine)
    expect(own["x-amz-user-agent"]).toContain(accountMachine)
    expect(own["User-Agent"]).not.toContain(KIRO_MACHINE_ID)
    const idc = kiroSdkHeaders(authContext({ idc: true }))
    expect(idc.tokentype).toBe("SSO_OIDC")
    expect(kiroAuthHeaders(authContext({ tokenType: "API_KEY" }))).toEqual({
      Authorization: "Bearer t",
      tokentype: "API_KEY",
    })
    expect(kiroAuthHeaders(authContext())).toEqual({
      Authorization: "Bearer t",
    })
  })

  test("management and control calls send the expected URLs, headers and bodies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      calls.push({ url: String(input), init })
      return jsonResponse({ ok: true, profiles: [] })
    }) as unknown as typeof fetch
    await kiroManagementCall(
      authContext({ tokenType: "API_KEY" }),
      "Get-Usage-Limits",
      { origin: "KIRO_CLI" },
      null,
      {},
    )
    expect(calls[0]?.url).toBe(
      "https://management.us-east-1.kiro.dev/Get-Usage-Limits?origin=KIRO_CLI",
    )
    expect(calls[0]?.init.method).toBe("GET")
    expect((calls[0]?.init.headers as Record<string, string>).tokentype).toBe(
      "API_KEY",
    )
    await kiroControlCall(
      authContext(),
      "AmazonCodeWhispererService.GetProfile",
      {},
      null,
      {},
    )
    expect(calls[1]?.url).toBe("https://management.us-east-1.kiro.dev/")
    expect(calls[1]?.init.method).toBe("POST")
    const controlHeaders = calls[1]?.init.headers as Record<string, string>
    expect(controlHeaders["X-Amz-Target"]).toBe(
      "AmazonCodeWhispererService.GetProfile",
    )
    expect(controlHeaders["Content-Type"]).toBe("application/x-amz-json-1.0")
    expect(controlHeaders["x-amzn-codewhisperer-optout"]).toBe("false")
    expect(calls[1]?.init.body).toBe("{}")
    // non-ok answers become KiroError with the JSON message
    globalThis.fetch = (async () =>
      jsonResponse({ message: "nope" }, 403)) as unknown as typeof fetch
    await expect(
      kiroManagementCall(authContext(), "x", null, {}),
    ).rejects.toMatchObject({
      status: 403,
      body: expect.stringContaining("nope"),
    })
    const err = await kiroControlCall(authContext(), "x", {}, null).catch(
      (error: unknown) => error,
    )
    expect(err).toBeInstanceOf(KiroError)
    expect((err as KiroError).message).toBe("Kiro: nope (403)")
  })

  test("API key profile lookup tries us-east-1 then eu-central-1 and falls back empty", async () => {
    const urls: Array<string> = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      urls.push(url.hostname)
      if (url.hostname.startsWith("management.eu-central-1"))
        return jsonResponse({ profile: { arn: EU_PROFILE } })
      return jsonResponse({ message: "no" }, 400)
    }) as unknown as typeof fetch
    expect(await kiroKeyProfile({ access: "ksk_x" })).toBe(EU_PROFILE)
    expect(urls).toEqual([
      "management.us-east-1.kiro.dev",
      "management.eu-central-1.kiro.dev",
    ])
    globalThis.fetch = (async () =>
      jsonResponse({ message: "no" }, 400)) as unknown as typeof fetch
    expect(await kiroKeyProfile({ access: "ksk_x" })).toBe("")
  })

  test("profile resolution handles Builder ID and profile listing across regions", async () => {
    expect(
      await kiroProfileOf({
        access: "t",
        method: "idc",
        region: "us-east-1",
        builderID: true,
      }),
    ).toBe(KIRO_BUILDER_ID_PROFILE)
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.hostname.startsWith("management.us-east-1"))
        return jsonResponse({ profiles: [{ arn: PROFILE }] })
      return jsonResponse({ profiles: [{ arn: EU_PROFILE }] })
    }) as unknown as typeof fetch
    expect(
      await kiroProfilesOf({
        access: "t",
        method: "idc",
        region: "us-east-1",
        builderID: false,
      }),
    ).toEqual({ "us-east-1": PROFILE, "eu-central-1": EU_PROFILE })
    expect(
      await kiroProfileOf({
        access: "t",
        method: "idc",
        region: "us-east-1",
        builderID: false,
      }),
    ).toBe(PROFILE)
    globalThis.fetch = (async () =>
      jsonResponse(
        { message: "Builder ID required" },
        403,
      )) as unknown as typeof fetch
    expect(
      await kiroProfileOf({
        access: "t",
        method: "idc",
        region: "us-east-1",
        builderID: false,
      }),
    ).toBe(KIRO_BUILDER_ID_PROFILE)
    globalThis.fetch = (async () =>
      jsonResponse({ message: "boom" }, 500)) as unknown as typeof fetch
    await expect(
      kiroProfilesOf({
        access: "t",
        method: "idc",
        region: "us-east-1",
        builderID: false,
      }),
    ).rejects.toThrow("Kiro: boom (500)")
  })

  test("usage limits use the control plane for API keys and management otherwise", async () => {
    const urls: Array<string> = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input))
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch
    await kiroUsageLimits(authContext({ tokenType: "API_KEY" }), true, {})
    await kiroUsageLimits(authContext(), false, {})
    expect(urls[0]).toBe(
      "https://management.us-east-1.kiro.dev/?origin=KIRO_CLI",
    )
    expect(urls[1]).toContain("/Get-Usage-Limits?")
    expect(urls[1]).toContain("resourceType=CREDIT")
    expect(urls[1]).toContain("isEmailRequired=false")
  })

  test("feature configuration is cached and selects the CreateResponse arm", async () => {
    const KEY = createHash("sha256")
      .update("kiro-feature-config-key-salt-3e9b1d7a" + "create_response_api")
      .digest("hex")
    expect(KIRO_CREATE_RESPONSE).toBe(KEY)
    const calls: Array<{ url: URL; headers: Headers }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      calls.push({ url, headers: new Headers(init.headers) })
      return jsonResponse({
        configuration: { [KEY]: "create_response", other: "x" },
      })
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const auth = authContext({ idc: true })
    expect(await kiroCreateResponseFor(connection, auth)).toBe(true)
    expect(await kiroCreateResponseFor(connection, auth)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.origin + calls[0]?.url.pathname).toBe(
      "https://runtime.us-east-1.kiro.dev/featureConfiguration",
    )
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      origin: "AI_EDITOR",
      version: KIRO_IDE_VERSION,
    })
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer t")
    expect(calls[0]?.headers.get("x-amzn-kiro-profile-arn")).toBe(PROFILE)
    expect(calls[0]?.headers.get("amz-sdk-request")).toBe("attempt=1; max=1")
    expect(await kiroReadFeatures(connection, auth)).toEqual({
      [KEY]: "create_response",
      other: "x",
    })
    resetKiroFeatureCacheForTest()
    globalThis.fetch = (async () =>
      jsonResponse({ message: "no" }, 500)) as unknown as typeof fetch
    expect(await kiroCreateResponseFor(connection, auth)).toBe(false)
  })

  test("kiroPaced sends CreateResponse or GenerateAssistantResponse and respects retry hints", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const KEY = KIRO_CREATE_RESPONSE
    let arm = false
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.includes("/featureConfiguration"))
        return jsonResponse({
          configuration: arm ? { [KEY]: "create_response" } : {},
        })
      if (url.includes("/v1/responses"))
        return sseResponse({ type: "response.output_text.delta", delta: "hi" })
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch
    const body = JSON.stringify(
      buildKiroRequest({
        req: {
          model: MODEL,
          system: "be brief",
          messages: [{ role: "user", content: "hi" }],
        },
        model: MODEL,
        profile: PROFILE,
        budget: 0,
        conversation: "session-1",
        scope: "scope",
      }),
    )
    const connection = kiroConnection()
    const auth = authContext({ idc: true })
    const params: KiroSendParams = {
      connection,
      auth,
      body,
      signal: undefined,
      attempt: 1,
      invocation: "inv",
    }
    const sent = await kiroSendKiro(params)
    expect(sent.status).toBe(200)
    expect(calls[0]?.url).toBe(
      "https://runtime.us-east-1.kiro.dev/generateAssistantResponse",
    )
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers["amz-sdk-invocation-id"]).toBe("inv")
    expect(headers["x-amzn-kiro-attempt"]).toBe("1;max=3")
    expect(headers["x-amzn-kiro-agent-mode"]).toBe("vibe")
    expect(headers.Accept).toBe("application/vnd.amazon.eventstream")
    expect(headers["x-amzn-codewhisperer-optout"]).toBe("true")

    calls.length = 0
    arm = true
    resetKiroFeatureCacheForTest()
    const result: KiroPacedResult = await kiroPaced(
      connection,
      auth,
      body,
      undefined,
    )
    expect(result.sse).toBe(true)
    expect(result.res.status).toBe(200)
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/featureConfiguration",
      "/v1/responses",
    ])
    const chat = calls[1]!
    const chatHeaders = chat.init.headers as Record<string, string>
    expect(chatHeaders.Authorization).toBe("Bearer t")
    expect(chatHeaders["x-amzn-kiro-origin"]).toBe("AI_EDITOR")
    expect(chatHeaders["x-amzn-kiro-profile"]).toBe(PROFILE)
    expect(chatHeaders.TokenType).toBe("SSO_OIDC")
    expect(chatHeaders["x-amzn-kiro-attempt"]).toBe("1;max=3")
    expect(chatHeaders["amz-sdk-invocation-id"]).toBeUndefined()
    const chatBody = JSON.parse(String(chat.init.body))
    expect(chatBody.model).toBe(MODEL)
    expect(chatBody.stream).toBe(true)
    expect(chatBody.profileArn).toBe(PROFILE)
    expect(chatBody.input).toEqual([
      { role: "user", content: "be brief\n\nhi" },
    ])

    // a long Retry-After is returned to the caller instead of waited on
    arm = false
    resetKiroFeatureCacheForTest()
    let throttles = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("/featureConfiguration")) return jsonResponse({})
      throttles++
      return jsonResponse({ message: "Too many requests" }, 429)
    }) as unknown as typeof fetch
    // set a long retry hint via a second response
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("/featureConfiguration")) return jsonResponse({})
      throttles++
      return new Response(JSON.stringify({ message: "Too many requests" }), {
        status: 429,
        headers: { "x-amzn-kiro-ratelimit-retry-after": "60000" },
      })
    }) as unknown as typeof fetch
    const longWait = await kiroPaced(connection, auth, body, undefined)
    expect(longWait.res.status).toBe(429)
    expect(throttles).toBe(1)
  })

  test("kiroSleep resolves after a short wait and rejects on abort", async () => {
    await kiroSleep(1)
    const controller = new AbortController()
    controller.abort()
    await expect(kiroSleep(1000, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
  })

  test("kiroFetch timeout covers response headers, not a slow streamed body", async () => {
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 80))
            controller.enqueue(new TextEncoder().encode("ok"))
            controller.close()
          },
        }),
      )) as unknown as typeof fetch
    const response = await kiroFetch(
      "https://runtime.us-east-1.kiro.dev/x",
      { method: "POST" },
      undefined,
      20,
    )
    expect(await response.text()).toBe("ok")
  })

  test("kiroFetch still times out when response headers never arrive", async () => {
    globalThis.fetch = ((_input: unknown, init: RequestInit = {}) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        )
      })) as unknown as typeof fetch
    await expect(
      kiroFetch("https://runtime.us-east-1.kiro.dev/x", {}, undefined, 20),
    ).rejects.toMatchObject({ name: "TimeoutError" })
  })

  test("per-account pacing spaces one account and leaves others alone", async () => {
    process.env.KIRO_MIN_INTERVAL_MS = "80"
    try {
      resetKiroPacingForTest()
      await kiroWaitTurn("pace-a")
      const start = Date.now()
      await kiroWaitTurn("pace-a")
      expect(Date.now() - start).toBeGreaterThanOrEqual(50)
      const other = Date.now()
      await kiroWaitTurn("pace-b")
      expect(Date.now() - other).toBeLessThan(40)
    } finally {
      process.env.KIRO_MIN_INTERVAL_MS = "0"
    }
  })
})

describe("Kiro models and catalog", () => {
  test("kiroRateOf reads credit multipliers only", () => {
    expect(kiroRateOf({ rateMultiplier: 2, rateUnit: "credit" })).toBe(2)
    expect(kiroRateOf({ rateMultiplier: 0.5, rateUnit: "CREDIT" })).toBe(0.5)
    expect(kiroRateOf({ rateMultiplier: 2, rateUnit: "token" })).toBeUndefined()
    expect(
      kiroRateOf({ rateMultiplier: 0, rateUnit: "credit" }),
    ).toBeUndefined()
    expect(
      kiroRateOf({ rateMultiplier: -1, rateUnit: "credit" }),
    ).toBeUndefined()
    expect(kiroRateOf({ rateUnit: "credit" })).toBeUndefined()
  })

  test("API keys list models through the control plane with pagination", async () => {
    const calls: Array<{
      url: URL
      headers: Record<string, string>
      body: unknown
    }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      const body = JSON.parse(String(init.body ?? "{}"))
      calls.push({
        url,
        headers: init.headers as Record<string, string>,
        body,
      })
      if (body.nextToken === "p2") {
        return jsonResponse({
          models: [
            {
              modelId: "claude-sonnet-5.5",
              modelName: "Claude Sonnet 5.5",
              tokenLimits: {
                maxInputTokens: 1_000_000,
                maxOutputTokens: 64_000,
              },
              supportedInputTypes: ["TEXT", "IMAGE"],
            },
          ],
        })
      }
      return jsonResponse({
        models: [
          {
            modelId: "claude-opus-5.5",
            modelName: "Claude Opus 5.5",
            tokenLimits: {
              maxInputTokens: 1_000_000,
              maxOutputTokens: 128_000,
            },
            rateMultiplier: 2,
            rateUnit: "credit",
          },
          { modelId: "auto", modelName: "Auto" },
        ],
        defaultModel: { modelId: "auto" },
        nextToken: "p2",
      })
    }) as unknown as typeof fetch
    const models = await listKiroModels(
      authContext({ tokenType: "API_KEY", token: "ksk_x" }),
    )
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url.pathname).toBe("/")
    expect(calls[0]?.url.search).toBe("?origin=KIRO_CLI")
    expect(calls[0]?.headers["X-Amz-Target"]).toBe(
      "KiroControlPlaneBearerService.ListAvailableModels",
    )
    expect(calls[0]?.headers.tokentype).toBe("API_KEY")
    expect(calls[0]?.body).toEqual({ origin: "KIRO_CLI" })
    expect(calls[1]?.body).toEqual({ origin: "KIRO_CLI", nextToken: "p2" })
    expect(models).toEqual([
      {
        id: "auto",
        name: "Auto",
        context: 0,
        output: 0,
        images: false,
        native: undefined,
      },
      {
        id: "claude-opus-5.5",
        name: "Claude Opus 5.5",
        context: 1_000_000,
        output: 128_000,
        images: false,
        native: undefined,
        rate: 2,
      },
      {
        id: "claude-sonnet-5.5",
        name: "Claude Sonnet 5.5",
        context: 1_000_000,
        output: 64_000,
        images: true,
        native: undefined,
      },
    ])
  })

  test("discoverKiroModels maps catalog metadata and keeps the previous list on failure", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        defaultModel: { modelId: "auto" },
        models: [
          {
            modelId: "auto",
            modelName: "Auto",
            tokenLimits: { maxInputTokens: 200_000, maxOutputTokens: 64_000 },
            supportedInputTypes: ["TEXT", "IMAGE"],
            rateMultiplier: 1.5,
            rateUnit: "credit",
            additionalModelRequestFieldsSchema: {
              type: "object",
              properties: {
                thinking: {
                  type: "object",
                  properties: {
                    type: { type: "string", enum: ["adaptive", "disabled"] },
                  },
                },
                output_config: {
                  type: "object",
                  properties: {
                    effort: {
                      type: "string",
                      enum: ["low", "medium", "high", "xhigh", "max"],
                    },
                  },
                },
              },
            },
          },
          {
            modelId: "glm-5",
            modelName: "GLM 5",
            tokenLimits: { maxInputTokens: 100_000, maxOutputTokens: 32_000 },
            additionalModelRequestFieldsSchema: {
              type: "object",
              properties: {
                reasoning: {
                  type: "object",
                  properties: {
                    effort: { type: "string", enum: ["low", "high"] },
                  },
                },
              },
            },
          },
        ],
      })) as unknown as typeof fetch
    const connection = kiroConnection()
    const mapped = await discoverKiroModels(connection)
    expect(mapped).toEqual([
      {
        publicId: "auto",
        upstreamId: "auto",
        name: "Auto",
        vendor: "kiro",
        endpoints: ["messages"],
        enabled: true,
        pickerEnabled: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        metadata: {
          contextWindow: 200_000,
          outputLimit: 64_000,
          supportsImages: true,
          reasoning: true,
          kiroNative: {
            path: "output_config",
            levels: ["low", "medium", "high", "xhigh", "max"],
            adaptive: true,
          },
          kiroRate: 1.5,
        },
      },
      {
        publicId: "glm-5",
        upstreamId: "glm-5",
        name: "GLM 5",
        vendor: "kiro",
        endpoints: ["messages"],
        enabled: true,
        pickerEnabled: true,
        efforts: ["low", "high"],
        metadata: {
          contextWindow: 100_000,
          outputLimit: 32_000,
          reasoning: true,
          kiroNative: {
            path: "reasoning",
            levels: ["low", "high"],
            adaptive: false,
          },
        },
      },
    ])
    expect(kiroNativeSettingsFor("glm-5")).toEqual({
      path: "reasoning",
      levels: ["low", "high"],
      adaptive: false,
    })
    // a failed discovery keeps the connection's last list
    globalThis.fetch = (async () =>
      jsonResponse({ message: "boom" }, 500)) as unknown as typeof fetch
    expect(
      await discoverKiroModels(kiroConnection({}, { models: mapped })),
    ).toBe(mapped)
    expect(await discoverKiroModels(connection)).toEqual(
      getKiroFallbackModels(),
    )
  })

  test("the request-time catalog caches per connection, profile and region", async () => {
    let calls = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname !== "/List-Available-Models")
        throw new Error("unexpected " + url)
      calls++
      return jsonResponse({
        models: [
          {
            modelId: "claude-sonnet-4.5",
            modelName: "Claude Sonnet 4.5",
            additionalModelRequestFieldsSchema: {
              type: "object",
              properties: {
                reasoning: {
                  type: "object",
                  properties: {
                    effort: { type: "string", enum: ["low", "high"] },
                  },
                },
              },
            },
          },
        ],
      })
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const auth = authContext()
    const catalog = await loadKiroModelCatalog(connection, auth)
    expect(catalog.get("claude-sonnet-4.5")).toEqual({
      path: "reasoning",
      levels: ["low", "high"],
      adaptive: false,
    })
    await loadKiroModelCatalog(connection, auth)
    expect(calls).toBe(1)
    await loadKiroModelCatalog(
      connection,
      authContext({ region: "eu-central-1" }),
    )
    expect(calls).toBe(2)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "enabled" }, output_config: { effort: "low" } },
        "claude-opus-5.5",
      ),
    ).toBe(10_000)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "enabled" }, output_config: { effort: "medium" } },
        "claude-opus-5.5",
      ),
    ).toBe(20_000)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "enabled" }, output_config: { effort: "high" } },
        "claude-opus-5.5",
      ),
    ).toBe(30_000)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "enabled" } },
        "claude-opus-5.5",
      ),
    ).toBe(20_000)
    expect(
      kiroThinkingBudgetFor(
        { thinking: { type: "disabled" } },
        "claude-opus-5.5",
      ),
    ).toBe(0)
  })
})

describe("Kiro usage and quota", () => {
  test("readKiroUsage parses a free account's trial and credits windows", () => {
    const PROFILE = "arn:aws:codewhisperer:us-east-1:111111111111:profile/TEST"
    const FREE = {
      subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
      userInfo: { email: "me@example.com" },
      usageBreakdownList: [
        {
          displayName: "Credit",
          displayNamePlural: "Credits",
          currentUsageWithPrecision: 12.5,
          usageLimitWithPrecision: 50,
          nextDateReset: 1790000000,
          freeTrialInfo: {
            freeTrialStatus: "ACTIVE",
            currentUsageWithPrecision: 100,
            usageLimitWithPrecision: 500,
            freeTrialExpiry: 1791000000,
          },
        },
      ],
    }
    const read: KiroUsageRead = readKiroUsage(FREE)
    expect(read.usage).toEqual({
      plan: "Kiro Free",
      user: "me@example.com",
      windows: [
        {
          name: "Free trial",
          used: 20,
          resetsAt: new Date(1791000000_000).toISOString(),
          display: "100 / 500",
          amount: 100,
          limit: 500,
          unit: "credits",
        },
        {
          name: "Credits",
          used: 25,
          resetsAt: new Date(1790000000_000).toISOString(),
          display: "12.5 / 50",
          amount: 12.5,
          limit: 50,
          unit: "credits",
          span: 30 * 24 * 3600,
        },
      ],
    })
    expect(read.plan?.name).toBe("Credits")
    expect(read.stop?.name).toBe("Credits")
    expect(kiroUsageOf(FREE)).toEqual(read.usage)
    expect(PROFILE).toContain(":profile/")
  })

  test("readKiroUsage separates plan credits and overage when overage is enabled", () => {
    const limits = {
      subscriptionInfo: { subscriptionTitle: "KIRO POWER" },
      userInfo: { email: "dev@corp.example" },
      overageConfiguration: { overageStatus: "ENABLED" },
      nextDateReset: 1796083200,
      usageBreakdownList: [
        {
          displayName: "Credit",
          displayNamePlural: "Credits",
          currentUsageWithPrecision: 2500,
          usageLimitWithPrecision: 2000,
          overageCap: 10000,
          overageCapWithPrecision: 10000,
          currentOverages: 500,
          nextDateReset: 1796083200,
        },
      ],
    }
    const read = readKiroUsage(limits)
    expect(read.usage.plan).toBe("Kiro Power")
    expect(read.usage.windows.map((w) => w.name)).toEqual([
      "Credits",
      "Overage",
    ])
    expect(read.plan).toMatchObject({
      name: "Credits",
      used: 100,
      amount: 2000,
      limit: 2000,
      aside: true,
      display: "2000 / 2000",
    })
    expect(read.stop).toMatchObject({
      name: "Overage",
      used: 5,
      amount: 500,
      limit: 10000,
      display: "500 / 10000",
    })
    expect(read.plan).not.toHaveProperty("credits")
    // disabled overage keeps a single window, and legacy overageEnabled works
    const disabled = readKiroUsage({
      ...limits,
      overageConfiguration: { overageStatus: "DISABLED" },
    })
    expect(disabled.usage.windows.map((w) => w.name)).toEqual(["Credits"])
    expect(disabled.usage.windows[0]).toMatchObject({
      amount: 2500,
      limit: 2000,
      used: 125,
    })
    const legacy = readKiroUsage({
      ...limits,
      overageConfiguration: { overageEnabled: true },
    })
    expect(legacy.usage.windows.map((w) => w.name)).toEqual([
      "Credits",
      "Overage",
    ])
  })

  test("readKiroUsage lists live bonuses and skips expired or cancelled ones", () => {
    const now = 1_790_000_000_000
    const limits = {
      usageBreakdownList: [
        {
          displayNamePlural: "Credits",
          currentUsageWithPrecision: 0,
          usageLimitWithPrecision: 100,
          bonuses: [
            {
              displayName: "Launch bonus",
              status: "ACTIVE",
              currentUsage: 100,
              usageLimit: 500,
              expiresAt: 1_790_500_000,
            },
            {
              status: "EXHAUSTED",
              currentUsage: 10,
              usageLimit: 10,
              expiresAt: 1_790_500_000,
            },
            {
              status: "CANCELLED",
              currentUsage: 0,
              usageLimit: 10,
              expiresAt: 1_790_500_000,
            },
            {
              status: "ACTIVE",
              currentUsage: 0,
              usageLimit: 10,
              expiresAt: 1_789_000_000,
            },
            {
              status: "PENDING_REVIEW",
              currentUsage: 1,
              usageLimit: 10,
              expiresAt: 1_790_500_000,
            },
          ],
        },
      ],
    }
    const read = readKiroUsage(limits, now)
    const bonuses = read.usage.windows.filter((w) => w.name !== "Credits")
    expect(bonuses).toHaveLength(3)
    expect(bonuses[0]).toMatchObject({
      name: "Launch bonus",
      used: 20,
      display: "100 / 500",
      amount: 100,
      limit: 500,
      aside: true,
      runsOut: 400,
      runsOutAt: new Date(1_790_500_000_000).toISOString(),
    })
    expect(bonuses[1]).toMatchObject({
      name: "Bonus credits",
      display: "10 / 10",
      aside: true,
    })
    expect(bonuses[1]).not.toHaveProperty("runsOut")
    expect(bonuses[2]).toMatchObject({
      display: "1 / 10 · pending review",
      aside: true,
    })
  })

  test("kiroRegionsUsage sums credit regions, marks missing and failed regions", () => {
    const limits = (used: number, overage = false) => ({
      subscriptionInfo: { subscriptionTitle: "KIRO POWER" },
      userInfo: { email: "dev@corp.example" },
      overageConfiguration: {
        overageStatus: overage ? "ENABLED" : "DISABLED",
      },
      nextDateReset: 1796083200,
      usageBreakdownList: [
        {
          displayName: "Credit",
          displayNamePlural: "Credits",
          currentUsageWithPrecision: used,
          usageLimitWithPrecision: 2000,
          overageCap: 10000,
          overageCapWithPrecision: 10000,
          currentOverages: Math.max(0, used - 2000),
          nextDateReset: 1796083200,
        },
      ],
    })
    const reads: Array<KiroRegionRead> = [
      { region: "us-east-1", l: limits(0) },
      { region: "eu-central-1", l: limits(0) },
    ]
    const result: KiroRegionsUsage = kiroRegionsUsage(reads, 1_790_000_000_000)
    expect(result.regions).toEqual([
      {
        region: "us-east-1",
        full: false,
        overage: false,
        resetsAt: 1796083200_000,
      },
      {
        region: "eu-central-1",
        full: false,
        overage: false,
        resetsAt: 1796083200_000,
      },
    ])
    expect(result.missing).toEqual([])
    expect(result.usage.windows.map((w) => w.name)).toEqual([
      "Credits",
      "Credits (us-east-1)",
      "Credits (eu-central-1)",
    ])
    expect(result.usage.windows[0]).toMatchObject({
      name: "Credits",
      amount: 0,
      limit: 4000,
      used: 0,
    })
    const missing = kiroRegionsUsage(
      [
        { region: "us-east-1", l: limits(100) },
        { region: "eu-central-1", missing: true },
      ],
      1_790_000_000_000,
    )
    expect(missing.missing).toEqual(["eu-central-1"])
    expect(missing.usage.windows.map((w) => w.display)).toContain("not enabled")
    const failed = kiroRegionsUsage(
      [
        { region: "us-east-1", error: new Error("boom") },
        { region: "eu-central-1", l: limits(0) },
      ],
      1_790_000_000_000,
    )
    expect(failed.usage.windows.map((w) => w.display)).toContain(
      "couldn't be read",
    )
    const mixed = kiroRegionsUsage(
      [
        { region: "us-east-1", l: limits(2500, true) },
        { region: "eu-central-1", l: limits(0) },
      ],
      1_790_000_000_000,
    )
    expect(mixed.usage.windows.map((w) => w.name)).toContain(
      "Credits + overage",
    )
    expect(mixed.regions.map((r: KiroRegionStateSummary) => r.overage)).toEqual(
      [true, false],
    )
  })

  test("fetchKiroQuota maps a single-region social account's windows", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === "/Get-Usage-Limits")
        return jsonResponse({
          subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
          userInfo: { email: "me@example.com" },
          nextDateReset: 1790000000,
          usageBreakdownList: [
            {
              displayNamePlural: "Credits",
              currentUsageWithPrecision: 12.5,
              usageLimitWithPrecision: 50,
              nextDateReset: 1790000000,
              freeTrialInfo: {
                freeTrialStatus: "ACTIVE",
                currentUsageWithPrecision: 100,
                usageLimitWithPrecision: 500,
                freeTrialExpiry: 1791000000,
              },
            },
          ],
        })
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const snapshot = await fetchKiroQuota(connection)
    expect(snapshot.provider).toBe("kiro")
    expect(snapshot.unlimited).toBe(false)
    expect(snapshot.allowance?.state).toBe("known")
    expect(snapshot.allowance?.windows.map((w) => w.id)).toEqual([
      "free-trial",
      "monthly",
    ])
    expect(snapshot.allowance?.windows[0]).toMatchObject({
      id: "free-trial",
      used: 0.2,
      remaining: 400,
      total: 500,
      unit: "credits",
      resetsAtMs: 1791000000_000,
    })
    expect(snapshot.allowance?.windows[1]).toMatchObject({
      id: "monthly",
      used: 0.25,
      remaining: 37.5,
      total: 50,
      spanMs: 30 * 24 * 3600 * 1000,
      resetsAtMs: 1790000000_000,
    })
    expect(snapshot.details?.["kiro"]).toMatchObject({
      plan: "Kiro Free",
      user: "me@example.com (Google)",
    })
  })

  test("fetchKiroQuota reads dual-region Identity Center accounts and API keys", async () => {
    const limits = (used: number) => ({
      subscriptionInfo: { subscriptionTitle: "KIRO POWER" },
      userInfo: { email: "dev@corp.example" },
      nextDateReset: 1796083200,
      usageBreakdownList: [
        {
          displayNamePlural: "Credits",
          currentUsageWithPrecision: used,
          usageLimitWithPrecision: 2000,
          nextDateReset: 1796083200,
        },
      ],
    })
    const urls: Array<string> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      urls.push(`${url.hostname}${url.pathname}?${url.searchParams}`)
      if (url.pathname === "/Get-Usage-Limits")
        return jsonResponse(
          limits(url.hostname.includes("eu-central") ? 0 : 100),
        )
      if (url.hostname.startsWith("management.")) {
        const target = (init.headers as Record<string, string>)["X-Amz-Target"]
        if (target === "AmazonCodeWhispererService.GetUsageLimits")
          return jsonResponse(limits(10))
        if (target === "AmazonCodeWhispererService.GetProfile")
          return jsonResponse({ profile: { arn: PROFILE } })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const idc = kiroConnection({
      method: "idc",
      loginProvider: "Enterprise",
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
    })
    const snapshot = await fetchKiroQuota(idc)
    expect(snapshot.allowance?.windows.map((w) => w.id).sort()).toEqual([
      "credits-eu-central-1",
      "credits-us-east-1",
      "monthly",
    ])
    expect(snapshot.details?.["kiro"]).toMatchObject({
      plan: "Kiro Power",
      user: "dev@corp.example (Enterprise)",
    })
    expect(
      (snapshot.details?.["kiro"] as { regions: Array<unknown> }).regions,
    ).toHaveLength(2)

    urls.length = 0
    const key = kiroConnection({
      method: "apikey",
      access: "ksk_x",
      loginProvider: "",
      profile: PROFILE,
      refresh: "",
      expires: 0,
    })
    const keySnapshot = await fetchKiroQuota(key)
    expect(keySnapshot.allowance?.windows.map((w) => w.id)).toEqual(["monthly"])
    expect(
      urls.some((url) => url.startsWith("management.us-east-1.kiro.dev/?")),
    ).toBe(true)
    expect((keySnapshot.details?.["kiro"] as { user?: string }).user).toBe(
      "dev@corp.example",
    )
  })
})

describe("Kiro search", () => {
  test("hostedSearch validates the web_search declaration", () => {
    expect(hostedSearch({})).toBeNull()
    const valid = hostedSearch({
      tools: [{ type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME, max_uses: 3 }],
    })
    expect(valid).toMatchObject({ uses: 3, allowed: [], blocked: [] })
    expect(
      hostedSearch({
        tools: [
          { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME, max_uses: 99 },
        ],
      }),
    ).toMatchObject({ uses: KIRO_SEARCH_USES })
    expect(
      hostedSearch({
        tools: [
          {
            type: KIRO_SEARCH_TYPE,
            name: KIRO_SEARCH_NAME,
            allowed_domains: [" example.com ", "*.docs.example.com"],
          },
        ],
      }),
    ).toMatchObject({
      allowed: ["example.com", "*.docs.example.com"],
      blocked: [],
    })
    const errors = [
      { type: "web_search_2024", name: KIRO_SEARCH_NAME },
      { type: KIRO_SEARCH_TYPE, name: "other" },
      { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME, user_location: {} },
      {
        type: KIRO_SEARCH_TYPE,
        name: KIRO_SEARCH_NAME,
        allowed_domains: ["a.com"],
        blocked_domains: ["b.com"],
      },
      { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME, max_uses: 0 },
      { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME, max_uses: 1.5 },
    ]
    for (const tool of errors) {
      const result: KiroHostedSearchResult = hostedSearch({ tools: [tool] })
      expect(result && "error" in result).toBe(true)
    }
    expect(
      hostedSearch({
        tools: [
          { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME },
          { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME },
        ],
      }),
    ).toMatchObject({
      error: "web_search is offered more than once",
    })
    expect(
      hostedSearch({
        tools: [
          { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME },
          { name: "web_search", input_schema: { type: "object" } },
        ],
      }),
    ).toMatchObject({
      error:
        "two tools are named web_search: the hosted web search and another",
    })
  })

  test("domain matching follows Anthropic host, subdomain and path rules", () => {
    expect(inKiroDomain(new URL("https://example.com/a"), "example.com")).toBe(
      true,
    )
    expect(
      inKiroDomain(new URL("https://docs.example.com/a"), "example.com"),
    ).toBe(true)
    expect(
      inKiroDomain(new URL("https://docs.example.com/a"), "*.example.com"),
    ).toBe(true)
    expect(
      inKiroDomain(new URL("https://badexample.com/a"), "example.com"),
    ).toBe(false)
    expect(
      inKiroDomain(new URL("https://example.com/docs/a"), "example.com/docs"),
    ).toBe(true)
    expect(
      inKiroDomain(new URL("https://example.com/blog/a"), "example.com/docs"),
    ).toBe(false)
  })

  test("kiroSearchAnswer parses MCP results, filters domains and reports errors", () => {
    const hosted = {
      tool: {},
      uses: 3,
      allowed: [],
      blocked: [],
    }
    const hit = (n: number, over: Record<string, unknown> = {}) => ({
      title: `Page ${n}`,
      url: `https://example${n}.com/a`,
      snippet: `snippet ${n}`,
      publishedDate: "2026-10-01",
      ...over,
    })
    const mcp = (results: Array<unknown>) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ results, totalResults: results.length }),
            },
          ],
        },
      })
    const parsed = kiroSearchAnswer(
      mcp([hit(1), hit(2)]),
      hosted,
    ) as KiroSearchResult
    expect(parsed.results).toHaveLength(2)
    expect(parsed.results[0]).toEqual({
      type: "web_search_result",
      title: "Page 1",
      url: "https://example1.com/a",
      encrypted_content: "",
      page_age: "2026-10-01",
    })
    expect(parsed.text).toContain("[1] Page 1\nURL: https://example1.com/a")
    expect(parsed.text).toContain("snippet 1")
    const filtered = kiroSearchAnswer(
      mcp([
        hit(1),
        hit(2, { url: "ftp://example2.com/a" }),
        hit(3, { url: "not a url" }),
        hit(4),
      ]),
      { ...hosted, blocked: ["example4.com"] },
    ) as KiroSearchResult
    expect(filtered.results.map((r) => r.title)).toEqual(["Page 1"])
    expect((kiroSearchAnswer(mcp([]), hosted) as KiroSearchResult).text).toBe(
      "No results.",
    )
    const many = Array.from({ length: 25 }, (_, i) => hit(i))
    expect(
      (kiroSearchAnswer(mcp(many), hosted) as KiroSearchResult).results,
    ).toHaveLength(20)
    const failures: Array<[string, string]> = [
      ["not json", "the search's answer wasn't JSON"],
      [
        JSON.stringify({ error: { message: "Bearer secret" } }),
        "the search failed: Bearer …",
      ],
      [
        JSON.stringify({
          result: { isError: true, content: [{ type: "text", text: "bad" }] },
        }),
        "the search failed: bad",
      ],
      [
        JSON.stringify({
          result: { content: [{ type: "text", text: "not json" }] },
        }),
        "the search's answer wasn't one it reads",
      ],
      [
        JSON.stringify({
          result: { content: [{ type: "text", text: "{}" }] },
        }),
        "the search's answer had no results list",
      ],
      [
        JSON.stringify({
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ results: [], error: "nope" }),
              },
            ],
          },
        }),
        "the search failed: nope",
      ],
    ]
    for (const [text, message] of failures) {
      const answer: KiroSearchFailure = kiroSearchAnswer(
        text,
        hosted,
      ) as KiroSearchFailure
      expect(answer).toEqual({ code: "unavailable", why: message })
    }
    // a string result is parsed too
    const stringResult = kiroSearchAnswer(
      JSON.stringify({
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ results: [hit(9)] }),
            },
          ],
        },
      }),
      hosted,
    ) as KiroSearchResult
    expect(stringResult.results[0]?.title).toBe("Page 9")
  })

  test("kiroWebSearch calls InvokeMCP, handles statuses and redacts secrets", async () => {
    const hosted = {
      tool: {},
      uses: 3,
      allowed: [],
      blocked: [],
    }
    const calls: Array<{ url: string; headers: Headers; body: unknown }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      calls.push({
        url: String(input),
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)),
      })
      return jsonResponse({
        jsonrpc: "2.0",
        id: "1",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                results: [
                  {
                    title: "Page",
                    url: "https://example.com/a",
                    snippet: "s",
                  },
                ],
              }),
            },
          ],
        },
      })
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const answer = (await kiroWebSearch(
      connection,
      authContext(),
      "magpie release",
      hosted,
    )) as KiroSearchResult
    expect(answer.results).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://runtime.us-east-1.kiro.dev/")
    expect(calls[0]?.headers.get("x-amz-target")).toBe(
      "AmazonCodeWhispererStreamingService.InvokeMCP",
    )
    expect(calls[0]?.headers.get("x-amzn-kiro-profile-arn")).toBe(PROFILE)
    expect(calls[0]?.body).toEqual({
      jsonrpc: "2.0",
      id: "1",
      method: "tools/call",
      profileArn: PROFILE,
      params: { name: "web_search", arguments: { query: "magpie release" } },
    })
    globalThis.fetch = (async () =>
      new Response("{}", { status: 403 })) as unknown as typeof fetch
    expect(await kiroWebSearch(connection, authContext(), "q", hosted)).toEqual(
      { status: 403 },
    )
    globalThis.fetch = (async () =>
      new Response("{}", { status: 429 })) as unknown as typeof fetch
    expect(
      await kiroWebSearch(connection, authContext(), "q", hosted),
    ).toMatchObject({ code: "too_many_requests" })
    globalThis.fetch = (async () =>
      new Response("x".repeat((1 << 20) + 1), {
        status: 200,
      })) as unknown as typeof fetch
    expect(
      await kiroWebSearch(connection, authContext(), "q", hosted),
    ).toMatchObject({
      code: "unavailable",
      why: "the search's answer was too long",
    })
    globalThis.fetch = (async () => {
      throw new Error("failed with Bearer abc123 and ksk_secretsecret")
    }) as unknown as typeof fetch
    const unreachable = (await kiroWebSearch(
      connection,
      authContext(),
      "q",
      hosted,
    )) as KiroSearchFailure
    expect(unreachable.why).toContain("the search service couldn't be reached")
    expect(unreachable.why).not.toContain("abc123")
    expect(unreachable.why).not.toContain("ksk_secretsecret")
  })

  test("search cache, failure text and secret redaction", () => {
    expect(KIRO_SEARCH_SPEC.name).toBe(KIRO_SEARCH_NAME)
    expect(
      KIRO_SEARCH_SPEC.inputSchema.json.properties[KIRO_SEARCH_PURPOSE],
    ).toBeDefined()
    expect(KIRO_SEARCH_TYPE).toBe("web_search_20250305")
    expect(KIRO_SEARCH_QUERY).toBe(200)
    const redacted = kiroSecretless(
      "Bearer abc ksk_1234567890 aoa_12345678 " + "x".repeat(300),
    )
    expect(redacted).toHaveLength(200)
    expect(redacted.startsWith("Bearer … … … ")).toBe(true)
    expect(redacted).not.toContain("abc")
    expect(redacted).not.toContain("ksk_")
    expect(kiroSecretless("x".repeat(300))).toHaveLength(200)
    expect(kiroSearchFailedText("invalid_tool_input")).toContain(
      "missing or not text",
    )
    expect(kiroSearchFailedText("unknown")).toContain("unknown")
    keepKiroSearched("id-1", "kept text")
    expect(kiroSearchedText("id-1")).toBe("kept text")
    expect(kiroSearchedResultText({ tool_use_id: "id-1", content: [] })).toBe(
      "kept text",
    )
    expect(
      kiroSearchedResultText({ tool_use_id: "missing", content: [] }),
    ).toBe("No results.")
    expect(
      kiroSearchedResultText({
        tool_use_id: "missing-2",
        content: [
          { title: "T", url: "https://example.com", page_age: "2026-10-01" },
          { url: "https://example2.com" },
          { not: "a result" },
        ],
      }),
    ).toBe(
      "[1] T\nURL: https://example.com\nPublished: 2026-10-01\n\n[2] https://example2.com\nURL: https://example2.com",
    )
    resetKiroSearchCacheForTest()
    expect(kiroSearchedText("id-1")).toBeUndefined()
  })
})

describe("Kiro auth, import and local sign-ins", () => {
  test("entryOfKiroSignIn reads social, Builder ID, Enterprise and external IdP shapes", () => {
    const social = entryOfKiroSignIn({
      email: "me@example.com (Google)",
      refreshToken: "r1",
      provider: "Google",
    })
    expect(social.email).toBe("me@example.com")
    expect(social.c).toMatchObject({
      refresh: "r1",
      method: "social",
      loginProvider: "Google",
      region: "us-east-1",
      builderID: false,
    })
    const builder = entryOfKiroSignIn({
      refreshToken: "r2",
      clientId: "c1",
      clientSecret: "s1",
      provider: "BuilderId",
    })
    expect(builder.c).toMatchObject({
      method: "idc",
      loginProvider: "BuilderId",
      region: "us-east-1",
      clientId: "c1",
      clientSecret: "s1",
      builderID: true,
    })
    const enterprise = entryOfKiroSignIn({
      refreshToken: "r3",
      clientId: "c2",
      clientSecret: "s2",
      provider: "Enterprise",
      region: "eu-central-1",
      expiresAt: 1_800_000_000,
    })
    expect(enterprise.c).toMatchObject({
      method: "idc",
      loginProvider: "Enterprise",
      region: "eu-central-1",
      builderID: false,
      expires: 1_800_000_000_000,
    })
    const start = entryOfKiroSignIn({
      refreshToken: "r4",
      authMethod: "IdC",
      startUrl: KIRO_BUILDER_ID_START,
      expiresAt: "2030-01-01T00:00:00.000Z",
    })
    expect(start.c).toMatchObject({
      method: "idc",
      loginProvider: "BuilderId",
      builderID: true,
      expires: Date.parse("2030-01-01T00:00:00.000Z"),
    })
    const awsStart = entryOfKiroSignIn({
      refreshToken: "r5",
      auth: "IdC",
      issuer_url: "https://start.example.com",
      idcRegion: "eu-central-1",
      scopes: ["openid", "profile"],
    })
    expect(awsStart.c).toMatchObject({
      method: "idc",
      loginProvider: "Enterprise",
      region: "eu-central-1",
      scope: "openid profile",
    })
    const socialMethod = entryOfKiroSignIn({
      refreshToken: "r6",
      authMethod: "social",
      access_token: "a6",
    })
    expect(socialMethod.c).toMatchObject({
      method: "social",
      access: "a6",
    })
    const external = entryOfKiroSignIn({
      refreshToken: "r",
      provider: "external_idp",
    })
    expect(external.error).toContain("company's own identity provider")
    const unknown = entryOfKiroSignIn({
      refreshToken: "r",
      provider: "Mystery",
    })
    expect(unknown.error).toContain("Kiro has no sign-in with")
    const badRegion = entryOfKiroSignIn({
      refreshToken: "r",
      clientId: "c",
      clientSecret: "s",
      provider: "Enterprise",
      region: "not-a-region",
    })
    expect(badRegion.error).toContain("isn't an AWS region")
  })

  test("parseKiroImportTexts walks arrays, exports, credentials wrappers and registrations", () => {
    const entries: Array<KiroImportEntry> = parseKiroImportTexts([
      JSON.stringify([
        { email: "a@example.com", refreshToken: "r1", provider: "Google" },
        { email: "b@example.com", refreshToken: "r2", provider: "Github" },
      ]),
      JSON.stringify({
        accounts: [
          {
            email: "c@example.com",
            provider: "Enterprise",
            credentials: { refreshToken: "r3", clientId: "c3" },
          },
        ],
      }),
      JSON.stringify({ clientId: "reg-c", clientSecret: "reg-s" }),
      JSON.stringify({
        "kiro#1": {
          type: "oauth",
          refreshToken: "r4",
          provider: "Enterprise",
        },
        "other#2": { type: "oauth", refreshToken: "not-kiro" },
      }),
    ])
    expect(entries.map((entry) => entry.email)).toEqual([
      "a@example.com",
      "b@example.com",
      "c@example.com",
      "",
    ])
    expect(entries.map((entry) => entry.c?.refresh)).toEqual([
      "r1",
      "r2",
      "r3",
      "r4",
    ])
    // the single registration is shared with Identity Center entries lacking a client
    expect(entries[2]?.c).toMatchObject({
      clientId: "c3",
      clientSecret: "",
    })
    expect(entries[3]?.c).toMatchObject({
      clientId: "reg-c",
      clientSecret: "reg-s",
      method: "idc",
    })
    expect(entries[0]?.c?.clientId).toBe("")
    expect(parseKiroImportTexts(["not json"])).toEqual([
      { error: "not JSON", email: "" },
    ])
    expect(parseKiroImportTexts([JSON.stringify({ hello: "world" })])).toEqual([
      { error: "no Kiro sign-in in it (no refreshToken)", email: "" },
    ])
  })

  test("importKiroSignIn renews social and AWS sign-ins and names them by Kiro's email", async () => {
    const seen: Array<{ url: string; body: unknown; ua?: string }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = String(input)
      const headers = new Headers(init.headers)
      if (url === kiroRefreshUrl("us-east-1")) {
        seen.push({
          url,
          body: JSON.parse(String(init.body)),
          ua: headers.get("user-agent") ?? undefined,
        })
        return jsonResponse({
          accessToken: "new-access",
          refreshToken: "r2",
          expiresIn: 3600,
          profileArn: PROFILE,
        })
      }
      if (url.startsWith("https://management.")) {
        const target = headers.get("x-amz-target")
        if (target === "AmazonCodeWhispererService.GetProfile")
          return jsonResponse({ profile: { arn: EU_PROFILE } })
        if (url.includes("/Get-Usage-Limits")) {
          seen.push({ url, body: null })
          return jsonResponse({
            subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
            userInfo: { email: "real@example.com" },
          })
        }
      }
      if (url.startsWith("https://oidc.eu-central-1.amazonaws.com/token")) {
        seen.push({ url, body: JSON.parse(String(init.body)) })
        return jsonResponse({
          accessToken: "idc-access",
          refreshToken: "idc-r2",
          expiresIn: 3600,
        })
      }
      if (url.includes("/List-Available-Profiles")) {
        return jsonResponse({
          profiles: [{ arn: PROFILE }, { arn: EU_PROFILE }],
        })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const google = entryOfKiroSignIn({
      email: "typo@example.com",
      refreshToken: "r1",
      provider: "Google",
      expiresAt: Date.now() - 1000,
    })
    const imported: ImportedKiroSignIn = await importKiroSignIn(google)
    expect(imported.stored).toMatchObject({
      access: "new-access",
      refresh: "r2",
      method: "social",
      loginProvider: "Google",
      region: "us-east-1",
      profile: PROFILE,
    })
    expect(imported.stored.expires).toBeGreaterThan(Date.now() + 50 * 60_000)
    expect(imported.who).toEqual({
      profile: PROFILE,
      email: "real@example.com",
      plan: "Kiro Pro",
    })
    expect(imported.accountName).toBe("real@example.com (Google)")
    expect(seen[0]?.body).toEqual({ refreshToken: "r1" })
    expect(seen[0]?.ua).toBe(KIRO_UA_DESKTOP)

    const enterprise = entryOfKiroSignIn({
      refreshToken: "er1",
      clientId: "c1",
      clientSecret: "s1",
      provider: "Enterprise",
      region: "eu-central-1",
      expiresAt: Date.now() - 1000,
    })
    const idc = await importKiroSignIn(enterprise)
    expect(idc.stored).toMatchObject({
      access: "idc-access",
      refresh: "idc-r2",
      method: "idc",
      region: "eu-central-1",
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      profile: PROFILE,
    })
    expect(idc.accountName).toBe("real@example.com (IAM Identity Center)")
    expect(seen.some((call) => call.url.includes("/token"))).toBe(true)

    // missing AWS client and refused refresh tokens produce clear errors
    const noClient = entryOfKiroSignIn({
      refreshToken: "r",
      provider: "Enterprise",
      expiresAt: Date.now() - 1000,
    })
    await expect(importKiroSignIn(noClient)).rejects.toThrow(
      "an AWS Builder ID or IAM Identity Center sign-in is renewed with the client it was registered with",
    )
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
      })) as unknown as typeof fetch
    await expect(
      importKiroSignIn(
        entryOfKiroSignIn({
          refreshToken: "r",
          provider: "Google",
          expiresAt: Date.now() - 1000,
        }),
      ),
    ).rejects.toThrow(
      "Kiro refused its refresh token: it has expired, been revoked, or been replaced by a newer one where it came from; sign in there again and export it once more",
    )
    await expect(
      importKiroSignIn(
        entryOfKiroSignIn({
          refreshToken: "r",
          clientId: "c",
          clientSecret: "s",
          provider: "Enterprise",
          expiresAt: Date.now() - 1000,
        }),
      ),
    ).rejects.toThrow(
      "AWS refused its refresh token or its client: one has expired or been revoked; sign in again where it came from and export it once more",
    )
    globalThis.fetch = (async () =>
      new Response("{}", { status: 503 })) as unknown as typeof fetch
    await expect(
      importKiroSignIn(
        entryOfKiroSignIn({
          refreshToken: "r",
          provider: "Google",
          expiresAt: Date.now() - 1000,
        }),
      ),
    ).rejects.toThrow("refreshing Kiro's sign-in: 503 Service Unavailable")
  })

  test("whoIsKiro reads the profile and usage plan for API keys and OAuth sign-ins", async () => {
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      const headers = init.headers as Record<string, string>
      if (headers["X-Amz-Target"] === "AmazonCodeWhispererService.GetProfile") {
        return url.hostname.includes("eu-central-1") ?
            jsonResponse({ profile: { arn: EU_PROFILE } })
          : jsonResponse({ message: "no" }, 400)
      }
      if (
        headers["X-Amz-Target"] === "AmazonCodeWhispererService.GetUsageLimits"
      )
        return jsonResponse({
          subscriptionInfo: { subscriptionTitle: "KIRO PRO+" },
          userInfo: { email: "key@example.com" },
        })
      if (url.pathname === "/Get-Usage-Limits")
        return jsonResponse({
          subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
          userInfo: { email: "me@example.com" },
        })
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    expect(
      await whoIsKiro(
        storedCredential({
          method: "apikey",
          profile: "",
          access: "ksk_x",
        }),
      ),
    ).toEqual({
      profile: EU_PROFILE,
      email: "key@example.com",
      plan: "Kiro Pro+",
    })
    expect(await whoIsKiro(storedCredential())).toEqual({
      profile: PROFILE,
      email: "me@example.com",
      plan: "Kiro Free",
    })
    globalThis.fetch = (async () =>
      jsonResponse({ message: "boom" }, 500)) as unknown as typeof fetch
    expect(await whoIsKiro(storedCredential())).toEqual({
      profile: PROFILE,
      email: "",
      plan: "",
    })
  })

  test("refreshKiroStoredCredential renews each sign-in kind and maps refusals", async () => {
    const calls: Array<{ url: string; body: unknown; headers: Headers }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      calls.push({
        url: String(input),
        body: String(init.body),
        headers: new Headers(init.headers),
      })
      return jsonResponse({
        accessToken: "new",
        refreshToken: "r2",
        expiresIn: 3600,
        profileArn: PROFILE,
      })
    }) as unknown as typeof fetch
    const social = await refreshKiroStoredCredential(storedCredential(), "r1")
    expect(social).toMatchObject({
      access: "new",
      refresh: "r2",
      method: "social",
      profile: PROFILE,
    })
    expect(calls[0]?.url).toBe(kiroRefreshUrl("us-east-1"))
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ refreshToken: "r1" })
    expect(calls[0]?.headers.get("user-agent")).toBe(KIRO_UA_DESKTOP)

    const idc = await refreshKiroStoredCredential(
      storedCredential({
        method: "idc",
        clientId: "c1",
        clientSecret: "s1",
        region: "eu-central-1",
      }),
      "r1",
    )
    expect(idc).toMatchObject({ access: "new", refresh: "r2" })
    expect(calls[1]?.url).toBe("https://oidc.eu-central-1.amazonaws.com/token")
    expect(JSON.parse(String(calls[1]?.body))).toEqual({
      clientId: "c1",
      clientSecret: "s1",
      refreshToken: "r1",
      grantType: "refresh_token",
    })

    const external = await refreshKiroStoredCredential(
      storedCredential({
        method: "external-idp",
        tokenURL: "https://issuer.example/v1/token",
        clientId: "c1",
        scope: "openid profile",
      }),
      "r1",
    )
    expect(external).toMatchObject({ access: "new", refresh: "r2" })
    expect(calls[2]?.url).toBe("https://issuer.example/v1/token")
    expect(calls[2]?.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    )
    expect(
      Object.fromEntries(new URLSearchParams(String(calls[2]?.body))),
    ).toEqual({
      grant_type: "refresh_token",
      client_id: "c1",
      refresh_token: "r1",
      scope: "openid profile",
    })
    await expect(
      refreshKiroStoredCredential(
        storedCredential({ method: "external-idp", tokenURL: "" }),
        "r1",
      ),
    ).rejects.toThrow(KIRO_EXPIRED + " with `kiro-cli login`")
    await expect(
      refreshKiroStoredCredential(storedCredential(), ""),
    ).rejects.toThrow(KIRO_EXPIRED_CLI)
    expect(KIRO_EXPIRED).toBe("Kiro's sign-in has expired; sign in again")

    for (const status of [400, 401, 403]) {
      globalThis.fetch = (async () =>
        new Response("{}", { status })) as unknown as typeof fetch
      const err = await refreshKiroStoredCredential(
        storedCredential(),
        "r1",
      ).catch((error: unknown) => error)
      expect(err).toMatchObject({
        message: KIRO_EXPIRED_CLI,
        response: { status: 401 },
      })
    }
    globalThis.fetch = (async () =>
      new Response("{}", { status: 503 })) as unknown as typeof fetch
    await expect(
      refreshKiroStoredCredential(storedCredential(), "r1"),
    ).rejects.toThrow("refreshing Kiro's sign-in: 503 Service Unavailable")
    globalThis.fetch = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    await expect(
      refreshKiroStoredCredential(storedCredential(), "r1"),
    ).rejects.toThrow("refreshing Kiro's sign-in: offline")
    globalThis.fetch = (async () =>
      new Response("not json", { status: 200 })) as unknown as typeof fetch
    await expect(
      refreshKiroStoredCredential(storedCredential(), "r1"),
    ).rejects.toThrow("refreshing Kiro's sign-in: invalid JSON")
    globalThis.fetch = (async () =>
      jsonResponse({ refreshToken: "r2" })) as unknown as typeof fetch
    await expect(
      refreshKiroStoredCredential(storedCredential(), "r1"),
    ).rejects.toThrow(KIRO_EXPIRED_CLI)
  })

  test("kiroRefreshAuth returns a host-mergeable update and skips API keys", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        accessToken: "new-access",
        refreshToken: "r2",
        expiresIn: 3600,
      })) as unknown as typeof fetch
    const connection = createOAuthConnection("kiro", "Kiro")
    applyKiroStoredCredential(
      connection,
      storedCredential({ expires: Date.now() + 1000 }),
    )
    const update = await kiroRefreshAuth(connection, "r1", {})
    expect(update.credentialId).toBe(connection.credentials[0]!.id)
    expect(update.value).toBe("new-access")
    expect(update.context.set.refreshToken).toBe("r2")
    expect(typeof update.context.set.expiresAt).toBe("number")
    const keyConnection = createOAuthConnection("kiro", "Kiro key")
    applyKiroStoredCredential(
      keyConnection,
      storedCredential({ method: "apikey", refresh: "", expires: 0 }),
    )
    const keyUpdate = await kiroRefreshAuth(keyConnection, "", {})
    expect(keyUpdate.value).toBeUndefined()
    expect(keyUpdate.context.set).toEqual({})
  })

  test("stored credentials round-trip through connection context and credential inputs", () => {
    const connection = createOAuthConnection("kiro", "Kiro")
    const stored = storedCredential({
      access: "access-1",
      refresh: "refresh-1",
      expires: 1_900_000_000_000,
      method: "idc",
      loginProvider: "Enterprise",
      region: "us-east-1",
      profile: PROFILE,
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      clientId: "client-1",
      clientSecret: "secret-1",
      source: "kiro-cli",
      dbKey: "kirocli:odic:token",
    })
    const identity: KiroIdentityFields = {
      email: "dev@corp.example",
      plan: "Kiro Power",
    }
    applyKiroStoredCredential(connection, stored, identity)
    expect(connection.credentials[0]?.value).toBe("access-1")
    expect(connection.credentials[0]?.context).toMatchObject({
      method: "idc",
      loginProvider: "Enterprise",
      uid: "enterprise",
      region: "us-east-1",
      profileArn: PROFILE,
      profileArnUsEast1: PROFILE,
      profileArnEuCentral1: EU_PROFILE,
      clientId: "client-1",
      clientSecret: "secret-1",
      source: "kiro-cli",
      dbKey: "kirocli:odic:token",
      email: "dev@corp.example (IAM Identity Center)",
      oauthAccountId: "dev@corp.example (IAM Identity Center)",
      plan: "Kiro Power",
    })
    const roundTrip = kiroStoredFromConnection(connection)
    expect(roundTrip).toMatchObject({
      access: "access-1",
      refresh: "refresh-1",
      expires: 1_900_000_000_000,
      method: "idc",
      loginProvider: "Enterprise",
      region: "us-east-1",
      profile: PROFILE,
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      clientId: "client-1",
      clientSecret: "secret-1",
      builderID: false,
      source: "kiro-cli",
      dbKey: "kirocli:odic:token",
    })
    expect(kiroIdentityFromConnection(connection)).toEqual({
      email: "dev@corp.example (IAM Identity Center)",
      accountName: "dev@corp.example (IAM Identity Center)",
      plan: "Kiro Power",
    })
    expect(
      kiroCredentialsInput(stored, {
        email: "dev@corp.example",
        accountName: "dev@corp.example (IAM Identity Center)",
        plan: "Kiro Power",
      }),
    ).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: 1_900_000_000_000,
      method: "idc",
      loginProvider: "Enterprise",
      uid: "enterprise",
      region: "us-east-1",
      profileArn: PROFILE,
      profileArnUsEast1: PROFILE,
      profileArnEuCentral1: EU_PROFILE,
      clientId: "client-1",
      clientSecret: "secret-1",
      source: "kiro-cli",
      dbKey: "kirocli:odic:token",
      email: "dev@corp.example (IAM Identity Center)",
      accountId: "dev@corp.example (IAM Identity Center)",
      plan: "Kiro Power",
    })
    // method defaults from the presence of a refresh token
    const legacy = createOAuthConnection("kiro", "Legacy")
    legacy.credentials[0]!.value = "tok"
    legacy.credentials[0]!.context = { refreshToken: "r" }
    expect(kiroStoredFromConnection(legacy).method).toBe("social")
    legacy.credentials[0]!.context = {}
    expect(kiroStoredFromConnection(legacy).method).toBe("apikey")
    // a connection without a credential reports an empty access token
    const empty = createOAuthConnection("kiro", "Empty")
    empty.credentials = []
    expect(kiroStoredFromConnection(empty).access).toBe("")
  })

  test("OAuth start, advance and exchange run the social and Builder ID hops", async () => {
    const start: KiroOAuthStart = createKiroOAuthStart()
    const url = new URL(start.authUrl)
    expect(url.origin + url.pathname).toBe(`${KIRO_PORTAL}/signin`)
    expect(url.searchParams.get("state")).toBe(start.state)
    expect(url.searchParams.get("code_challenge")).toBe(
      start.pkce.codeChallenge,
    )
    expect(url.searchParams.get("code_challenge_method")).toBe("S256")
    expect(url.searchParams.get("redirect_uri")).toBe(start.redirectUri)
    expect(url.searchParams.get("redirect_from")).toBe("KiroIDE")
    expect(start.redirectUri).toBe(`http://localhost:${KIRO_CALLBACK_PORT}`)

    const flow: OAuthPendingFlow = {
      id: "flow-1",
      provider: "kiro",
      label: "Kiro",
      status: "pending",
      expiresAt: Date.now() + 600_000,
      state: start.state,
      pkce: start.pkce,
      redirectUri: start.redirectUri,
    }
    const registerCalls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      if (url.pathname === "/client/register") {
        registerCalls.push({
          url: String(input),
          body: JSON.parse(String(init.body)),
        })
        return jsonResponse({
          clientId: "aws-client",
          clientSecret: "aws-secret",
        })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    // Google and GitHub are single-hop pastes; other options continue at AWS
    expect(
      await advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?code=c&state=${start.state}&login_option=google`,
      ),
    ).toBeUndefined()
    expect(await advanceKiroOAuth(flow, "not a url")).toBeUndefined()
    const callback = new URLSearchParams({
      state: start.state,
      login_option: "builderid",
      issuer_url: KIRO_BUILDER_ID_START,
      idc_region: "us-east-1",
    })
    const advanced = await advanceKiroOAuth(
      flow,
      `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${callback}`,
    )
    expect(advanced?.authUrl).toStartWith(
      "https://oidc.us-east-1.amazonaws.com/authorize?",
    )
    const awsUrl = new URL(advanced!.authUrl)
    expect(awsUrl.searchParams.get("client_id")).toBe("aws-client")
    expect(awsUrl.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:49153/oauth/callback",
    )
    expect(awsUrl.searchParams.get("code_challenge_method")).toBe("S256")
    expect(awsUrl.searchParams.get("scopes")).toBe(KIRO_SCOPES.join(","))
    expect(registerCalls).toHaveLength(1)
    expect(registerCalls[0]?.body).toMatchObject({
      clientName: "Kiro IDE",
      issuerUrl: KIRO_BUILDER_ID_START,
      redirectUris: ["http://127.0.0.1/oauth/callback"],
    })
    // repeating the same hop reuses the registered client and pending state
    const again = await advanceKiroOAuth(
      { ...flow, deviceCode: advanced!.deviceCode },
      `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${callback}`,
    )
    expect(again).toEqual(advanced)
    expect(registerCalls).toHaveLength(1)
    await expect(
      advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${new URLSearchParams({ ...Object.fromEntries(callback), state: "wrong" })}`,
      ),
    ).rejects.toThrow("belongs to another sign-in attempt")
    await expect(
      advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${new URLSearchParams({ ...Object.fromEntries(callback), login_option: "external_idp" })}`,
      ),
    ).rejects.toThrow("company's own identity provider")
    await expect(
      advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${new URLSearchParams({ ...Object.fromEntries(callback), login_option: "mystery" })}`,
      ),
    ).rejects.toThrow("doesn't know")
    await expect(
      advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${new URLSearchParams({ ...Object.fromEntries(callback), idc_region: "bad" })}`,
      ),
    ).rejects.toThrow("region AWS doesn't have")
    await expect(
      advanceKiroOAuth(
        flow,
        `http://localhost:${KIRO_CALLBACK_PORT}/oauth/callback?${new URLSearchParams({ ...Object.fromEntries(callback), issuer_url: "http://insecure" })}`,
      ),
    ).rejects.toThrow("isn't an https address")

    // social exchange: Kiro token endpoint then usage read
    const exchangeCalls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      if (url.origin + url.pathname === `${KIRO_AUTH_SERVICE}/oauth/token`) {
        exchangeCalls.push({
          url: String(input),
          body: JSON.parse(String(init.body)),
        })
        return jsonResponse({
          accessToken: "access-google",
          refreshToken: "refresh-google",
          expiresIn: 3600,
          profileArn: PROFILE,
        })
      }
      if (url.pathname === "/Get-Usage-Limits") {
        return jsonResponse({
          subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
          userInfo: { email: "me@example.com" },
        })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const connection = await exchangeKiroOAuth(
      flow,
      JSON.stringify({
        code: "code-google",
        state: start.state,
        loginOption: "google",
        issuerUrl: "",
        idcRegion: "",
        error: "",
        errorDescription: "",
      }),
    )
    expect(connection.protocol).toBe("kiro-native")
    expect(connection.metadata?.provider).toBe("kiro")
    expect(connection.credentials[0]?.value).toBe("access-google")
    expect(connection.credentials[0]?.context).toMatchObject({
      method: "social",
      loginProvider: "Google",
      uid: "google",
      region: "us-east-1",
      profileArn: PROFILE,
      email: "me@example.com (Google)",
      oauthAccountId: "me@example.com (Google)",
      plan: "Kiro Pro",
    })
    expect(exchangeCalls[0]?.body).toEqual({
      code: "code-google",
      code_verifier: start.pkce.codeVerifier,
      redirect_uri: `${start.redirectUri}/oauth/callback?login_option=google`,
    })

    // Builder ID second hop uses the registered client and AWS token endpoint
    const pending = JSON.parse(advanced!.deviceCode!)
    const oidcCalls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      if (
        url.origin + url.pathname
        === "https://oidc.us-east-1.amazonaws.com/token"
      ) {
        oidcCalls.push({
          url: String(input),
          body: JSON.parse(String(init.body)),
        })
        return jsonResponse({
          accessToken: "access-builder",
          refreshToken: "refresh-builder",
          expiresIn: 3600,
        })
      }
      if (url.pathname === "/Get-Usage-Limits") {
        return jsonResponse({
          subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
          userInfo: { email: "builder@example.com" },
        })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const builder = await exchangeKiroOAuth(
      { ...flow, deviceCode: advanced!.deviceCode },
      JSON.stringify({
        code: "aws-code",
        state: pending.state,
        loginOption: "",
        issuerUrl: "",
        idcRegion: "",
        error: "",
        errorDescription: "",
      }),
    )
    expect(oidcCalls[0]?.body).toEqual({
      clientId: "aws-client",
      clientSecret: "aws-secret",
      grantType: "authorization_code",
      redirectUri: "http://127.0.0.1:49153/oauth/callback",
      code: "aws-code",
      codeVerifier: pending.verifier,
    })
    expect(builder.credentials[0]?.context).toMatchObject({
      method: "idc",
      loginProvider: "BuilderId",
      uid: "builderid",
      profileArn: KIRO_BUILDER_ID_PROFILE,
      email: "builder@example.com (Builder ID)",
    })

    // exchange validation errors
    await expect(exchangeKiroOAuth(flow, "not json")).rejects.toThrow(
      "Paste the complete callback address",
    )
    await expect(
      exchangeKiroOAuth(
        flow,
        JSON.stringify({
          code: "",
          state: "",
          loginOption: "",
          issuerUrl: "",
          idcRegion: "",
          error: "access_denied",
          errorDescription: "nope",
        }),
      ),
    ).rejects.toThrow("Kiro sign-in failed: nope")
    await expect(
      exchangeKiroOAuth(
        flow,
        JSON.stringify({
          code: "c",
          state: "wrong",
          loginOption: "google",
          issuerUrl: "",
          idcRegion: "",
          error: "",
          errorDescription: "",
        }),
      ),
    ).rejects.toThrow("Kiro sign-in state mismatch")
    await expect(
      exchangeKiroOAuth(
        flow,
        JSON.stringify({
          code: "c",
          state: start.state,
          loginOption: "builderid",
          issuerUrl: "",
          idcRegion: "",
          error: "",
          errorDescription: "",
        }),
      ),
    ).rejects.toThrow("Finish the AWS sign-in step")
    await expect(
      exchangeKiroOAuth(
        flow,
        JSON.stringify({
          code: "c",
          state: start.state,
          loginOption: "",
          issuerUrl: "",
          idcRegion: "",
          error: "",
          errorDescription: "",
        }),
      ),
    ).rejects.toThrow("complete the AWS sign-in it opens")
    await expect(
      exchangeKiroOAuth(
        { ...flow, deviceCode: advanced!.deviceCode },
        JSON.stringify({
          code: "c",
          state: "wrong",
          loginOption: "",
          issuerUrl: "",
          idcRegion: "",
          error: "",
          errorDescription: "",
        }),
      ),
    ).rejects.toThrow("Kiro sign-in state mismatch")
    expect(kiroOAuthStrategy.flowType).toBe("paste")
    const started = await kiroOAuthStrategy.start({})
    expect(started.authUrl).toContain(`${KIRO_PORTAL}/signin`)
  })

  test("local kiro-cli SQLite and Kiro IDE sign-ins are read, imported and saved back", async () => {
    const home = mkdtempSync(join(tmpdir(), "kiro-home-"))
    const originalPath = process.env.PATH
    process.env.HOME = home
    process.env.APPDATA = join(home, "AppData", "Roaming")
    try {
      expect(cliDbPath()).toContain("kiro-cli")
      expect(cliDbPath().startsWith(home)).toBe(true)
      expect(ideDir()).toBe(join(home, ".aws", "sso", "cache"))
      expect(await readKiroCliAuth()).toBeNull()
      expect(await readKiroIdeAuth()).toBeNull()
      // executable lookup uses PATH and then ~/.local/bin
      const bin = join(home, "bin")
      mkdirSync(bin, { recursive: true })
      const exe = join(
        bin,
        process.platform === "win32" ? "kiro-cli.exe" : "kiro-cli",
      )
      writeFileSync(exe, "")
      process.env.PATH = bin
      expect(kiroExecutable()).toBe(exe)
      process.env.PATH = ""
      const localExe = join(home, ".local", "bin", "kiro-cli")
      mkdirSync(dirname(localExe), { recursive: true })
      writeFileSync(localExe, "")
      expect(kiroExecutable()).toBe(localExe)

      // kiro-cli social row
      const dbPath = cliDbPath()
      mkdirSync(dirname(dbPath), { recursive: true })
      let db = new Database(dbPath)
      db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)")
      const insert = db.prepare(
        "INSERT INTO auth_kv (key, value) VALUES (?, ?)",
      )
      const expiresIso = new Date(Date.now() + 3600_000).toISOString()
      insert.run(
        "kirocli:social:token",
        JSON.stringify({
          access_token: "cli-access",
          refresh_token: "cli-refresh",
          expires_at: expiresIso,
          region: "eu-central-1",
          profile_arn: PROFILE,
        }),
      )
      db.close()
      const cli = await readKiroCliAuth()
      expect(cli).toMatchObject({
        access: "cli-access",
        refresh: "cli-refresh",
        expires: Date.parse(expiresIso),
        method: "social",
        region: "eu-central-1",
        profile: PROFILE,
        source: "kiro-cli",
        dbKey: "kirocli:social:token",
      })
      // write-back keeps the row and updates tokens
      await saveBackKiroCredential({
        ...cli!,
        access: "cli-new",
        refresh: "cli-refresh-2",
        expires: 1_900_000_000_000,
        profile: EU_PROFILE,
      })
      db = new Database(dbPath, { readonly: true })
      const saved = JSON.parse(
        (readLocalKiroRow(db, "kirocli:social:token") as { value: string })
          .value,
      )
      db.close()
      expect(saved).toMatchObject({
        access_token: "cli-new",
        refresh_token: "cli-refresh-2",
        expires_at: new Date(1_900_000_000_000).toISOString(),
        profile_arn: EU_PROFILE,
      })

      // kiro-cli Identity Center row with registration and external IdP row
      db = new Database(dbPath)
      insert.run(
        "kirocli:odic:token",
        JSON.stringify({
          access_token: "idc-access",
          refresh_token: "idc-refresh",
          expires_at: expiresIso,
          region: "us-east-1",
          start_url: KIRO_BUILDER_ID_START,
        }),
      )
      insert.run(
        "kirocli:odic:device-registration",
        JSON.stringify({
          client_id: "reg-client",
          client_secret: "reg-secret",
        }),
      )
      db.close()
      // social wins over odic because it is read first; remove it to read odic
      db = new Database(dbPath)
      executeLocalKiroSql(
        db,
        "DELETE FROM auth_kv WHERE key = ?",
        "kirocli:social:token",
      )
      db.close()
      const odic = await readKiroCliAuth()
      expect(odic).toMatchObject({
        method: "idc",
        builderID: true,
        clientId: "reg-client",
        clientSecret: "reg-secret",
        region: "us-east-1",
      })
      db = new Database(dbPath)
      executeLocalKiroSql(
        db,
        "DELETE FROM auth_kv WHERE key = ?",
        "kirocli:odic:token",
      )
      insert.run(
        "kirocli:external-idp:token",
        JSON.stringify({
          access_token: "ext-access",
          refresh_token: "ext-refresh",
          expires_at: expiresIso,
          issuer_url: "https://issuer.example/",
          client_id: "ext-client",
          scopes: ["openid", "profile"],
        }),
      )
      // Bun keeps the database file locked while this statement is live.
      insert.finalize()
      db.close()
      expect(await readKiroCliAuth()).toMatchObject({
        method: "external-idp",
        clientId: "ext-client",
        tokenURL: "https://issuer.example/v1/token",
        scope: "openid profile",
      })
      db = new Database(dbPath)
      executeLocalKiroSql(db, "DELETE FROM auth_kv")
      db.close()

      // Kiro IDE sign-in with its client registration file
      const cache = ideDir()
      mkdirSync(cache, { recursive: true })
      writeFileSync(
        join(cache, "client-hash.json"),
        JSON.stringify({
          clientId: "ide-client",
          clientSecret: "ide-secret",
        }),
      )
      const idePath = join(cache, "kiro-auth-token.json")
      writeFileSync(
        idePath,
        JSON.stringify({
          accessToken: "ide-access",
          refreshToken: "ide-refresh",
          expiresAt: expiresIso,
          authMethod: "idc",
          clientIdHash: "client-hash",
          region: "us-east-1",
          profileArn: PROFILE,
        }),
      )
      const ide = await readKiroIdeAuth()
      expect(ide).toMatchObject({
        access: "ide-access",
        refresh: "ide-refresh",
        expires: Date.parse(expiresIso),
        method: "idc",
        clientId: "ide-client",
        clientSecret: "ide-secret",
        region: "us-east-1",
        profile: PROFILE,
        source: "kiro-ide",
        idePath,
      })
      await saveBackKiroCredential({
        ...ide!,
        access: "ide-new",
        refresh: "ide-refresh-2",
        expires: 1_900_000_000_000,
      })
      const savedIde = JSON.parse(readFileSync(idePath, "utf8"))
      expect(savedIde).toMatchObject({
        accessToken: "ide-new",
        refreshToken: "ide-refresh-2",
        expiresAt: new Date(1_900_000_000_000).toISOString(),
        authMethod: "idc",
      })
      // external IdP, machine token and plain social variants
      writeFileSync(
        idePath,
        JSON.stringify({
          accessToken: "ext",
          authMethod: "external_idp",
          clientId: "ext-c",
          tokenEndpoint: "https://issuer.example/token",
          scopes: "openid email",
        }),
      )
      expect(await readKiroIdeAuth()).toMatchObject({
        method: "external-idp",
        clientId: "ext-c",
        tokenURL: "https://issuer.example/token",
        scope: "openid email",
      })
      writeFileSync(
        idePath,
        JSON.stringify({ accessToken: "m", authMethod: "machine_token" }),
      )
      expect(await readKiroIdeAuth()).toMatchObject({ method: "machine-token" })
      writeFileSync(
        idePath,
        JSON.stringify({ accessToken: "s", authMethod: "social" }),
      )
      expect(await readKiroIdeAuth()).toMatchObject({ method: "social" })
      writeFileSync(idePath, JSON.stringify({ refreshToken: "only" }))
      expect(await readKiroIdeAuth()).toBeNull()

      // importLocalKiroSignIn reads the IDE file and resolves who/plan
      writeFileSync(
        idePath,
        JSON.stringify({
          accessToken: "fresh",
          refreshToken: "fresh-r",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          authMethod: "social",
          region: "us-east-1",
          profileArn: PROFILE,
        }),
      )
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input))
        if (url.pathname === "/Get-Usage-Limits")
          return jsonResponse({
            subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
            userInfo: { email: "local@example.com" },
          })
        throw new Error("unexpected " + url)
      }) as unknown as typeof fetch
      const local = await importLocalKiroSignIn()
      expect(local.accountName).toBe("local@example.com")
      expect(local.stored).toMatchObject({
        access: "fresh",
        source: "kiro-ide",
      })
      expect(local.who.plan).toBe("Kiro Pro")

      // neither source present
      rmSync(idePath)
      await expect(importLocalKiroSignIn()).rejects.toThrow(
        "Neither kiro-cli nor the Kiro IDE is signed in on this server.",
      )
    } finally {
      // Later loopback fixtures launch via /usr/bin/env bun in this process.
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("Kiro account regions and adapter", () => {
  test("resolveKiroAuth returns social, Builder ID and API key credentials", async () => {
    const social = await resolveKiroAuth(
      kiroConnection(),
      kiroConnection().credentials[0]!,
    )
    expect(social).toEqual({
      token: "access-token",
      tokenType: "",
      idc: false,
      profile: PROFILE,
      region: "us-east-1",
      machineId: kiroMachineId("kiro-test"),
    })
    const builder = kiroConnection({
      method: "idc",
      loginProvider: "BuilderId",
      profile: KIRO_BUILDER_ID_PROFILE,
    })
    expect(
      await resolveKiroAuth(builder, builder.credentials[0]!),
    ).toMatchObject({
      tokenType: "",
      idc: true,
      profile: KIRO_BUILDER_ID_PROFILE,
      region: "us-east-1",
    })

    // API keys discover their profile in us-east-1 then eu-central-1 once
    const profileCalls: Array<string> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      profileCalls.push(url.hostname)
      const target = (init.headers as Record<string, string>)["X-Amz-Target"]
      expect(target).toBe("AmazonCodeWhispererService.GetProfile")
      if (url.hostname.includes("eu-central-1"))
        return jsonResponse({ profile: { arn: EU_PROFILE } })
      return jsonResponse({ message: "no" }, 400)
    }) as unknown as typeof fetch
    const key = kiroConnection({
      method: "apikey",
      access: "ksk_x",
      loginProvider: "",
      profile: "",
      refresh: "",
      expires: 0,
    })
    const keyAuth = await resolveKiroAuth(key, key.credentials[0]!)
    expect(keyAuth).toEqual({
      token: "ksk_x",
      tokenType: "API_KEY",
      idc: false,
      profile: "",
      region: "eu-central-1",
      machineId: kiroMachineId(key.id),
    })
    expect(key.credentials[0]?.context?.profileArn).toBe(EU_PROFILE)
    expect(profileCalls).toEqual([
      "management.us-east-1.kiro.dev",
      "management.eu-central-1.kiro.dev",
    ])
    profileCalls.length = 0
    expect(await resolveKiroAuth(key, key.credentials[0]!)).toMatchObject({
      region: "eu-central-1",
    })
    expect(profileCalls).toEqual([])

    const missingKey = kiroConnection({
      method: "apikey",
      access: "",
      profile: PROFILE,
      refresh: "",
    })
    missingKey.credentials[0]!.value = ""
    await expect(
      resolveKiroAuth(missingKey, missingKey.credentials[0]!),
    ).rejects.toMatchObject({
      message: "Kiro API key is missing",
      response: { status: 401 },
    })
    const missingToken = kiroConnection()
    missingToken.credentials[0]!.value = ""
    await expect(
      resolveKiroAuth(missingToken, missingToken.credentials[0]!),
    ).rejects.toMatchObject({
      message: "Kiro sign-in is missing its access token",
      response: { status: 401 },
    })
  })

  test("dual-region accounts rotate around spent, overage and refused regions", async () => {
    const connection = kiroConnection({
      method: "idc",
      loginProvider: "Enterprise",
      profile: PROFILE,
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      refresh: "",
    })
    const credential = connection.credentials[0]!
    const first = await resolveKiroAuth(connection, credential)
    expect(first).toMatchObject({
      token: "access-token",
      idc: true,
      profile: PROFILE,
      region: "us-east-1",
      key: connection.id,
      open: ["us-east-1", "eu-central-1"],
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
    })
    expect(kiroAuthTwoRegions(first)).toBe(true)
    expect(kiroAuthTwoRegions(authContext())).toBe(false)
    expect(kiroAuthTwoRegions(authContext({ key: "k" }))).toBe(false)
    const options: ResolveKiroAuthOptions = {}

    markKiroRegionOverage(connection.id, "us-east-1", true)
    expect(
      (await resolveKiroAuth(connection, credential, options)).region,
    ).toBe("eu-central-1")
    markKiroRegionOverage(connection.id, "eu-central-1", true)
    expect(
      (await resolveKiroAuth(connection, credential, options)).region,
    ).toBe("us-east-1")

    resetKiroRegionStatesForTest()
    markKiroRegionSpent(connection.id, "us-east-1")
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "eu-central-1",
    )
    markKiroRegionRefused(connection.id, "eu-central-1")
    expect(kiroRegionRefused(connection.id, "eu-central-1")).toBe(true)
    expect(kiroRegionRefused(connection.id, "us-east-1")).toBe(false)
    // both regions unavailable: refused falls back to open, spent gives a 429
    markKiroRegionSpent(connection.id, "eu-central-1")
    const exhausted = await resolveKiroAuth(connection, credential).catch(
      (error: unknown) => error,
    )
    expect(exhausted).toMatchObject({
      message: "Kiro credits used up in us-east-1, eu-central-1.",
      response: { status: 429 },
    })
    expect(
      (exhausted as { response: Response }).response.headers.get("Retry-After"),
    ).toBeTruthy()
    markKiroRegionSpent(connection.id, "us-east-1", -1)
    markKiroRegionSpent(connection.id, "eu-central-1", -1)
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "us-east-1",
    )
  })

  test("region rotation state persists on the connection and reloads after restart", async () => {
    const connection = kiroConnection({
      method: "idc",
      loginProvider: "Enterprise",
      profile: PROFILE,
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      refresh: "",
    })
    upsertProviderConnection(connection)
    const credential = connection.credentials[0]!
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "us-east-1",
    )
    const savedState = (): Record<string, Record<string, unknown>> =>
      JSON.parse(
        String(connection.credentials[0]?.context?.kiroRegionState ?? "{}"),
      ) as Record<string, Record<string, unknown>>

    markKiroRegionSpent(connection.id, "us-east-1")
    expect(Number(savedState().spent?.["us-east-1"])).toBeGreaterThan(
      Date.now(),
    )
    resetKiroRegionStatesForTest()
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "eu-central-1",
    )

    markKiroRegionSpent(connection.id, "us-east-1", -1)
    markKiroRegionOverage(connection.id, "us-east-1", true)
    expect(savedState().overage?.["us-east-1"]).toBe(true)
    resetKiroRegionStatesForTest()
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "eu-central-1",
    )

    markKiroRegionOverage(connection.id, "us-east-1", false)
    markKiroRegionRefused(connection.id, "eu-central-1")
    expect(Number(savedState().refused?.["eu-central-1"])).toBeGreaterThan(
      Date.now(),
    )
    resetKiroRegionStatesForTest()
    expect(kiroRegionRefused(connection.id, "eu-central-1")).toBe(false)
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "us-east-1",
    )
    expect(kiroRegionRefused(connection.id, "eu-central-1")).toBe(true)
  })

  test("Identity Center profile probing updates the live connection and region state", async () => {
    const connection = kiroConnection({
      method: "idc",
      loginProvider: "Enterprise",
      profile: "",
      profiles: undefined,
      refresh: "",
    })
    upsertProviderConnection(connection)
    const profileCalls: Array<string> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      const target = (init.headers as Record<string, string>)["X-Amz-Target"]
      if (target === "AmazonCodeWhispererService.GetProfile")
        return jsonResponse({ profile: { arn: PROFILE } })
      profileCalls.push(url.hostname)
      if (url.hostname.includes("us-east-1"))
        return jsonResponse({ profiles: [{ arn: PROFILE }] })
      return jsonResponse({ profiles: [{ arn: EU_PROFILE }] })
    }) as unknown as typeof fetch
    const auth = await resolveKiroAuth(connection, connection.credentials[0]!)
    expect(auth).toMatchObject({
      profile: PROFILE,
      region: "us-east-1",
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
    })
    expect(profileCalls).toHaveLength(2)
    expect(kiroRegionProfiles(connection.id)).toEqual({
      "us-east-1": PROFILE,
      "eu-central-1": EU_PROFILE,
    })
    const live = connection
    expect(live.credentials[0]?.context?.profileArn).toBe(PROFILE)
    expect(live.credentials[0]?.context?.profileArnUsEast1).toBe(PROFILE)
    expect(live.credentials[0]?.context?.profileArnEuCentral1).toBe(EU_PROFILE)
    // a second resolve uses the probed profiles without another probe
    profileCalls.length = 0
    expect(
      (await resolveKiroAuth(connection, connection.credentials[0]!)).region,
    ).toBe("us-east-1")
    expect(profileCalls).toEqual([])
  })

  test("the native adapter turns Messages requests into Kiro turns for both stream modes", async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      if (url.pathname === "/featureConfiguration") return jsonResponse({})
      if (url.pathname === "/generateAssistantResponse") {
        calls.push({ url: String(input), body: JSON.parse(String(init.body)) })
        return new Response(
          streamOf(
            ev("assistantResponseEvent", { content: "OK" }),
            ev("metadataEvent", { stopReason: "END_TURN" }),
          ),
          { status: 200 },
        )
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const credential = connection.credentials[0]!
    const target = {
      connectionId: connection.id,
      protocol: "kiro-native",
      upstreamModelId: MODEL,
    } as unknown as RouteTarget
    const basePayload = {
      model: MODEL,
      max_tokens: 100,
      messages: [{ role: "user", content: "hi" }],
    }
    const buffered = await kiroNativeAdapter.createMessages!({
      target,
      connection,
      credential,
      payload: {
        ...basePayload,
        stream: false,
      } as unknown as AnthropicMessagesPayload,
      ctx: {
        forwardedHeaders: { "x-session-id": "session-1" },
      } as never,
    })
    expect(buffered.credentialId).toBe(credential.id)
    const message = buffered.response as Record<string, unknown>
    expect(message).toMatchObject({
      type: "message",
      role: "assistant",
      model: MODEL,
      stop_reason: "end_turn",
      content: [{ type: "text", text: "OK" }],
    })
    expect(
      (message.usage as Record<string, unknown>).input_tokens,
    ).toBeGreaterThan(0)
    expect((message.usage as Record<string, unknown>).output_tokens).toBe(1)
    expect(calls).toHaveLength(1)
    const sent = calls[0]?.body as {
      conversationState: KiroConversationState
    }
    expect(sent.conversationState.currentMessage.userInputMessage.content).toBe(
      "hi",
    )
    expect(sent.conversationState.currentMessage.userInputMessage.modelId).toBe(
      MODEL,
    )
    expect(sent.conversationState.conversationId).toBe(
      kiroConversationId("session-1"),
    )

    const streamed = await kiroNativeAdapter.createMessages!({
      target,
      connection,
      credential,
      payload: {
        ...basePayload,
        stream: true,
      } as unknown as AnthropicMessagesPayload,
      ctx: { forwardedHeaders: { "x-session-id": "session-1" } } as never,
    })
    const frames = await collect(
      streamed.response as AsyncIterable<KiroSseFrame>,
    )
    const decoded = frames.map((frame) => JSON.parse(frame.data))
    expect(decoded[0].type).toBe("message_start")
    expect(
      decoded.find((d) => d.type === "content_block_delta")?.delta,
    ).toEqual({ type: "text_delta", text: "OK" })
    expect(decoded.at(-2)?.type).toBe("message_delta")
    expect(decoded.at(-1)?.type).toBe("message_stop")
  })

  test("the adapter runs hosted web search through Kiro's MCP and returns server tool blocks", async () => {
    const garCalls: Array<{ body: unknown }> = []
    const mcpCalls: Array<{ body: unknown; url: string }> = []
    let turn = 0
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      const headers = new Headers(init.headers)
      if (url.pathname === "/featureConfiguration") return jsonResponse({})
      if (url.pathname === "/generateAssistantResponse") {
        garCalls.push({ body: JSON.parse(String(init.body)) })
        turn++
        if (turn === 1) {
          return new Response(
            streamOf(
              ev("assistantResponseEvent", { content: "Let me look. " }),
              ev("toolUseEvent", {
                toolUseId: "tu1",
                name: "web_search",
                input: JSON.stringify({
                  query: "magpie release",
                  [KIRO_SEARCH_PURPOSE]: "look up the release",
                }),
              }),
              ev("toolUseEvent", {
                toolUseId: "tu1",
                name: "web_search",
                stop: true,
              }),
              ev("metadataEvent", { stopReason: "END_TURN" }),
            ),
            { status: 200 },
          )
        }
        return new Response(
          streamOf(
            ev("assistantResponseEvent", {
              content: "Magpie 2 is out [https://example1.com/a].",
            }),
            ev("metadataEvent", { stopReason: "END_TURN" }),
            ev("meteringEvent", { unit: "credit", usage: 0.5 }),
          ),
          { status: 200 },
        )
      }
      if (
        headers.get("x-amz-target")
        === "AmazonCodeWhispererStreamingService.InvokeMCP"
      ) {
        mcpCalls.push({
          body: JSON.parse(String(init.body)),
          url: String(input),
        })
        return jsonResponse({
          jsonrpc: "2.0",
          id: "1",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      title: "Magpie 2",
                      url: "https://example1.com/a",
                      snippet: "release notes",
                      publishedDate: "2026-10-01",
                    },
                  ],
                }),
              },
            ],
          },
        })
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const connection = kiroConnection()
    const credential = connection.credentials[0]!
    const target = {
      connectionId: connection.id,
      protocol: "kiro-native",
      upstreamModelId: MODEL,
    } as unknown as RouteTarget
    const result = await kiroNativeAdapter.createMessages!({
      target,
      connection,
      credential,
      payload: {
        model: MODEL,
        max_tokens: 1024,
        messages: [{ role: "user", content: "what's new?" }],
        tools: [
          {
            type: KIRO_SEARCH_TYPE,
            name: KIRO_SEARCH_NAME,
            max_uses: 3,
          },
        ],
        stream: false,
      } as unknown as AnthropicMessagesPayload,
    })
    const message = result.response as Record<string, unknown>
    const content = message.content as Array<Record<string, unknown>>
    expect(content[0]).toMatchObject({
      type: "text",
      text: "Let me look. ",
    })
    expect(content[1]).toMatchObject({
      type: "server_tool_use",
      name: KIRO_SEARCH_NAME,
      input: { query: "magpie release" },
    })
    expect(content[2]).toMatchObject({
      type: "web_search_tool_result",
      tool_use_id: expect.stringMatching(/^srvtoolu_/),
      content: [
        {
          type: "web_search_result",
          title: "Magpie 2",
          url: "https://example1.com/a",
        },
      ],
    })
    expect(content[3]).toMatchObject({
      type: "text",
      text: "Magpie 2 is out [https://example1.com/a].",
    })
    expect(message.usage).toMatchObject({
      server_tool_use: { web_search_requests: 1 },
      credit: 0.5,
    })
    expect(garCalls).toHaveLength(2)
    const firstBody = garCalls[0]?.body as {
      conversationState: KiroConversationState
    }
    const firstTools =
      firstBody.conversationState.currentMessage.userInputMessage
        .userInputMessageContext?.tools ?? []
    expect(firstTools).toEqual([{ toolSpecification: KIRO_SEARCH_SPEC }])
    const secondBody = garCalls[1]?.body as {
      conversationState: KiroConversationState
    }
    const assistantUses =
      secondBody.conversationState.history?.flatMap(
        (entry) => entry.assistantResponseMessage?.toolUses ?? [],
      ) ?? []
    expect(assistantUses).toEqual([
      {
        name: KIRO_SEARCH_NAME,
        toolUseId: expect.stringMatching(/^srvtoolu_/),
        input: { query: "magpie release" },
      },
    ])
    const toolResults =
      secondBody.conversationState.currentMessage.userInputMessage
        .userInputMessageContext?.toolResults ?? []
    expect(toolResults[0]?.toolUseId).toBe(assistantUses[0]?.toolUseId)
    expect(toolResults[0]?.content[0]?.text).toContain(
      "[1] Magpie 2\nURL: https://example1.com/a",
    )
    expect(mcpCalls).toHaveLength(1)
    expect(mcpCalls[0]?.url).toBe("https://runtime.us-east-1.kiro.dev/")
    expect(mcpCalls[0]?.body).toEqual({
      jsonrpc: "2.0",
      id: "1",
      method: "tools/call",
      profileArn: PROFILE,
      params: {
        name: KIRO_SEARCH_NAME,
        arguments: { query: "magpie release" },
      },
    })
    // duplicate hosted declarations are rejected before any request
    await expect(
      kiroNativeAdapter.createMessages!({
        target,
        connection,
        credential,
        payload: {
          model: MODEL,
          max_tokens: 100,
          messages: [{ role: "user", content: "hi" }],
          tools: [
            { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME },
            { type: KIRO_SEARCH_TYPE, name: KIRO_SEARCH_NAME },
          ],
          stream: false,
        } as unknown as AnthropicMessagesPayload,
      }),
    ).rejects.toMatchObject({
      response: { status: 400 },
    })
  })

  test("the adapter fails over a refused or used-up region for dual-region accounts", async () => {
    const calls: Array<{ profileArn: string }> = []
    let mode: "refuse" | "used" | "both-used" = "refuse"
    globalThis.fetch = (async (
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input))
      if (url.pathname === "/featureConfiguration") return jsonResponse({})
      if (url.pathname === "/generateAssistantResponse") {
        const body = JSON.parse(String(init.body))
        calls.push({ profileArn: body.profileArn })
        if (body.profileArn === PROFILE) {
          if (mode === "refuse")
            return jsonResponse({ message: "forbidden" }, 403)
          return jsonResponse(
            {
              message: "You have reached the limit.",
              reason: "MONTHLY_REQUEST_COUNT",
            },
            402,
          )
        }
        if (mode === "both-used" && body.profileArn === EU_PROFILE)
          return jsonResponse(
            {
              message: "You have reached the limit.",
              reason: "MONTHLY_REQUEST_COUNT",
            },
            402,
          )
        return new Response(
          streamOf(
            ev("assistantResponseEvent", { content: "from-eu" }),
            ev("metadataEvent", { stopReason: "END_TURN" }),
          ),
          { status: 200 },
        )
      }
      throw new Error("unexpected " + url)
    }) as unknown as typeof fetch
    const connection = kiroConnection({
      method: "idc",
      loginProvider: "Enterprise",
      profile: PROFILE,
      profiles: { "us-east-1": PROFILE, "eu-central-1": EU_PROFILE },
      refresh: "",
    })
    const credential = connection.credentials[0]!
    const target = {
      connectionId: connection.id,
      protocol: "kiro-native",
      upstreamModelId: MODEL,
    } as unknown as RouteTarget
    const payload = {
      model: MODEL,
      max_tokens: 100,
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    } as unknown as AnthropicMessagesPayload
    const refused = await kiroNativeAdapter.createMessages!({
      target,
      connection,
      credential,
      payload,
    })
    expect(refused.response).toMatchObject({
      content: [{ type: "text", text: "from-eu" }],
    })
    expect(calls.map((call) => call.profileArn)).toEqual([
      PROFILE,
      PROFILE,
      EU_PROFILE,
    ])
    expect(kiroRegionRefused(connection.id, "us-east-1")).toBe(true)

    // usage-limit failover marks the region spent and retries the other
    resetKiroRegionStatesForTest()
    mode = "used"
    calls.length = 0
    const used = await kiroNativeAdapter.createMessages!({
      target,
      connection,
      credential,
      payload,
    })
    expect(used.response).toMatchObject({
      content: [{ type: "text", text: "from-eu" }],
    })
    expect(calls.map((call) => call.profileArn)).toEqual([PROFILE, EU_PROFILE])
    expect((await resolveKiroAuth(connection, credential)).region).toBe(
      "eu-central-1",
    )

    // both regions used up yields a 429 that names them
    resetKiroRegionStatesForTest()
    mode = "both-used"
    calls.length = 0
    await expect(
      kiroNativeAdapter.createMessages!({
        target,
        connection,
        credential,
        payload,
      }),
    ).rejects.toMatchObject({
      response: { status: 429 },
    })
  })
})
