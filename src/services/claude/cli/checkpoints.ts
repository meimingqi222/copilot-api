import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import { jsonObject } from "~/services/claude/cli/tui-events"

const MAX_BYTES = 20 * 1024 * 1024
const LIFETIME = 60 * 60_000
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

export async function pruneClaudeCheckpoints(
  projectDir: string,
): Promise<void> {
  const dir = path.join(projectDir, ".copilot-checkpoints")
  const records = await Promise.all(
    (await fs.readdir(dir).catch(() => []))
      .filter((name) => /^[\da-f]{64}\.jsonl$|^[\da-f-]{36}\.tmp$/.test(name))
      .map(async (name) => ({
        name,
        at:
          (await fs.stat(path.join(dir, name)).catch(() => undefined))?.mtimeMs
          ?? 0,
      })),
  )
  records.sort((a, b) => b.at - a.at)
  await Promise.all(
    records
      .filter(
        (record, index) =>
          Date.now() - record.at > LIFETIME
          || (index >= 16 && record.name.endsWith(".jsonl")),
      )
      .map((record) => fs.rm(path.join(dir, record.name), { force: true })),
  )
}

export async function claudeTranscript(
  configDir: string,
  id: string,
): Promise<string | undefined> {
  if (!UUID.test(id)) return
  const projects = path.join(configDir, "projects")
  for (const project of await fs
    .readdir(projects, { withFileTypes: true })
    .catch(() => [])) {
    if (!project.isDirectory()) continue
    const file = path.join(projects, project.name, `${id}.jsonl`)
    if ((await fs.lstat(file).catch(() => undefined))?.isFile()) return file
  }
  return undefined
}

/** A checkpoint is immutable and ends at the reply we actually returned. */
export async function saveClaudeCheckpoint(options: {
  configDir: string
  id: string
  key: string
  replyId: string
  stop: string
  calls: Array<string>
}): Promise<void> {
  if (!options.replyId) return
  const deadline = Date.now() + 750
  do {
    if (await saveClaudeCheckpointOnce(options)) return
    if (Date.now() >= deadline) return
    // SDK tool events can arrive before the CLI flushes its native JSONL.
    await Bun.sleep(40)
  } while (Date.now() < deadline)
}

async function saveClaudeCheckpointOnce(
  options: Parameters<typeof saveClaudeCheckpoint>[0],
): Promise<boolean> {
  const { configDir, id, key, replyId, stop, calls } = options
  const file = await claudeTranscript(configDir, id)
  if (!file) return false
  // Bound the read itself: a live Claude process can still append to the transcript.
  const source = await Bun.file(file)
    .slice(0, MAX_BYTES + 1)
    .arrayBuffer()
  if (source.byteLength > MAX_BYTES) return true
  const text = new TextDecoder().decode(source)
  const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n")
  const seenCalls = new Set<string>()
  let end = -1
  let first = -1
  for (const [index, line] of lines.entries()) {
    if (!line.includes(replyId)) continue
    const row = jsonObject(JSON.parse(line))
    if (row?.type !== "assistant" || row.isSidechain) continue
    const message = jsonObject(row.message)
    if (message?.id !== replyId) continue
    if (first < 0) first = index
    if (Array.isArray(message.content))
      for (const value of message.content) {
        const block = jsonObject(value)
        if (block?.type === "tool_use" && typeof block.id === "string")
          seenCalls.add(block.id)
      }
    if (
      message.stop_reason === stop
      || (stop === "tool_use" && calls.every((call) => seenCalls.has(call)))
    )
      end = index
  }
  if (end < 0 || calls.some((call) => !seenCalls.has(call))) return false
  // Claude Code inserts an interruption for unfinished tool calls on resume,
  // before it reads stdin. Reconstruct that reply plus its results as text.
  const count = calls.length ? first : end + 1
  if (count < 1) return true
  const dir = path.join(path.dirname(file), ".copilot-checkpoints")
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, randomUUID() + ".tmp")
  try {
    await fs.writeFile(temp, lines.slice(0, count).join("\n") + "\n", {
      mode: 0o600,
    })
    await fs.rename(temp, path.join(dir, `${key}.jsonl`))
  } finally {
    await fs.rm(temp, { force: true })
  }
  // Keep the same bounded idle horizon, even if the daemon restarts repeatedly.
  await pruneClaudeCheckpoints(path.dirname(file))
  return true
}

export async function forkClaudeCheckpoint(
  configDir: string,
  key: string,
): Promise<{ id: string; file: string } | undefined> {
  const projects = path.join(configDir, "projects")
  for (const project of await fs
    .readdir(projects, { withFileTypes: true })
    .catch(() => [])) {
    if (!project.isDirectory()) continue
    const dir = path.join(projects, project.name)
    const source = path.join(dir, ".copilot-checkpoints", `${key}.jsonl`)
    const stat = await fs.lstat(source).catch(() => undefined)
    if (
      !stat?.isFile()
      || Date.now() - stat.mtimeMs > LIFETIME
      || stat.size > MAX_BYTES
    )
      continue
    const id = randomUUID()
    const file = path.join(dir, `${id}.jsonl`)
    const lines = (await Bun.file(source).text()).trimEnd().split("\n")
    const content =
      lines
        .map((line) => {
          const row = jsonObject(JSON.parse(line))
          if (!row) throw new Error("Invalid Claude checkpoint row")
          return JSON.stringify(
            "sessionId" in row ? { ...row, sessionId: id } : row,
          )
        })
        .join("\n") + "\n"
    await fs.writeFile(file, content, { mode: 0o600, flag: "wx" })
    return { id, file }
  }
  return undefined
}
