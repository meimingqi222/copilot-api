import { createReadStream } from "node:fs"
import { appendFile, mkdir, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

import type { LogEntry, RequestLogRecord } from "~/lib/log-store"

import {
  dateKeyFromDate,
  maybeEnforceLogStorageLimits,
  readLogRotationConfig,
  REQUEST_LOG_JSONL_PATTERN,
} from "~/lib/log-rotation"
import { logger } from "~/lib/logger"
import { isLlmRequest } from "~/lib/llm-request"
import { createDumpSanitizer } from "~/lib/request-dump-sanitizer"

interface ActiveLogTarget {
  logDir: string
  dateKey: string
  segment: number
  file: string
  size: number
}

let appendQueue = Promise.resolve()
let activeTarget: ActiveLogTarget | undefined

function isPersistEnabled(): boolean {
  const value = process.env["LOG_PERSIST"]
  return value !== "0" && value !== "false"
}

export async function appendRequestLog(entry: RequestLogRecord): Promise<void> {
  if (!isPersistEnabled()) return
  const config = readLogRotationConfig()
  const operation = appendQueue.then(() =>
    appendRequestLogSerialized(entry, config),
  )
  appendQueue = operation.catch(() => undefined)
  await operation
}

async function appendRequestLogSerialized(
  entry: RequestLogRecord,
  config: ReturnType<typeof readLogRotationConfig>,
): Promise<void> {
  try {
    const line = `${JSON.stringify(sanitizePersistedEntry(entry))}\n`
    const lineBytes = Buffer.byteLength(line)
    const dateKey = dateKeyFromDate(new Date(entry.timestamp))
    const target = await resolveAppendTarget(
      config.logDir,
      dateKey,
      lineBytes,
      config.maxFileBytes,
    )
    try {
      await appendFile(target.file, line, "utf8")
    } catch (error) {
      if ((error as { code?: string } | undefined)?.code !== "ENOENT") {
        throw error
      }
      // Directory or active segment disappeared externally — re-initialize once.
      activeTarget = undefined
      const fresh = await resolveAppendTarget(
        config.logDir,
        dateKey,
        lineBytes,
        config.maxFileBytes,
      )
      await appendFile(fresh.file, line, "utf8")
      fresh.size += lineBytes
      if (maybeEnforceLogStorageLimits(config, lineBytes)) {
        activeTarget = undefined
      }
      return
    }
    target.size += lineBytes
    if (maybeEnforceLogStorageLimits(config, lineBytes)) {
      activeTarget = undefined
    }
  } catch (error) {
    activeTarget = undefined
    logger.warn("Failed to persist request log:", error)
  }
}

async function resolveAppendTarget(
  logDir: string,
  dateKey: string,
  lineBytes: number,
  maxFileBytes: number,
): Promise<ActiveLogTarget> {
  if (
    activeTarget
    && activeTarget.logDir === logDir
    && activeTarget.dateKey === dateKey
  ) {
    if (activeTarget.size > 0 && activeTarget.size + lineBytes > maxFileBytes) {
      const nextSegment = activeTarget.segment + 1
      activeTarget = {
        logDir,
        dateKey,
        segment: nextSegment,
        file: join(logDir, buildRequestLogFileName(dateKey, nextSegment)),
        size: 0,
      }
    }
    return activeTarget
  }

  await mkdir(logDir, { recursive: true })
  const segments = (await listRequestLogFiles(logDir))
    .filter((file) => file.dateKey === dateKey)
    .sort((a, b) => a.segment - b.segment)
  let segment = segments.at(-1)?.segment ?? 0
  let file = join(logDir, buildRequestLogFileName(dateKey, segment))
  let size = 0
  try {
    size = (await stat(file)).size
  } catch {
    // A missing initial segment starts at size zero.
  }
  if (size > 0 && size + lineBytes > maxFileBytes) {
    segment += 1
    file = join(logDir, buildRequestLogFileName(dateKey, segment))
    size = 0
  }
  activeTarget = { logDir, dateKey, segment, file, size }
  return activeTarget
}

function buildRequestLogFileName(dateKey: string, segment: number): string {
  return segment === 0 ?
      `requests-${dateKey}.jsonl`
    : `requests-${dateKey}.${segment}.jsonl`
}

const ERROR_MAX_LENGTH = 500
const SNIPPET_MAX_LENGTH = 512

/**
 * Persisted logs are on by default, so they get the same secret scrubber as the
 * request dump rather than the weaker diagnostic-snippet filter: credentials in
 * upstream error echoes (`sk-…`, `ghp_…`, `passwd=…`) must not reach disk in
 * clear text. One sanitizer per entry lets a secret learned from one error field
 * also mask its echo in another.
 */
function sanitizePersistedErrors(entry: RequestLogRecord): void {
  const sources = [
    entry.error,
    entry.errorSnippet,
    entry.diagnosticError?.message,
    ...(entry.attempts ?? []).map((attempt) => attempt.errorSnippet),
  ].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  if (sources.length === 0) return
  const scrub = createDumpSanitizer(sources)
  const clean = (value: string | undefined, maxLength: number) =>
    value ? scrub.snippet(value).slice(0, maxLength) : undefined
  entry.error = clean(entry.error, ERROR_MAX_LENGTH)
  entry.errorSnippet = clean(entry.errorSnippet, SNIPPET_MAX_LENGTH)
  if (entry.diagnosticError) {
    entry.diagnosticError = {
      ...entry.diagnosticError,
      message:
        clean(entry.diagnosticError.message, ERROR_MAX_LENGTH)
        ?? "Request failed",
    }
  }
  entry.attempts = entry.attempts?.map((attempt) => ({
    ...attempt,
    errorSnippet: clean(attempt.errorSnippet, SNIPPET_MAX_LENGTH),
  }))
}

export function sanitizePersistedEntry(
  entry: RequestLogRecord,
): RequestLogRecord {
  const sanitized = { ...entry }
  delete sanitized.sessionId
  if (sanitized.upstreamBaseUrl) {
    try {
      sanitized.upstreamBaseUrl = new URL(sanitized.upstreamBaseUrl).origin
    } catch {
      delete sanitized.upstreamBaseUrl
    }
  }
  sanitizePersistedErrors(sanitized)
  return sanitized
}

interface RequestLogFile {
  name: string
  dateKey: string
  segment: number
}

async function listRequestLogFiles(
  logDir: string,
): Promise<Array<RequestLogFile>> {
  try {
    return (await readdir(logDir)).flatMap((name) => {
      const match = REQUEST_LOG_JSONL_PATTERN.exec(name)
      return match ?
          [{ name, dateKey: match[1], segment: Number(match[2] || 0) }]
        : []
    })
  } catch {
    return []
  }
}

export async function* iteratePersistedRequestLogs(options?: {
  newestFirst?: boolean
}): AsyncGenerator<LogEntry> {
  const logDir = readLogRotationConfig().logDir
  const files = (await listRequestLogFiles(logDir)).sort((a, b) =>
    a.dateKey === b.dateKey ?
      a.segment - b.segment
    : a.dateKey.localeCompare(b.dateKey),
  )
  if (options?.newestFirst) files.reverse()
  for (const file of files) {
    const lines = createInterface({
      input: createReadStream(join(logDir, file.name), { encoding: "utf8" }),
      crlfDelay: Infinity,
    })
    if (options?.newestFirst) {
      const fileEntries: Array<LogEntry> = []
      for await (const line of lines) parseLine(line, fileEntries)
      for (const entry of fileEntries.reverse()) yield entry
    } else {
      for await (const line of lines) {
        const parsed: Array<LogEntry> = []
        parseLine(line, parsed)
        if (parsed[0]) yield parsed[0]
      }
    }
  }
}

function parseLine(line: string, output: Array<LogEntry>): void {
  if (!line) return
  try {
    output.push(JSON.parse(line) as LogEntry)
  } catch {
    // Ignore a partial final line left by an interrupted append.
  }
}

export async function readPersistedRequestLogs(options?: {
  llmOnly?: boolean
  timeFrom?: number
  timeTo?: number
  limit?: number
}): Promise<Array<LogEntry>> {
  const entries: Array<LogEntry> = []
  for await (const entry of iteratePersistedRequestLogs({
    newestFirst: true,
  })) {
    if (options?.timeFrom !== undefined && entry.timestamp < options.timeFrom)
      continue
    if (options?.timeTo !== undefined && entry.timestamp > options.timeTo)
      continue
    if (options?.llmOnly && !isLlmRequest(entry)) continue
    entries.push(entry)
    if (options?.limit && entries.length >= options.limit) break
  }
  return entries
}

export async function findPersistedRequestLog(
  requestId: string,
): Promise<LogEntry | undefined> {
  for await (const entry of iteratePersistedRequestLogs({
    newestFirst: true,
  })) {
    if (entry.requestId === requestId) return entry
  }
  return undefined
}

export function appendRequestLogSync(entry: RequestLogRecord): void {
  void appendRequestLog(entry)
}
