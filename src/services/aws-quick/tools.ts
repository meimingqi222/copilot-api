// Streaming parsers for Quick replies, ported from magpie-aws-quick
// lib/tools.mjs (MIT, see MAGPIE-AWS-QUICK-LICENSE).
//
// Quick has no client-tool channel; the model asks for client tools with a
// ```json {"status":"need_tool","calls":[…]} block (see request.ts). The
// parser streams ordinary Markdown as it arrives and holds back only a
// ```json / bare ``` fence until it closes, so text keeps streaming while
// tools are offered.

export interface ParsedCall {
  name: string
  arguments: Record<string, unknown>
}

interface ParseResult {
  text: string
  calls: Array<ParsedCall>
}

interface ParseEnd extends ParseResult {
  /** A tool request that never ran: cut off mid-block, or not valid JSON. */
  dropped?: "unterminated" | "invalid"
  droppedName?: string
}

/** Longest suffix of `buf` that is a proper prefix of `tag` (0 if none). */
function heldPrefixLen(buf: string, tag: string): number {
  for (let k = Math.min(buf.length, tag.length - 1); k >= 1; k--)
    if (buf.endsWith(tag.slice(0, k))) return k
  return 0
}

const CTRL_ESC: Record<string, string> = {
  "\n": String.raw`\n`,
  "\r": String.raw`\r`,
  "\t": String.raw`\t`,
  "\b": String.raw`\b`,
  "\f": String.raw`\f`,
}

/** Escape raw control characters that sit inside JSON string literals. */
function escapeRawControls(s: string): string {
  let out = ""
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      else if (ch < " ") {
        out +=
          CTRL_ESC[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
        continue
      }
    } else if (ch === '"') inStr = true
    out += ch
  }
  return out
}

/**
 * Last-resort repair: double a backslash that starts no valid JSON escape, so
 * a Windows path written as "D:\work\a.json" parses to that exact path.
 */
function repairInvalidEscapes(s: string): string {
  const simple = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"])
  let out = ""
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (!inStr || ch === '"') {
      if (ch === '"') inStr = !inStr
      out += ch
      continue
    }
    if (ch !== "\\") {
      out += ch
      continue
    }
    const next = s[i + 1]
    const unicode = next === "u" && /^[\da-f]{4}$/i.test(s.slice(i + 2, i + 6))
    if (simple.has(next) || unicode) {
      out += ch + next
      i++
    } else out += "\\\\"
  }
  return out
}

/** The outermost JSON object of a block body, tolerating raw newlines and bad escapes. */
function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const body = raw.trim()
  const start = body.indexOf("{")
  const end = body.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  const span = body.slice(start, end + 1)
  for (const candidate of [
    span,
    escapeRawControls(span),
    repairInvalidEscapes(span),
    repairInvalidEscapes(escapeRawControls(span)),
  ]) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (value && typeof value === "object" && !Array.isArray(value))
        return value as Record<string, unknown>
    } catch {
      // next candidate
    }
  }
  return undefined
}

function parseNeedTool(raw: string): Array<ParsedCall> | undefined {
  const value = parseJsonObject(raw)
  if (value?.status !== "need_tool" || !Array.isArray(value.calls))
    return undefined
  const calls = value.calls.flatMap((item: unknown): Array<ParsedCall> => {
    const call = (item ?? {}) as Record<string, unknown>
    const name = call.name ?? call.tool
    if (typeof name !== "string" || !name) return []
    let input = call.input ?? call.arguments ?? call.args ?? {}
    if (typeof input === "string") {
      try {
        input = JSON.parse(input)
      } catch {
        input = {}
      }
    }
    return [
      {
        name,
        arguments:
          input && typeof input === "object" && !Array.isArray(input) ?
            (input as Record<string, unknown>)
          : {},
      },
    ]
  })
  return calls.length ? calls : undefined
}

const looksLikeToolRequest = (raw: string): boolean =>
  /"status"\s*:\s*"need_tool"/.test(raw)
  || (/"calls"\s*:/.test(raw) && /"name"\s*:/.test(raw))

const guessName = (raw: string): string =>
  /"name"\s*:\s*"([^"\\]{1,128})"/.exec(raw)?.[1] ?? ""

/** A `{"status":"done","text":…}` wrapper some models put around a final answer. */
function doneText(raw: string): string | undefined {
  const value = parseJsonObject(raw)
  return value?.status === "done" && typeof value.text === "string" ?
      value.text
    : undefined
}

/**
 * Streaming, fence-aware need_tool parser. Plain Markdown streams out of
 * push() at once; a ```json or bare ``` fence at a line start is held and
 * scanned for its closing fence with JSON string awareness, so a Write
 * payload carrying literal fences does not cut the block short. A closed
 * need_tool block becomes calls and is never shown; any other block is
 * flushed verbatim. A reply whose first non-blank character is `{` is
 * buffered whole for end().
 */
export function createHonestJsonParser() {
  let buf = ""
  let atStart = true
  let bareJson = false
  let inCodeFence = false
  let inBlock = false
  let fenceOpen = ""
  let blockBody = ""
  let bodyStarted = false
  let inStr = false
  let esc = false
  let dropped: ParseEnd["dropped"]
  let droppedName = ""

  const resetBlock = () => {
    inBlock = false
    fenceOpen = ""
    blockBody = ""
    bodyStarted = false
    inStr = false
    esc = false
  }

  /** Close a held block; returns the text it shows (calls are pushed). */
  const closeBlock = (raw: string, calls: Array<ParsedCall>): string => {
    const opening = fenceOpen
    resetBlock()
    const parsed = parseNeedTool(raw)
    if (parsed) {
      calls.push(...parsed)
      return ""
    }
    const done = doneText(raw)
    if (done !== undefined) return done
    if (looksLikeToolRequest(raw)) {
      // A tool request that is not valid JSON never runs; say so next turn.
      dropped ??= "invalid"
      droppedName ||= guessName(raw)
      return ""
    }
    return `${opening}${raw}\`\`\``
  }

  // One step of the held-block scan; false when more input is needed.
  const scanBlock = (text: Array<string>, calls: Array<ParsedCall>) => {
    if (!bodyStarted) {
      let j = 0
      while (j < buf.length && /\s/.test(buf[j])) j++
      if (j === buf.length) {
        blockBody += buf
        buf = ""
        return false
      }
      if (buf[j] !== "{") {
        // A plain code block: give the opening back and reprocess as text.
        text.push(fenceOpen + blockBody + buf.slice(0, j))
        buf = buf.slice(j)
        resetBlock()
        return true
      }
      bodyStarted = true
      blockBody += buf.slice(0, j + 1)
      buf = buf.slice(j + 1)
    }
    let closeAt = -1
    let holdAt = -1
    for (let i = 0; i < buf.length; i++) {
      if (inStr) {
        if (esc) esc = false
        else if (buf[i] === "\\") esc = true
        else if (buf[i] === '"') inStr = false
        continue
      }
      if (buf.startsWith("```", i)) {
        closeAt = i
        break
      }
      if (i > buf.length - 3 && "```".startsWith(buf.slice(i))) {
        holdAt = i
        break
      }
      if (buf[i] === '"') inStr = true
    }
    if (closeAt < 0) {
      const keep = holdAt >= 0 ? holdAt : buf.length
      blockBody += buf.slice(0, keep)
      buf = buf.slice(keep)
      return false
    }
    const raw = blockBody + buf.slice(0, closeAt)
    buf = buf.slice(closeAt + 3)
    text.push(closeBlock(raw, calls))
    return true
  }

  // One step of the text scan; false when more input is needed.
  const scanText = (text: Array<string>) => {
    const match = /(?:^|\n)([ \t]*)```([^\n]*)\n/.exec(buf)
    if (!match) {
      // Hold only a trailing line that could still become a fence line.
      const last = buf.slice(buf.lastIndexOf("\n") + 1)
      const hold =
        /^[ \t]*`{0,2}$/.test(last) || /^[ \t]*```[\w+-]*$/.test(last) ?
          last.length
        : 0
      text.push(buf.slice(0, buf.length - hold))
      buf = buf.slice(buf.length - hold)
      return false
    }
    const newline = buf[match.index] === "\n" ? 1 : 0
    const lineEnd = match.index + match[0].length
    const info = match[2].trim()
    text.push(buf.slice(0, match.index + newline))
    const fenceLine = buf.slice(match.index + newline, lineEnd)
    buf = buf.slice(lineEnd)
    if (inCodeFence) {
      text.push(fenceLine)
      if (!info) inCodeFence = false
    } else if (!info || info.toLowerCase() === "json") {
      inBlock = true
      fenceOpen = fenceLine
    } else {
      inCodeFence = true
      text.push(fenceLine)
    }
    return true
  }

  const drain = (): ParseResult => {
    const text: Array<string> = []
    const calls: Array<ParsedCall> = []
    for (;;) {
      if (bareJson) break
      if (atStart) {
        const first = /\S/.exec(buf)
        if (!first) break
        atStart = false
        if (buf[first.index] === "{") {
          bareJson = true
          break
        }
      }
      if (!(inBlock ? scanBlock(text, calls) : scanText(text))) break
    }
    return { text: text.join(""), calls }
  }

  const endBareJson = (raw: string): ParseResult => {
    const parsed = parseNeedTool(raw)
    if (parsed) return { text: "", calls: parsed }
    const done = doneText(raw)
    if (done !== undefined) return { text: done, calls: [] }
    if (looksLikeToolRequest(raw)) {
      dropped ??= /^\s*\{[\s\S]*\}\s*$/.test(raw) ? "invalid" : "unterminated"
      droppedName ||= guessName(raw)
      return { text: "", calls: [] }
    }
    return { text: raw, calls: [] }
  }

  return {
    push(delta: string): ParseResult {
      if (!delta) return { text: "", calls: [] }
      buf += delta
      return drain()
    },
    end(): ParseEnd {
      if (bareJson) {
        const raw = buf
        buf = ""
        bareJson = false
        return {
          ...endBareJson(raw),
          dropped,
          droppedName: droppedName || undefined,
        }
      }
      const result = drain()
      let tail = result.text
      if (inBlock) {
        // Cut before the closing fence: a complete body is still a call.
        const raw = blockBody + buf
        const salvaged = parseNeedTool(raw)
        const done = salvaged ? undefined : doneText(raw)
        if (salvaged) result.calls.push(...salvaged)
        else if (done !== undefined) tail += done
        else if (looksLikeToolRequest(raw)) {
          dropped ??= "unterminated"
          droppedName ||= guessName(raw)
        } else tail += fenceOpen + raw
        resetBlock()
      } else tail += buf
      buf = ""
      return {
        text: tail,
        calls: result.calls,
        dropped,
        droppedName: droppedName || undefined,
      }
    },
  }
}

// A Quick citation block holds nothing but markdown links, e.g.
// `<sources> [x](mem://d5e9…) </sources>`; a real XML <sources> never does.
const CITATIONS_ONLY = /^\s*(?:\[[^\]\n]*\]\([^)\s]+\)[\s,;]*)+$/
const SOURCES_SCAN_CAP = 4096

/**
 * Streaming remover for Quick citation blocks the prompt note does not
 * always suppress. Only a `<sources>` block outside a code fence that holds
 * nothing but links is dropped; anything else passes through verbatim.
 */
export function createSourcesStripper() {
  const OPEN = "<sources>"
  const CLOSE = "</sources>"
  let buf = ""
  let inBlock = false
  let inner = ""
  let inFence = false
  const emit = (s: string): string => {
    if ((s.split("```").length - 1) % 2) inFence = !inFence
    return s
  }
  const drain = (): string => {
    let out = ""
    for (;;) {
      if (!inBlock) {
        const open = inFence ? -1 : buf.indexOf(OPEN)
        const fence = buf.indexOf("```")
        if (fence >= 0 && (open < 0 || fence < open)) {
          out += emit(buf.slice(0, fence + 3))
          buf = buf.slice(fence + 3)
          continue
        }
        if (open < 0) {
          const hold = Math.max(
            inFence ? 0 : heldPrefixLen(buf, OPEN),
            heldPrefixLen(buf, "```"),
          )
          out += emit(buf.slice(0, buf.length - hold))
          buf = buf.slice(buf.length - hold)
          return out
        }
        out += emit(buf.slice(0, open))
        buf = buf.slice(open + OPEN.length)
        inBlock = true
        inner = ""
      }
      const close = buf.indexOf(CLOSE)
      if (close < 0) {
        const hold = heldPrefixLen(buf, CLOSE)
        inner += buf.slice(0, buf.length - hold)
        buf = buf.slice(buf.length - hold)
        if (inner.length <= SOURCES_SCAN_CAP) return out
        out += emit(OPEN + inner)
        inBlock = false
        inner = ""
        continue
      }
      inner += buf.slice(0, close)
      buf = buf.slice(close + CLOSE.length)
      inBlock = false
      if (!CITATIONS_ONLY.test(inner)) out += emit(OPEN + inner + CLOSE)
      inner = ""
    }
  }
  return {
    push(delta: string): string {
      buf += delta
      return drain()
    },
    end(): string {
      let out = drain()
      out += emit(inBlock ? OPEN + inner + buf : buf)
      buf = ""
      inner = ""
      inBlock = false
      return out
    },
  }
}

const TYPECHECKS: Record<string, (value: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number",
  integer: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
}

/**
 * Shallow check of a parsed call against its schema: required keys and
 * top-level primitive types only. False positives are worse than misses; the
 * client stays the authority on what runs. Misses ride the next turn.
 */
export function argumentProblems(
  schema: unknown,
  args: Record<string, unknown>,
): Array<string> {
  const { properties, required } = (schema ?? {}) as {
    properties?: Record<string, { type?: unknown }>
    required?: unknown
  }
  if (!properties || typeof properties !== "object") return []
  const problems: Array<string> = []
  for (const key of Array.isArray(required) ? required : [])
    if (typeof key === "string" && args[key] == null)
      problems.push(`missing required "${key}"`)
  for (const [key, value] of Object.entries(args)) {
    const type = properties[key]?.type
    if (typeof type !== "string" || value == null) continue
    const check = TYPECHECKS[type] as ((v: unknown) => boolean) | undefined
    if (check && !check(value))
      problems.push(
        `"${key}" should be ${type}, got ${Array.isArray(value) ? "array" : typeof value}`,
      )
  }
  return problems.slice(0, 4)
}
