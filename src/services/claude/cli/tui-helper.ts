import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import os from "node:os"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import type { IPty } from "node-pty"
import { Terminal } from "@xterm/headless"

import {
  bracketClaudePaste,
  claudePasteGroups,
  cleanClaudePaste,
  interactiveClaudeArgs,
} from "~/services/claude/cli/tui-args"
import { ClaudeTuiEvents, jsonObject } from "~/services/claude/cli/tui-events"
import { JsonlTail } from "~/services/claude/cli/tui-tail"
import { redactAndTruncate } from "~/services/claude/cli/redact"
import { claudeSignInLost } from "~/services/claude/cli/errors"
import { ClaudeTuiImages } from "~/services/claude/cli/tui-images"
import type { AnthropicImageSource } from "~/services/protocols/anthropic/types"

interface ClaudeTuiConfig {
  command: Array<string>
  args: Array<string>
  cwd: string
  configDir: string
  tmpDir: string
  resumeFile?: string
}

const TUI_FAST = process.env.COPILOT_API_CLAUDE_TUI_FAST_POLL === "1"
const TUI_READY_SETTLE_MS = TUI_FAST ? 15 : 300
const TUI_READY_POLL_MS = TUI_FAST ? 10 : 100
const TUI_SUBMIT_SETTLE_MS = TUI_FAST ? 15 : 150
const TUI_ECHO_POLL_MS = TUI_FAST ? 5 : 50
const TUI_STOP_WAIT_MS = TUI_FAST ? 300 : 3000
const TUI_SCREEN_THROTTLE_MS = TUI_FAST ? 0 : 500
const TUI_DIALOG_SETTLE_MS = TUI_FAST ? 30 : 300
const TUI_DIALOG_KEY_RETRY_MS = TUI_FAST ? 80 : 1000
const TUI_DIALOG_REPRESS_MS = TUI_FAST ? 60 : 700
const TUI_EXIT_DRAIN_DEADLINE_MS = TUI_FAST ? 250 : 2000
const TUI_EXIT_DRAIN_QUIET_MS = TUI_FAST ? 40 : 250
const TUI_EXIT_DRAIN_POLL_MS = TUI_FAST ? 10 : 25

const emit = (value: unknown): void => {
  process.stdout.write(JSON.stringify(value) + "\n")
}

class ClaudeTuiStartupError extends Error {}
class ClaudeTuiSignInError extends Error {}
class ClaudeTuiInputCutError extends Error {}

function samePastedText(expected: string, actual: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/gu, " ").trim()
  const wanted = normalize(expected)
  if (wanted === normalize(actual)) return true
  // Only unwrap a matched native boundary (including Claude's HTML-escaped spelling).
  return (
    wanted
    === normalize(
      actual
        .replace(
          /\n\n<pasted_content id="([\w-]+)">\n([\s\S]*?)\n<\/pasted_content id="\1">\n\n/g,
          "$2",
        )
        .replace(
          /\n\n&lt;pasted_content id=&quot;([\w-]+)&quot;&gt;\n([\s\S]*?)\n&lt;\/pasted_content id=&quot;\1&quot;&gt;\n\n/g,
          "$2",
        ),
    )
  )
}

function safeScreen(text: string, maxLength: number): string {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN
  const safe = text.replace(
    /\/_internal\/claude-mcp\/[\da-f-]{36}/gi,
    "/_internal/claude-mcp/[REDACTED]",
  )
  return redactAndTruncate(
    token ? safe.replaceAll(token, "[REDACTED:oauth]") : safe,
    maxLength,
  )
}

/** An isolated helper keeps PTY native handles outside the server's event loop. */
class ClaudeTuiHelper {
  private terminal: Pick<IPty, "write" | "kill"> | undefined
  private readonly screen = new Terminal({
    cols: 200,
    rows: 50,
    scrollback: 100,
    allowProposedApi: true,
  })
  private readonly updates = new Terminal({
    cols: 200,
    rows: 50,
    scrollback: 0,
    allowProposedApi: true,
  })
  private beforePaste = ""
  private ended = false
  private terminalPid: number | undefined
  private bytesRead = 0
  private lastPaint = 0
  private screenSaved = 0
  private screenDirty = false
  private cancelled = false
  private stopping: Promise<void> | undefined
  private transcript: string | undefined
  private rows = 0
  private terminalExited: Promise<void> = Promise.resolve()
  private readonly sessionId: string
  private readonly tapTail = new JsonlTail()
  private readonly transcriptTail = new JsonlTail()
  private readonly events = new ClaudeTuiEvents(emit)
  private readonly preload: string
  private readonly tapFile: string
  private readonly effortFile: string
  private readonly config: ClaudeTuiConfig
  private readonly images: ClaudeTuiImages
  private readonly cancellation = new AbortController()
  private expectedInput?: { words: string; images: number }
  private readonly verifyInput =
    (process.platform === "win32" && Number(os.release().split(".")[2]) < 22000)
    || process.env.COPILOT_API_CLAUDE_VERIFY_TUI_INPUT === "1"
  constructor(config: ClaudeTuiConfig) {
    this.config = config
    const resume = config.args.indexOf("--resume")
    this.sessionId = resume < 0 ? randomUUID() : config.args[resume + 1]
    if (resume >= 0) this.transcript = config.resumeFile
    this.images = new ClaudeTuiImages(config.tmpDir)
    this.preload = `.copilot-tui-${this.sessionId}.js`
    this.tapFile = path.join(config.tmpDir, "tap.jsonl")
    this.effortFile = path.join(config.tmpDir, "effort.json")
  }

  async run(): Promise<number> {
    const stop = () => {
      this.cancelled = true
      return this.stop()
    }
    process.once("SIGTERM", stop)
    process.once("SIGINT", stop)
    process.stdin.once("end", stop)
    try {
      try {
        await this.start()
        await this.ready()
        if (
          process.env.COPILOT_API_CLAUDE_GUARD
          && !(await Bun.file(this.tapFile).text()).startsWith('{"tap":"on"}\n')
        )
          throw new Error(
            "The interactive safeguards tap is unavailable; refusing to send reduced safeguards",
          )
      } catch (error) {
        if (error instanceof ClaudeTuiSignInError) throw error
        const message = safeScreen(String(error), 2000)
        process.stderr.write(`claude-tui: ${message}\n`)
        throw new ClaudeTuiStartupError(
          this.config.resumeFile ?
            "Claude Code could not open the saved session"
          : message,
        )
      }
      emit({ type: "system", subtype: "init", session_id: this.sessionId })
      const input = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      })
      let inputError: unknown
      const readInput = (async () => {
        try {
          for await (const line of input) await this.input(line)
        } catch (error) {
          inputError = error
        } finally {
          this.ended = true
        }
      })()
      try {
        while (!this.ended) {
          await this.poll()
          await Bun.sleep(20)
        }
        await this.poll()
        if (inputError && !this.cancelled) throw inputError
      } finally {
        this.ended = true
        input.close()
        process.stdin.destroy()
        await readInput
      }
      return 0
    } finally {
      process.removeListener("SIGTERM", stop)
      process.removeListener("SIGINT", stop)
      process.stdin.removeListener("end", stop)
      await this.stop()
      this.screen.dispose()
      this.updates.dispose()
      await this.images.clearFiles()
      await fs.rm(path.join(this.config.cwd, this.preload), { force: true })
      if (this.transcript) {
        await fs.rm(this.transcript, { force: true })
        await fs.rm(this.transcript.slice(0, -6), {
          force: true,
          recursive: true,
        })
      }
    }
  }

  private async start(): Promise<void> {
    await fs.writeFile(this.tapFile, "", { mode: 0o600 })
    await fs.writeFile(this.effortFile, "{}", { mode: 0o600 })
    if (this.transcript)
      this.transcriptTail.skip((await fs.stat(this.transcript)).size)
    await fs.copyFile(
      path.join(import.meta.dirname, "tui-tap.js"),
      path.join(this.config.cwd, this.preload),
    )
    // Only our own service-owned config is initialized, never the user's ~/.claude.
    const prefsFile = path.join(this.config.configDir, ".claude.json")
    let prefs: Record<string, unknown> = {}
    try {
      prefs = jsonObject(JSON.parse(await fs.readFile(prefsFile, "utf8"))) ?? {}
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (!prefs.hasCompletedOnboarding || !prefs.theme)
      await fs.writeFile(
        prefsFile,
        JSON.stringify({
          ...prefs,
          hasCompletedOnboarding: true,
          theme: prefs.theme ?? "dark",
        }),
        { mode: 0o600 },
      )
    const env = {
      ...process.env,
      TERM: "xterm-256color",
      COPILOT_API_CLAUDE_TAP: this.tapFile,
      COPILOT_API_CLAUDE_PRELOAD: this.preload,
      COPILOT_API_CLAUDE_EFFORT: this.effortFile,
      BUN_OPTIONS:
        `${process.env.BUN_OPTIONS ?? ""} --preload ./${this.preload}`.trim(),
    }
    const [binary, ...prefix] = this.config.command
    if (this.cancelled) throw new Error("Interactive startup cancelled")
    const args = [
      ...prefix,
      ...interactiveClaudeArgs(this.config.args, this.sessionId),
    ]
    // Bun's native PTY avoids node-pty's incompatible native addon on POSIX.
    if (process.platform !== "win32" && typeof Bun.Terminal === "function") {
      const child = Bun.spawn([binary, ...args], {
        cwd: this.config.cwd,
        env,
        terminal: {
          cols: 200,
          rows: 50,
          name: "xterm-256color",
          data: (_terminal, data) => this.paint(data),
        },
      })
      this.terminal = {
        write: (data) => child.terminal?.write(data),
        kill: () => child.kill(),
      }
      this.terminalPid = child.pid
      this.terminalExited = child.exited.then(() =>
        this.terminalEnded(() => child.terminal?.close()),
      )
    } else {
      const { spawn } = await import("node-pty")
      const terminal = spawn(binary, args, {
        cwd: this.config.cwd,
        env,
        cols: 200,
        rows: 50,
        name: "xterm-256color",
      })
      this.terminal = terminal
      this.terminalPid = terminal.pid
      terminal.onData((text) => this.paint(text))
      this.terminalExited = new Promise((resolve) =>
        terminal.onExit(() => {
          void this.terminalEnded().then(resolve)
        }),
      )
    }
    this.screen.onData((data) => this.terminal?.write(data))
  }

  private paint(data: string | Uint8Array): void {
    this.bytesRead +=
      typeof data === "string" ? Buffer.byteLength(data) : data.byteLength
    this.lastPaint = Date.now()
    this.screen.write(data, () => {
      this.screenDirty = true
    })
    this.updates.write(data)
  }

  private async terminalEnded(close?: () => void): Promise<void> {
    // Process exit can precede the last PTY data and xterm's queued parsing.
    const exitedAt = Date.now()
    const deadline = exitedAt + TUI_EXIT_DRAIN_DEADLINE_MS
    while (!this.cancelled && Date.now() < deadline) {
      if (
        this.bytesRead
        && Date.now() - Math.max(this.lastPaint, exitedAt)
          >= TUI_EXIT_DRAIN_QUIET_MS
      )
        break
      await Bun.sleep(TUI_EXIT_DRAIN_POLL_MS)
    }
    await new Promise<void>((resolve) => this.screen.write("", resolve))
    close?.()
    this.ended = true
  }

  private plain(screen = this.screen, joinWrapped = false): string {
    const buffer = screen.buffer.active
    const lines: Array<string> = []
    for (let i = buffer.viewportY; i < buffer.viewportY + screen.rows; i++) {
      const line = buffer.getLine(i)
      const text = line?.translateToString(true) ?? ""
      // Redact complete credentials even when the terminal wrapped them across rows.
      if (joinWrapped && line?.isWrapped && lines.length)
        lines[lines.length - 1] += text
      else lines.push(text)
    }
    return lines.join("\n")
  }

  private async saveScreen(): Promise<void> {
    if (
      !this.screenDirty
      || Date.now() - this.screenSaved < TUI_SCREEN_THROTTLE_MS
    )
      return
    this.screenSaved = Date.now()
    this.screenDirty = false
    const file = path.join(this.config.tmpDir, "screen.txt")
    try {
      await fs.writeFile(
        file + ".tmp",
        safeScreen(this.plain(this.screen, true).trimEnd(), 12_000),
        { mode: 0o600 },
      )
      await fs.rename(file + ".tmp", file)
    } catch (error) {
      process.stderr.write(
        `claude-tui: screen snapshot failed: ${redactAndTruncate(String(error))}\n`,
      )
    }
  }

  private prompt(): string {
    const rows = this.plain().split("\n")
    const rules = rows.flatMap((row, index) =>
      /^\s*[─━]{3}/.test(row) ? [index] : [],
    )
    if (rules.length < 2) return ""
    return rows
      .slice(rules.at(-2)! + 1, rules.at(-1)!)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
  }

  private async ready(): Promise<void> {
    const deadline = Date.now() + 45_000
    let yesSince = 0
    let lastKey = 0
    let dialog = ""
    let dialogSince = 0
    let presses = 0
    while (!this.ended && Date.now() < deadline) {
      await this.saveScreen()
      const screen = this.plain()
      const words = screen.replace(/\s+/g, " ")
      if (
        claudeSignInLost(words)
        || /Select login method|Log in with your Claude account|claude\.ai\/oauth\/authorize/.test(
          screen,
        )
      )
        throw new ClaudeTuiSignInError(
          "Authentication required · Sign in again to continue",
        )
      if (words.includes("Bypass Permissions mode"))
        throw new Error(
          "Claude Code asks to accept Bypass Permissions mode; automatic consent is disabled",
        )
      if (screen.includes("trust this folder")) {
        const no = screen.lastIndexOf("No, exit")
        const matches = [...screen.matchAll(/❯\s*Yes,\s*I trust/g)]
        const yes = matches.at(-1)?.index ?? -1
        if (yes > no) {
          yesSince ||= Date.now()
          if (Date.now() - yesSince >= TUI_DIALOG_SETTLE_MS) {
            this.terminal?.write("\r")
            yesSince = 0
          }
        } else if (Date.now() - lastKey > TUI_DIALOG_KEY_RETRY_MS) {
          this.terminal?.write("\x1b[B")
          lastKey = Date.now()
          yesSince = 0
        }
      } else if (
        /keep browser tools off|Choose the text style|Security notes:|terminal setup\?.*Esc to skip/i.test(
          words,
        )
      ) {
        const kind =
          /keep browser tools off/i.test(words) ? "chrome"
          : /terminal setup\?.*Esc to skip/i.test(words) ? "terminal"
          : "onboarding"
        if (dialog !== kind) {
          dialog = kind
          dialogSince = Date.now()
          presses = 0
        }
        if (Date.now() - dialogSince >= TUI_DIALOG_SETTLE_MS) {
          if (presses++ >= 3)
            throw new Error(
              `Claude Code ${kind} dialog takes no answer; run Claude Code once in a terminal`,
            )
          this.terminal?.write(kind === "onboarding" ? "\r" : "\x1b")
          // Keep the grid: a rejected key may cause no redraw at all.
          dialogSince = Date.now() + TUI_DIALOG_REPRESS_MS
        }
      } else if (
        /❯[\s\u00a0]/.test(screen)
        && (await Bun.file(
          path.join(this.config.tmpDir, "tools-listed"),
        ).exists())
      ) {
        await Bun.sleep(TUI_READY_SETTLE_MS)
        return
      }
      await Bun.sleep(TUI_READY_POLL_MS)
    }
    const screen = this.plain(this.screen, true).trim()
    const reason =
      this.ended ? "ended before its prompt" : "showed no prompt in 45s"
    throw new Error(
      `Claude Code ${reason}: ${screen || `nothing on its screen (${this.bytesRead} bytes read); ${await this.waiting()}`}`,
    )
  }

  private async waiting(): Promise<string> {
    if (process.platform === "win32" || !this.terminalPid)
      return "process details unavailable"
    const pid = this.terminalPid
    return new Promise((resolve) =>
      execFile(
        "ps",
        ["-A", "-o", "pid=,ppid=,rss=,command="],
        { encoding: "utf8", timeout: 1000, maxBuffer: 4 * 1024 * 1024 },
        (error, output) => {
          if (error) return resolve("process details unavailable")
          const rows = output.split("\n").flatMap((line) => {
            const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line)
            return match ?
                [
                  {
                    pid: Number(match[1]),
                    parent: Number(match[2]),
                    rss: Number(match[3]),
                    command: match[4],
                  },
                ]
              : []
          })
          const root = rows.find((row) => row.pid === pid)
          if (!root) return resolve("process already exited")
          const descendants = new Set([pid])
          let size = 0
          while (size !== descendants.size) {
            size = descendants.size
            for (const row of rows)
              if (descendants.has(row.parent)) descendants.add(row.pid)
          }
          const children = rows.filter(
            (row) => row.pid !== pid && descendants.has(row.pid),
          )
          if (
            process.platform === "darwin"
            && children.some((row) =>
              /(?:^|[ /])security\s+find-generic-password(?:\s|$)/.test(
                row.command,
              ),
            )
          )
            return resolve(
              "a macOS Keychain read has not answered; allow the Keychain prompt or unlock the login keychain and try again",
            )
          // Arguments may contain credentials. Only program names leave ps.
          const names = [
            ...new Set(
              children.map((row) => path.basename(row.command.split(/\s+/)[0])),
            ),
          ].slice(0, 3)
          resolve(
            `${names.length ? `it waits on ${names.join(", ")}` : "it runs no child command"}, ${Math.round(root.rss / 1024)} MiB resident`,
          )
        },
      ),
    )
  }

  private async input(line: string): Promise<void> {
    const envelope = jsonObject(JSON.parse(line))
    if (envelope?.type === "control_request") {
      const request = jsonObject(envelope.request)
      let error: string | undefined
      try {
        if (request?.subtype !== "initialize") {
          const effort = jsonObject(request?.settings)?.effortLevel
          if (
            request?.subtype !== "apply_flag_settings"
            || typeof effort !== "string"
            || !(await Bun.file(this.effortFile + ".live").exists())
            || (!effort && this.config.args.includes("--effort"))
          )
            throw new Error(
              "Interactive mode requires a fresh run for changed settings",
            )
          // Never write /effort into the account's saved defaults. The tap
          // changes only main API requests, after this atomic acknowledgment.
          await fs.writeFile(
            this.effortFile + ".tmp",
            JSON.stringify({ effort }),
            { mode: 0o600 },
          )
          await fs.rename(this.effortFile + ".tmp", this.effortFile)
        }
      } catch (cause) {
        error = String(cause)
      }
      emit({
        type: "control_response",
        response: {
          subtype: error ? "error" : "success",
          request_id: envelope.request_id,
          response: {},
          error,
        },
      })
      return
    }
    if (envelope?.type !== "user") return
    const content = jsonObject(envelope.message)?.content
    const blocks = Array.isArray(content) ? content.map(jsonObject) : []
    const pieces: Array<{ text?: string; image?: string }> = []
    const signal = AbortSignal.any([
      this.cancellation.signal,
      AbortSignal.timeout(15_000),
    ])
    if (typeof content === "string") pieces.push({ text: content })
    for (const block of blocks) {
      if (block?.type === "text" && typeof block.text === "string")
        pieces.push({ text: block.text })
      else if (block?.type === "image" && jsonObject(block.source))
        pieces.push({
          image: await this.images.write(
            block.source as AnthropicImageSource,
            signal,
          ),
        })
      else throw new Error("Interactive mode requires text or image input")
    }
    const before = this.rows
    let image = 0
    let words = ""
    for (const [index, piece] of pieces.entries()) {
      if (piece.image) {
        await this.beginPaste()
        this.terminal?.write(
          bracketClaudePaste(cleanClaudePaste(piece.image, true)),
        )
        image = await this.imageShown(image)
      } else {
        const text = cleanClaudePaste(piece.text ?? "", index === 0)
        const typed = !text.trim() && pieces.length === 1 ? "." : text
        words += typed
        await this.typeText(typed)
      }
    }
    if (this.verifyInput)
      this.expectedInput = {
        words,
        images: pieces.filter((piece) => piece.image).length,
      }
    await Bun.sleep(TUI_SUBMIT_SETTLE_MS)
    for (let attempt = 0; attempt < 4 && !this.ended; attempt++) {
      this.terminal?.write("\r")
      const sentBy = Date.now() + 3000
      while (!this.ended && Date.now() < sentBy) {
        if (this.rows > before) {
          await this.images.clearFiles()
          return
        }
        await Bun.sleep(TUI_ECHO_POLL_MS)
      }
    }
    throw new Error("Claude Code did not accept the interactive message")
  }

  private async beginPaste(): Promise<void> {
    // Retain cells the TUI reuses, but do not accept a prior paste's marker.
    // xterm applies writes asynchronously; wait for the clear before reading updates.
    await new Promise<void>((resolve) => this.updates.write("\x1b[2J", resolve))
    this.beforePaste = this.prompt()
  }

  private async typeText(text: string): Promise<void> {
    for (const { parts, collapsed } of claudePasteGroups(text)) {
      for (const [index, part] of parts.entries()) {
        if (this.ended)
          throw new Error("Claude Code ended while accepting interactive text")
        if (index === parts.length - 1) await this.beginPaste()
        this.terminal?.write(bracketClaudePaste(part))
      }
      await this.textShown(parts.join(""), collapsed === true)
    }
  }

  private async imageShown(after: number): Promise<number> {
    const deadline = Date.now() + 10_000
    while (!this.ended && Date.now() < deadline) {
      for (const match of this.plain(this.updates).matchAll(
        /\[Image #(\d+)\]/g,
      ))
        if (Number(match[1]) > after) return Number(match[1])
      const prompt = this.prompt()
      const mark = /\[Image #(\d+)\]$/.exec(prompt)
      if (prompt !== this.beforePaste && mark && Number(mark[1]) > after)
        return Number(mark[1])
      await Bun.sleep(TUI_ECHO_POLL_MS)
    }
    throw new Error("Claude Code did not accept the interactive image")
  }

  private async textShown(text: string, collapsed: boolean): Promise<void> {
    const tail = Array.from(text.trim().split("\n").at(-1) ?? "")
      .slice(-16)
      .join("")
      .replace(/\s+/g, " ")
    const deadline =
      Date.now()
      + 10_000
      + Math.floor(Buffer.byteLength(text) / (16 * 1024)) * 1000
    const markers = (screen: string) =>
      [...screen.matchAll(/\[Pasted text #(\d+)/g)].map((match) => match[1])
    const previous = new Set(markers(this.plain()))
    while (!this.ended && Date.now() < deadline) {
      const plain = this.plain(this.updates).replace(/\s+/g, " ")
      const prompt = this.prompt()
      if (
        !tail
        || plain.includes(tail)
        || (prompt !== this.beforePaste && prompt.endsWith(tail))
      )
        return
      if (
        collapsed
        && markers(prompt || plain).some((marker) => !previous.has(marker))
      )
        return
      await Bun.sleep(TUI_ECHO_POLL_MS)
    }
    throw new Error("Claude Code did not accept the interactive text")
  }

  private async poll(): Promise<void> {
    await this.saveScreen()
    if (!this.transcript) {
      const projects = path.join(this.config.configDir, "projects")
      let dirs: Array<string> = []
      try {
        dirs = await fs.readdir(projects)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      for (const dir of dirs) {
        const file = path.join(projects, dir, `${this.sessionId}.jsonl`)
        if (await Bun.file(file).exists()) {
          this.transcript = file
          break
        }
      }
    }
    const rows =
      this.transcript ? await this.transcriptTail.read(this.transcript) : []
    if (this.expectedInput) {
      const user = rows
        .map(jsonObject)
        .find(
          (row) =>
            row?.type === "user"
            && !row.isMeta
            && !row.toolUseResult
            && !row.isSidechain,
        )
      if (!user) return
      this.verifyUserRow(user.message)
    }
    for (const row of await this.tapTail.read(this.tapFile))
      this.events.tap(row)
    let completedTurn = false
    for (const row of rows) {
      const value = jsonObject(row)
      if (
        this.config.resumeFile
        && this.rows === 0
        && isResumePlaceholder(value)
      )
        continue
      if (value?.type === "system" && value.subtype === "turn_duration")
        completedTurn = true
      if (
        (value?.type === "user" && !value.isMeta && !value.toolUseResult)
        || (value?.type === "queue-operation" && value.operation === "enqueue")
      )
        this.rows++
      this.events.transcript(row)
    }
    // The transcript may finish after the first tap read hit EOF. Read the
    // reply's headers before settling, without introducing a timing delay.
    if (completedTurn)
      for (const row of await this.tapTail.read(this.tapFile))
        this.events.tap(row)
    this.events.tick()
  }

  private verifyUserRow(message: unknown): void {
    const expected = this.expectedInput!
    const content = jsonObject(message)?.content
    const blocks = Array.isArray(content) ? content.map(jsonObject) : []
    const words =
      typeof content === "string" ? content : (
        blocks
          .filter((block) => block?.type === "text")
          .map((block) => block?.text)
          .join("")
      )
    const images = blocks.filter((block) => block?.type === "image").length
    this.expectedInput = undefined
    if (images !== expected.images || !samePastedText(expected.words, words))
      throw new ClaudeTuiInputCutError(
        "The console did not deliver the complete Claude Code message; select Print mode or update ConPTY",
      )
  }

  private stop(): Promise<void> {
    this.ended = true
    this.cancellation.abort()
    this.stopping ??= (async () => {
      if (this.terminal) {
        const terminal = this.terminal
        this.terminal = undefined
        terminal.kill()
        await Promise.race([this.terminalExited, Bun.sleep(TUI_STOP_WAIT_MS)])
      }
    })()
    return this.stopping
  }
}

function isResumePlaceholder(row: ReturnType<typeof jsonObject>): boolean {
  const message = jsonObject(row?.message)
  return (
    row?.type === "assistant"
    && message?.model === "<synthetic>"
    && Array.isArray(message.content)
    && message.content.length === 1
    && jsonObject(message.content[0])?.text === "No response requested."
  )
}

export async function runClaudeTuiHelper(args: Array<string>): Promise<number> {
  try {
    if (args.length !== 1) throw new Error("Expected a run configuration file")
    const config = JSON.parse(
      await fs.readFile(args[0], "utf8"),
    ) as ClaudeTuiConfig
    return await new ClaudeTuiHelper(config).run()
  } catch (error) {
    process.stderr.write(`claude-tui: ${redactAndTruncate(String(error))}\n`)
    emit({
      type: "result",
      subtype:
        error instanceof ClaudeTuiStartupError ?
          "copilot_tui_unavailable"
        : "error_during_execution",
      is_error: true,
      result:
        (
          error instanceof ClaudeTuiSignInError
          || error instanceof ClaudeTuiStartupError
          || error instanceof ClaudeTuiInputCutError
        ) ?
          error.message
        : "Claude Code interactive bridge failed; select -p mode or check the server installation",
    })
    return 1
  }
}
