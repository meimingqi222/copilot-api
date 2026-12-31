/**
 * River Pilot 应用本机的登录文件（`sign-ins/river.json`）共享。
 *
 * 与 Codex CLI 的 auth.json 同理：River 的 refresh token 每次轮换，
 * copilot-api 导入一份后若各自刷新会互相作废。故沿用 Codex 的契约：
 * - 刷新前若本机文件的 refresh_token 已被官方应用轮换过，adopt 它的；
 * - 刷新后把新 token 写回本机文件（仅当 sign_in_id 仍是同一个会话，
 *   且只改 token 相关字段，其余原样保留），原子写入。
 * 认人只看 `sign_in_id`（文件内的会话 id），不把整个文件当凭据导出。
 *
 * 路径按守护进程的 dirs 逻辑列候选（Windows %LOCALAPPDATA%\river-pilot、
 * macOS ~/Library/Application Support/ai.river.pilot、Linux
 * ~/.local/share/river-pilot，另加 RIVER_PILOT_DATA_DIR 覆盖），
 * 读到第一个 sign_in_id 对得上（或未指定会话时第一个 issuer 对得上）的为准。
 */

import { readFile, rename, writeFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import path from "node:path"

import { logger } from "~/lib/logger"

import { RIVER_ISSUER } from "./constants"

interface RiverAppSignInFile {
  issuer?: unknown
  client_id?: unknown
  access_token?: unknown
  refresh_token?: unknown
  expires_at?: unknown
  requires_reauth?: unknown
  sign_in_id?: unknown
  epoch?: unknown
  [key: string]: unknown
}

interface RiverAppCredentials {
  accessToken: string
  refreshToken?: string
  /** 毫秒级过期时间（沿用本仓凭据上下文约定）。 */
  expiresAt?: number
  signInId?: string
  issuer?: string
  clientId?: string
}

let signInPathOverride: string | undefined
let buildIdOverride: string | undefined

/** Test seam: point the module at another sign-in file (or undefined to reset). */
export function setRiverAppSignInPathForTest(p?: string): void {
  signInPathOverride = p
}

export function setRiverAppBuildIdForTest(b?: string): void {
  buildIdOverride = b
}

function riverAppSignInCandidates(): Array<string> {
  if (signInPathOverride) return [signInPathOverride]
  const candidates: Array<string> = []
  const push = (base: string | undefined, ...rest: Array<string>) => {
    if (base) candidates.push(path.join(base, ...rest))
  }
  push(process.env.RIVER_PILOT_DATA_DIR, "sign-ins", "river.json")
  if (process.platform === "win32") {
    push(process.env.LOCALAPPDATA, "river-pilot", "sign-ins", "river.json")
    push(
      path.join(homedir(), "AppData", "Local"),
      "river-pilot",
      "sign-ins",
      "river.json",
    )
  } else if (process.platform === "darwin") {
    push(
      path.join(homedir(), "Library", "Application Support", "ai.river.pilot"),
      "sign-ins",
      "river.json",
    )
    push(
      path.join(homedir(), ".local", "share", "river-pilot"),
      "sign-ins",
      "river.json",
    )
  } else {
    push(process.env.XDG_DATA_HOME, "river-pilot", "sign-ins", "river.json")
    push(
      path.join(homedir(), ".local", "share", "river-pilot"),
      "sign-ins",
      "river.json",
    )
  }
  return [...new Set(candidates)]
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function toCredentials(
  file: RiverAppSignInFile,
): RiverAppCredentials | undefined {
  const accessToken = asString(file.access_token)
  if (!accessToken) return undefined
  const expiresAtSec =
    typeof file.expires_at === "number" ? file.expires_at : undefined
  return {
    accessToken,
    refreshToken: asString(file.refresh_token),
    expiresAt: expiresAtSec ? expiresAtSec * 1000 : undefined,
    signInId: asString(file.sign_in_id),
    issuer: asString(file.issuer),
    clientId: asString(file.client_id),
  }
}

async function readSignInFile(
  p: string,
): Promise<RiverAppSignInFile | undefined> {
  try {
    return JSON.parse(await readFile(p, "utf8")) as RiverAppSignInFile
  } catch {
    return undefined
  }
}

function matches(file: RiverAppSignInFile, signInId?: string): boolean {
  if (asString(file.issuer) !== RIVER_ISSUER) return false
  if (signInId) return asString(file.sign_in_id) === signInId
  return true
}

/**
 * 本机 River Pilot 的 River 会话：`signInId` 给定则必须同会话，
 * 未给定时取第一个 issuer 对得上的文件。读不到返回 undefined。
 */
export async function readRiverAppCredentials(
  signInId?: string,
): Promise<RiverAppCredentials | undefined> {
  for (const candidate of riverAppSignInCandidates()) {
    const file = await readSignInFile(candidate)
    if (!file || !matches(file, signInId)) continue
    return toCredentials(file)
  }
  return undefined
}

/**
 * 刷新前采纳本机已轮换的 refresh token：文件里同会话的 refresh_token
 * 与我们手里的不同，说明官方应用已先用掉旧的，改用它手里的后继。
 */
export async function riverAppRefreshTokenIfRotated(
  signInId: string | undefined,
  ourRefreshToken: string | undefined,
): Promise<string | undefined> {
  // 只有从本机应用导入的会话（带 sign_in_id）才与应用共享轮换；OAuth 独立
  // 登录的连接没有会话 id，不能按 issuer 认领本机应用那份登录。
  if (!signInId) return undefined
  const app = await readRiverAppCredentials(signInId)
  if (!app?.refreshToken || app.refreshToken === ourRefreshToken) {
    return undefined
  }
  return app.refreshToken
}

/**
 * 刷新后把新 token 写回本机文件（只动 token/expiry 字段）。
 * 文件不存在、会话对不上都视为无事可做；永不抛错。
 */
export async function writeRiverAppCredentials(
  credentials: RiverAppCredentials,
): Promise<void> {
  if (!credentials.signInId) return
  for (const candidate of riverAppSignInCandidates()) {
    const file = await readSignInFile(candidate)
    if (!file || !matches(file, credentials.signInId)) continue
    const next: RiverAppSignInFile = {
      ...file,
      access_token: credentials.accessToken,
      ...(credentials.refreshToken ?
        { refresh_token: credentials.refreshToken }
      : {}),
      ...(credentials.expiresAt ?
        { expires_at: Math.floor(credentials.expiresAt / 1000) }
      : {}),
      requires_reauth: false,
    }
    const tmp = `${candidate}.${process.pid}.tmp`
    try {
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
      })
      await rename(tmp, candidate)
    } catch (error: unknown) {
      logger.debug(
        `River Pilot sign-in file not written back: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return
  }
}

/**
 * 本机已安装 River Pilot 的构建号（UA 用）：Windows 安装目录的
 * bundle.json（RiverPilotBuildID），Linux/macOS 的 build-id 文件。
 * 读不到返回 undefined，由常量层回落到最近发布构建。
 */
export async function readRiverAppBuildId(): Promise<string | undefined> {
  if (buildIdOverride) return buildIdOverride
  const bases: Array<string> = []
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      bases.push(path.join(process.env.LOCALAPPDATA, "River Pilot"))
    }
    bases.push(path.join(homedir(), "AppData", "Local", "River Pilot"))
  }
  if (process.env.RIVER_PILOT_DATA_DIR)
    bases.push(process.env.RIVER_PILOT_DATA_DIR)
  const bundle = bases
    .map((b) => path.join(b, "bundle.json"))
    .concat([
      path.join(homedir(), ".local", "share", "river-pilot", "build-id"),
      path.join(
        homedir(),
        "Library",
        "Application Support",
        "ai.river.pilot",
        "build-id",
      ),
    ])
  for (const candidate of bundle) {
    try {
      const text = await readFile(candidate, "utf8")
      if (candidate.endsWith("bundle.json")) {
        const parsed = JSON.parse(text) as Record<string, unknown>
        const id = asString(parsed.RiverPilotBuildID)
        if (id) return id
      } else if (text.trim()) {
        return text.trim()
      }
    } catch {
      // 试下一个候选
    }
  }
  return undefined
}

/**
 * 守护进程在服务端支持 token-exchange 时，refresh 与 authorize 都会带
 * `device_name`（本机名，authorizeParameters 可覆盖同名）。River 的发现
 * 元数据声明了 token-exchange，故按同口径带上本机名。
 */
export function riverDeviceName(): string {
  return hostname()
}
