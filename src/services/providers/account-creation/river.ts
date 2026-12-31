/**
 * River 账号创建：两种入料。
 * - `importCli`：读本机 River Pilot 应用的登录文件（sign-ins/river.json），
 *   并把 sign_in_id / 本机构建号存进凭据上下文，之后刷新时与应用共享
 *   轮换（见 services/river/app-auth.ts）。
 * - 粘贴：River Pilot 登录文件 JSON（access_token / refresh_token /
 *   expires_at / sign_in_id），或裸 access token（约 15 分钟寿命、无 refresh，
 *   只作临时入料，主路径仍是 OAuth 登录与 importCli）。
 */

import { randomUUID } from "node:crypto"

import type { ProviderAccountCreation } from "~/services/providers/account-creation/types"
import { credentialString } from "./helpers"
import {
  readRiverAppBuildId,
  readRiverAppCredentials,
} from "~/services/river/app-auth"

interface RiverSignInJson {
  access_token?: unknown
  refresh_token?: unknown
  expires_at?: unknown
  sign_in_id?: unknown
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function credentialsFromSignIn(input: {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  signInId?: string
  build?: string
}) {
  return {
    accessToken: input.accessToken,
    ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(input.signInId ? { riverSignInId: input.signInId } : {}),
    ...(input.build ? { riverBuild: input.build } : {}),
  }
}

export const riverAccountCreation: ProviderAccountCreation = {
  async prepare({ body, label }) {
    const settings = { ...body.settings }
    delete settings.importCli
    const importCli =
      body.credentials?.importCli === true || body.settings?.importCli === true

    if (importCli) {
      const imported = await readRiverAppCredentials()
      if (!imported) {
        return {
          error:
            "没有找到本机 River Pilot 的登录（sign-ins/river.json）。请先在 River Pilot 里登录 River，或改用 OAuth 登录。",
        }
      }
      const build = await readRiverAppBuildId()
      return {
        id: randomUUID(),
        name: body.label?.trim() || label,
        provider: "river",
        credentials: credentialsFromSignIn({
          accessToken: imported.accessToken,
          refreshToken: imported.refreshToken,
          expiresAt: imported.expiresAt,
          signInId: imported.signInId,
          build,
        }),
        settings,
      }
    }

    const raw =
      credentialString(body, "pat")
      ?? credentialString(body, "apiKey")
      ?? credentialString(body, "accessToken")
      ?? ""
    const trimmed = raw.trim()
    if (!trimmed) {
      return {
        error:
          "Paste a River access token or the River Pilot sign-in JSON, or import the local River Pilot sign-in.",
      }
    }
    if (trimmed.startsWith("{")) {
      let parsed: RiverSignInJson
      try {
        parsed = JSON.parse(trimmed) as RiverSignInJson
      } catch {
        return { error: "River sign-in JSON is not valid JSON." }
      }
      const accessToken = asString(parsed.access_token)
      if (!accessToken) {
        return { error: "River sign-in JSON is missing access_token." }
      }
      const expiresAt =
        typeof parsed.expires_at === "number" ?
          parsed.expires_at * 1000
        : undefined
      return {
        id: randomUUID(),
        name: body.label?.trim() || label,
        provider: "river",
        credentials: credentialsFromSignIn({
          accessToken,
          refreshToken: asString(parsed.refresh_token),
          expiresAt,
          signInId: asString(parsed.sign_in_id),
          build: await readRiverAppBuildId(),
        }),
        settings,
      }
    }
    return {
      id: randomUUID(),
      name: body.label?.trim() || label,
      provider: "river",
      credentials: credentialsFromSignIn({ accessToken: trimmed }),
      settings,
    }
  },
}
