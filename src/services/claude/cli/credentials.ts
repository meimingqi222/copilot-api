/**
 * Claude 账号的登录态归 Claude Code 自己管（与 Magpie 一致）。
 *
 * 每个 connection 的 `CLAUDE_CONFIG_DIR`（`claudeConfigDir`）里放着 Claude Code
 * 自己的登录：Linux/Windows 是 `.credentials.json`，macOS 是钥匙串里按目录
 * 区分的条目。Claude Code 每次在该目录运行时按需刷新、轮换 refresh token；
 * copilot-api 从不调用 Anthropic 的 token 接口，只把 CLI 留下的凭证回读到
 * connection（`credential.value` / `context.refreshToken` / `context.expiresAt`），
 * 供 HTTP 通道和额度查询使用。
 *
 * 目录与镜像的取舍（Magpie `syncClaudeDir`）：
 *
 * - 目录里没有登录：用镜像写一份（老账号迁移、缓存目录被清）。
 * - 目录里的登录比镜像旧（过期时间更早）：镜像是新登录或导入，写回目录。
 * - 目录里的登录被 Claude Code 清空（refresh 被 Anthropic 拒绝时它会这样做）：
 *   这个登录已经没了，报 `invalid_grant`，由刷新调度标记为需要重新登录，
 *   不拿同一个被拒的 refresh token 再写回去。
 * - 其余情况以目录为准，变化时回读进镜像。
 *
 * 没有 refresh token 的凭证（`claude setup-token` 的长期 token、只导入了
 * access token 的账号）不进目录：运行 CLI 时经 `CLAUDE_CODE_OAUTH_TOKEN` 注入。
 */

import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { ProviderConnection } from "~/lib/provider-connections"

import {
  getCredentialContextNumber,
  getCredentialContextString,
  getMutableProviderConnection,
  persistProviderConnections,
  setConnectionAuthStatus,
  setCredentialContextField,
} from "~/lib/provider-connections"
import { applyOAuthBundleToCredential } from "~/services/oauth/apply-bundle"

import { claudeConfigDir } from "./binary"

/** Claude Code 刷新时写下的字段（`claudeAiOauth`）。 */
export interface ClaudeDirSignIn {
  accessToken: string
  refreshToken: string
  expiresAt?: number
  scopes?: Array<string>
  subscriptionType?: string
  rateLimitTier?: string
}

type DirRead =
  | { state: "none" }
  | { state: "cleared" }
  | { state: "ok"; signIn: ClaudeDirSignIn; raw: Record<string, unknown> }

/** 旧版 copilot-api 登录申请的 scope；镜像里没记 scope 时按它写目录。 */
const LEGACY_SCOPES = [
  "org:create_api_key",
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
]

const useKeychain = process.platform === "darwin"

/** Claude Code 在 macOS 上按配置目录区分的钥匙串条目名。 */
function keychainService(dir: string): string {
  const hash = createHash("sha256").update(dir.normalize("NFC")).digest("hex")
  return `Claude Code-credentials-${hash.slice(0, 8)}`
}

function keychainAccount(): string {
  const name = process.env.USER || os.userInfo().username
  return /^[\w.-]+$/.test(name) ? name : "claude-code-user"
}

async function security(args: Array<string>): Promise<{
  code: number
  stdout: string
}> {
  const proc = Bun.spawn(["security", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const stdout = await new Response(proc.stdout).text()
  return { code: await proc.exited, stdout }
}

/** `security -w` 把含换行的密码打印成十六进制。 */
function keychainText(out: string): string {
  const text = out.trim()
  if (!text || text.startsWith("{") || text.length % 2 !== 0) return text
  const decoded = Buffer.from(text, "hex").toString("utf8")
  return decoded.trim().startsWith("{") ? decoded : text
}

function parseDirSignIn(text: string): DirRead {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { state: "none" }
  }
  if (!raw || typeof raw !== "object") return { state: "none" }
  const record = raw as Record<string, unknown>
  const oauth = record.claudeAiOauth as Record<string, unknown> | undefined
  if (!oauth || typeof oauth !== "object") return { state: "none" }
  const accessToken =
    typeof oauth.accessToken === "string" ? oauth.accessToken : ""
  const refreshToken =
    typeof oauth.refreshToken === "string" ? oauth.refreshToken : ""
  if (!accessToken)
    return refreshToken ? { state: "none" } : { state: "cleared" }
  return {
    state: "ok",
    raw: record,
    signIn: {
      accessToken,
      refreshToken,
      expiresAt:
        typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
      scopes:
        Array.isArray(oauth.scopes) ?
          oauth.scopes.filter((s): s is string => typeof s === "string")
        : undefined,
      subscriptionType:
        typeof oauth.subscriptionType === "string" ?
          oauth.subscriptionType
        : undefined,
      rateLimitTier:
        typeof oauth.rateLimitTier === "string" ?
          oauth.rateLimitTier
        : undefined,
    },
  }
}

/**
 * 读 Claude Code 在 `dir` 里保存的登录：macOS 先读钥匙串（有条目时 Claude Code
 * 不再看文件），否则读 `.credentials.json`。
 */
export async function readClaudeDirSignIn(dir: string): Promise<DirRead> {
  if (useKeychain) {
    const found = await security([
      "find-generic-password",
      "-s",
      keychainService(dir),
      "-a",
      keychainAccount(),
      "-w",
    ])
    if (found.code === 0) return parseDirSignIn(keychainText(found.stdout))
    // 44 = errSecItemNotFound；其它失败（钥匙串锁着）不能当成"没有"，
    // 否则会拿旧镜像覆盖 Claude Code 刚刷新过的登录。
    if (found.code !== 44)
      throw new Error(
        `Could not read Claude Code's keychain item for ${dir} (security exited ${found.code})`,
      )
  }
  try {
    return parseDirSignIn(
      await fs.readFile(path.join(dir, ".credentials.json"), "utf8"),
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { state: "none" }
    throw error
  }
}

/** 删掉 `dir` 里的登录（钥匙串条目与文件）。 */
export async function clearClaudeDirSignIn(dir: string): Promise<void> {
  if (useKeychain)
    await security([
      "delete-generic-password",
      "-s",
      keychainService(dir),
      "-a",
      keychainAccount(),
    ])
  await fs.rm(path.join(dir, ".credentials.json"), { force: true })
}

async function writeClaudeDirSignIn(
  dir: string,
  signIn: ClaudeDirSignIn,
  raw: Record<string, unknown> = {},
): Promise<void> {
  // 钥匙串里的旧条目会盖过文件，先删掉；Claude Code 下次刷新时自己再写回钥匙串。
  if (useKeychain) await clearClaudeDirSignIn(dir)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const previous = raw.claudeAiOauth
  const body = {
    ...raw,
    claudeAiOauth: {
      ...(previous && typeof previous === "object" ? previous : {}),
      accessToken: signIn.accessToken,
      refreshToken: signIn.refreshToken,
      expiresAt: signIn.expiresAt ?? null,
      scopes: signIn.scopes ?? LEGACY_SCOPES,
      subscriptionType: signIn.subscriptionType ?? null,
      rateLimitTier: signIn.rateLimitTier ?? null,
    },
  }
  const file = path.join(dir, ".credentials.json")
  const temp = `${file}.${process.pid}.tmp`
  await fs.writeFile(temp, JSON.stringify(body), { mode: 0o600 })
  await fs.rename(temp, file)
}

/** connection 镜像里的登录；没有 refresh token 时返回 undefined（token 模式）。 */
function mirroredClaudeSignIn(
  connection: ProviderConnection,
): ClaudeDirSignIn | undefined {
  const refreshToken = getCredentialContextString(connection, "refreshToken")
  const accessToken = connection.credentials[0]?.value
  if (!refreshToken || !accessToken) return undefined
  const scopes = getCredentialContextString(connection, "claudeScopes")
  return {
    accessToken,
    refreshToken,
    expiresAt: getCredentialContextNumber(connection, "expiresAt"),
    scopes: scopes ? scopes.split(" ") : undefined,
    subscriptionType: getCredentialContextString(
      connection,
      "claudeSubscriptionType",
    ),
    rateLimitTier: getCredentialContextString(
      connection,
      "claudeRateLimitTier",
    ),
  }
}

/** CLI 用 `CLAUDE_CODE_OAUTH_TOKEN` 运行的账号：没有可交给 CLI 刷新的 refresh token。 */
export function claudeUsesTokenEnv(connection: ProviderConnection): boolean {
  return !getCredentialContextString(connection, "refreshToken")
}

/** 把目录里的登录写进 connection 镜像。 */
export function applyClaudeDirSignIn(
  connection: ProviderConnection,
  signIn: ClaudeDirSignIn,
  identity?: Parameters<typeof applyOAuthBundleToCredential>[2],
): void {
  applyOAuthBundleToCredential(connection, signIn, identity)
  if (signIn.scopes)
    setCredentialContextField(
      connection,
      "claudeScopes",
      signIn.scopes.join(" "),
    )
  if (signIn.subscriptionType)
    setCredentialContextField(
      connection,
      "claudeSubscriptionType",
      signIn.subscriptionType,
    )
  if (signIn.rateLimitTier)
    setCredentialContextField(
      connection,
      "claudeRateLimitTier",
      signIn.rateLimitTier,
    )
}

/** Claude Code 清空了登录：refresh 已被拒，只能重新登录。 */
export class ClaudeSignInClearedError extends Error {
  constructor(name: string) {
    super(
      `invalid_grant: Claude Code could not refresh the sign-in of "${name}" and cleared it; sign in to this Claude account again`,
    )
    this.name = "ClaudeSignInClearedError"
  }
}

const dirLocks = new Map<string, Promise<unknown>>()

/** 同一个目录的读写串行，避免并发请求各自写一份种子。 */
export function withClaudeDirLock<T>(
  connectionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = dirLocks.get(connectionId) ?? Promise.resolve()
  const next = previous.then(run, run)
  const settled = next.catch(() => undefined)
  dirLocks.set(connectionId, settled)
  void settled.then(() => {
    if (dirLocks.get(connectionId) === settled) dirLocks.delete(connectionId)
  })
  return next
}

/**
 * 让目录与镜像一致（规则见文件头）。返回镜像是否被改动。
 * 只改传入的 connection，持久化由调用方负责。
 */
export async function syncClaudeConfigDir(
  connection: ProviderConnection,
): Promise<boolean> {
  const mirror = mirroredClaudeSignIn(connection)
  if (!mirror) return false
  const dir = claudeConfigDir(connection.id)
  const read = await readClaudeDirSignIn(dir)
  if (read.state === "cleared")
    throw new ClaudeSignInClearedError(connection.name)
  if (read.state === "none") {
    await writeClaudeDirSignIn(dir, mirror)
    return false
  }
  const { signIn } = read
  if (
    mirror.expiresAt !== undefined
    && signIn.expiresAt !== undefined
    && signIn.expiresAt < mirror.expiresAt
  ) {
    await writeClaudeDirSignIn(dir, mirror, read.raw)
    return false
  }
  if (
    signIn.accessToken === mirror.accessToken
    && signIn.refreshToken === mirror.refreshToken
    && signIn.expiresAt === mirror.expiresAt
  )
    return false
  applyClaudeDirSignIn(connection, signIn)
  return true
}

/**
 * 登录、重新授权或导入之后：镜像就是要用的登录，覆盖目录里的旧登录
 * （包括被清空的那份）。token 模式的账号目录里不能留登录。
 */
export async function replaceClaudeDirSignIn(
  connection: ProviderConnection,
): Promise<void> {
  const dir = claudeConfigDir(connection.id)
  const mirror = mirroredClaudeSignIn(connection)
  if (!mirror) {
    await clearClaudeDirSignIn(dir)
    return
  }
  await writeClaudeDirSignIn(dir, mirror)
}

/**
 * CLI 运行前：让账号目录里有可用的登录，并把 Claude Code 上次刷新的结果回读进
 * 镜像。登录被清空时把账号标为需要重新登录（与刷新调度的终态一致）。
 */
export async function prepareClaudeCliSignIn(
  connection: ProviderConnection,
): Promise<void> {
  const live = getMutableProviderConnection(connection.id) ?? connection
  if (claudeUsesTokenEnv(live)) return
  try {
    const changed = await withClaudeDirLock(live.id, () =>
      syncClaudeConfigDir(live),
    )
    if (changed) await persistProviderConnections()
  } catch (error) {
    if (error instanceof ClaudeSignInClearedError) {
      setConnectionAuthStatus(live, "error", error.message)
      await persistProviderConnections()
    }
    throw error
  }
}
