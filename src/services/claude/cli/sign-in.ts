/**
 * Claude 账号的登录与续期，都交给真正的 Claude Code（与 Magpie 一致）。
 *
 * 登录：在一个临时配置目录里运行 `claude auth login --claudeai`，把它打印的
 * 授权链接（"If the browser didn't open, visit: …"）交给管理端；授权页给出的
 * `code#state` 由用户贴回，原样写进 CLI 的标准输入，就像在终端里粘贴一样。
 * 授权地址、scope、token 交换都是装着的那个 Claude Code 自己的，所以永远与它一致。
 *
 * 续期：在账号目录里运行 `claude -p /usage`（Claude Code 自己回答的命令，不调
 * 模型），它在 token 快过期时自己刷新，之后回读目录里的新凭证（./credentials）。
 */

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import type { ProviderConnection } from "~/lib/provider-connections"

import { PATHS } from "~/lib/paths"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import { globalTimers } from "~/lib/timer-registry"

import {
  claudeConfigDir,
  claudeHome,
  claudeLaunchCommand,
  findClaudeBinary,
} from "./binary"
import {
  type ClaudeDirSignIn,
  clearClaudeDirSignIn,
  readClaudeDirSignIn,
  syncClaudeConfigDir,
  withClaudeDirLock,
} from "./credentials"
import { cleanClaudeEnv } from "./env"
import { claudeSignInLost } from "./errors"

const LINK_WAIT_MS = 20_000
const SIGN_IN_TTL_MS = 15 * 60_000
const FINISH_WAIT_MS = 90_000
const USAGE_TIMEOUT_MS = 45_000

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g
const AUTHORIZE_URL = /https:\/\/\S+\/oauth\/authorize\?\S+/

interface PendingSignIn {
  dir: string
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  output: Array<string>
  exited: Promise<number>
  timer: ReturnType<typeof setTimeout>
}

const pending = new Map<string, PendingSignIn>()

/** 登录成功后从 Claude Code 读到的东西。 */
interface ClaudeCliSignInResult {
  signIn: ClaudeDirSignIn
  email?: string
  accountId?: string
  organizationId?: string
  organizationName?: string
}

function requireClaude(): string {
  const binary = findClaudeBinary()
  if (!binary)
    throw new Error(
      "Install Claude Code (the `claude` command) on this server first: copilot-api signs in to Claude through it.",
    )
  return binary
}

function lastLine(output: Array<string>): string | undefined {
  const lines = output
    .join("")
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^Paste code here if prompted >/, "").trim())
    .filter(Boolean)
  return lines.at(-1)
}

/** 旧版 Claude Code 不认识 `--claudeai`：给出升级提示，而不是它自己的 "unknown option"。 */
function failureMessage(output: Array<string>): string {
  const last = lastLine(output)
  if (last && /unknown (option|command)/i.test(output.join("")))
    return `This Claude Code is too old to sign in (${last}); update it with \`claude update\` and try again`
  return last ?? "claude auth login did not finish"
}

function collect(
  stream: ReadableStream<Uint8Array>,
  output: Array<string>,
): void {
  void (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of stream)
      output.push(decoder.decode(chunk, { stream: true }))
  })()
}

async function removeSignIn(state: string): Promise<void> {
  const entry = pending.get(state)
  if (!entry) return
  pending.delete(state)
  globalTimers.clearTimeout(entry.timer)
  try {
    entry.proc.kill()
  } catch {
    // Already gone.
  }
  const exited = await Promise.race([
    entry.exited.then(
      () => true,
      () => true,
    ),
    Bun.sleep(2_000).then(() => false),
  ])
  if (!exited) {
    try {
      entry.proc.kill("SIGKILL")
    } catch {
      // Best effort.
    }
    await Promise.race([
      entry.exited.then(
        () => true,
        () => true,
      ),
      Bun.sleep(1_000),
    ])
  }
  await clearClaudeDirSignIn(entry.dir).catch(() => undefined)
  await fs
    .rm(entry.dir, { recursive: true, force: true })
    .catch(() => undefined)
}

async function waitForLink(entry: PendingSignIn): Promise<string> {
  const deadline = Date.now() + LINK_WAIT_MS
  let exited = false
  void entry.exited.then(() => {
    exited = true
  })
  while (Date.now() < deadline) {
    const link = AUTHORIZE_URL.exec(
      entry.output.join("").replace(ANSI, ""),
    )?.[0]
    if (link) return link
    if (exited) throw new Error(failureMessage(entry.output))
    await Bun.sleep(50)
  }
  throw new Error(
    `claude auth login gave no link to open in ${LINK_WAIT_MS / 1000}s${
      lastLine(entry.output) ? `: ${lastLine(entry.output)}` : ""
    }`,
  )
}

/** 这次登录的 state：打印的链接里有就用它，否则等"浏览器"收到的完整链接。 */
async function openedState(
  opened: string,
  printed: string,
): Promise<string | undefined> {
  const own = new URL(printed).searchParams.get("state")
  if (own) return own
  for (let waited = 0; waited < 3_000; waited += 50) {
    const url = await fs.readFile(opened, "utf8").catch(() => "")
    if (url.trim()) {
      try {
        return new URL(url.trim()).searchParams.get("state") ?? undefined
      } catch {
        return undefined
      }
    }
    await Bun.sleep(50)
  }
  return undefined
}

/** 启动 `claude auth login --claudeai`，返回要打开的授权链接和它的 state。 */
export async function startClaudeCliSignIn(options: {
  proxyUrl?: string
}): Promise<{ authUrl: string; state: string }> {
  const binary = requireClaude()
  // 同一时间只有一个 Claude 登录（管理端按 provider 互斥），旧的直接结束。
  await Promise.all([...pending.keys()].map(removeSignIn))
  const dir = path.join(PATHS.CACHE_DIR, "claude-signin", randomUUID())
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  // 不让它去开服务器上的浏览器：链接交给管理端打开。它交给"浏览器"的完整
  // 链接只记下来取 state —— 打印出来的那条是短链，不带 state。
  const browser = path.join(dir, "browser.sh")
  const opened = path.join(dir, ".opened-url")
  await fs.writeFile(
    browser,
    `#!/bin/sh\nprintf '%s' "$1" > '${opened.replaceAll("'", "'\\''")}'\n`,
    { mode: 0o700 },
  )
  const proc = Bun.spawn(
    [...claudeLaunchCommand(binary), "auth", "login", "--claudeai"],
    {
      cwd: dir,
      env: cleanClaudeEnv(process.env, {
        proxyUrl: options.proxyUrl,
        overrides: {
          CLAUDE_CONFIG_DIR: dir,
          BROWSER: process.platform === "win32" ? undefined : browser,
        },
      }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const output: Array<string> = []
  collect(proc.stdout, output)
  collect(proc.stderr, output)
  const entry: PendingSignIn = {
    dir,
    proc,
    output,
    exited: proc.exited,
    timer: globalTimers.timeout(() => void removeSignIn(state), SIGN_IN_TTL_MS),
  }
  let state: string = randomUUID()
  pending.set(state, entry)
  try {
    const authUrl = await waitForLink(entry)
    const linkState = await openedState(opened, authUrl)
    if (linkState) {
      pending.delete(state)
      state = linkState
      pending.set(state, entry)
    }
    return { authUrl, state }
  } catch (error) {
    await removeSignIn(state)
    throw error
  }
}

async function readProfile(dir: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(path.join(dir, ".claude.json"), "utf8"),
    ) as { oauthAccount?: Record<string, unknown> }
    return parsed.oauthAccount ?? {}
  } catch {
    return {}
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * 把授权页给出的 code 交给等待中的 `claude auth login`，等它登录完，读出它
 * 保存的登录与账号身份。贴的是整段地址或只有 code 时，补上这次登录的 state。
 */
export async function finishClaudeCliSignIn(
  state: string,
  code: string,
): Promise<ClaudeCliSignInResult> {
  const entry = pending.get(state)
  if (!entry) throw new Error("This Claude sign-in is over; start it again")
  const pasted = code.trim()
  const answer = pasted.includes("#") ? pasted : `${pasted}#${state}`
  try {
    entry.proc.stdin.write(`${answer}\n`)
    await entry.proc.stdin.flush()
    const exitCode = await Promise.race([
      entry.exited,
      Bun.sleep(FINISH_WAIT_MS).then(() => undefined),
    ])
    if (exitCode === undefined)
      throw new Error("claude auth login did not finish; start it again")
    if (exitCode !== 0) throw new Error(failureMessage(entry.output))
    const read = await readClaudeDirSignIn(entry.dir)
    if (read.state !== "ok" || !read.signIn.refreshToken)
      throw new Error("Claude Code signed in but kept no sign-in to read")
    const profile = await readProfile(entry.dir)
    return {
      signIn: read.signIn,
      email: text(profile.emailAddress),
      accountId: text(profile.accountUuid),
      organizationId: text(profile.organizationUuid),
      organizationName: text(profile.organizationName),
    }
  } finally {
    await removeSignIn(state)
  }
}

/** 在账号目录里运行 `claude -p /usage`，让 Claude Code 按需刷新它的登录。 */
async function runClaudeUsage(connection: ProviderConnection): Promise<void> {
  const binary = requireClaude()
  const home = claudeHome(connection.id)
  await fs.mkdir(home, { recursive: true })
  const proc = Bun.spawn(
    [
      ...claudeLaunchCommand(binary),
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--no-session-persistence",
    ],
    {
      cwd: home,
      env: cleanClaudeEnv(process.env, {
        proxyUrl: getConnectionProxyUrl(connection),
        overrides: { CLAUDE_CONFIG_DIR: claudeConfigDir(connection.id) },
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: USAGE_TIMEOUT_MS,
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const said = `${stdout}\n${stderr}`.trim()
  if (claudeSignInLost(said))
    throw new Error(`invalid_grant: ${said.slice(0, 500)}`)
  if (exitCode !== 0)
    throw new Error(
      `Claude Code /usage failed (exit ${exitCode}): ${said.slice(0, 500)}`,
    )
}

/**
 * 刷新调度与 401 恢复的续期：先回读目录（Claude Code 可能已在请求里刷新过），
 * 没变化就让 Claude Code 跑一次 /usage 再回读。仍没有新 token 时报瞬态错误，
 * 由调度退避重试，绝不自己调 token 接口。
 */
export async function renewClaudeCliSignIn(
  connection: ProviderConnection,
): Promise<void> {
  await withClaudeDirLock(connection.id, async () => {
    if (await syncClaudeConfigDir(connection)) return
    await runClaudeUsage(connection)
    if (await syncClaudeConfigDir(connection)) return
    throw new Error(
      "Claude Code did not renew the sign-in yet; it refreshes only close to expiry",
    )
  })
}

/** End every in-progress sign-in, killing its CLI process and removing its temp dir. */
export async function closeClaudeCliSignIns(): Promise<void> {
  await Promise.allSettled([...pending.keys()].map(removeSignIn))
}

/** 测试用：结束所有进行中的登录。 */
export async function resetClaudeCliSignInsForTest(): Promise<void> {
  await closeClaudeCliSignIns()
}
