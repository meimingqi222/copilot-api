import { CLAUDE_MCP_SERVER_NAME } from "~/services/claude/cli/mcp-names"

/** Keep real interactive permissions; only this run's MCP tools are allowed. */
export function interactiveClaudeArgs(
  args: ReadonlyArray<string>,
  sessionId: string,
): Array<string> {
  const flags = new Set([
    "-p",
    "--print",
    "--verbose",
    "--include-partial-messages",
    "--dangerously-skip-permissions",
    "--no-session-persistence",
  ])
  const pairs = new Set([
    "--input-format",
    "--output-format",
    "--thinking-display",
    "--permission-mode",
    "--permission-prompt-tool",
  ])
  const result: Array<string> = []
  for (let i = 0; i < args.length; i++) {
    if (flags.has(args[i])) continue
    if (pairs.has(args[i])) {
      i++
      continue
    }
    if (args[i] === "--json-schema")
      throw new Error("JSON schema requires Claude print mode")
    result.push(args[i])
  }
  return [
    ...result,
    "--permission-mode",
    "default",
    "--allowedTools",
    `mcp__${CLAUDE_MCP_SERVER_NAME}`,
    "--no-chrome",
    ...(args.includes("--resume") ? [] : ["--session-id", sessionId]),
  ]
}

/** Terminal control bytes must never escape bracketed paste into executable keys. */
export function cleanClaudePaste(text: string, atStart: boolean): string {
  let clean = text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    // eslint-disable-next-line no-control-regex -- Untrusted text cannot send terminal keys.
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
  const bare = clean.replace(/\p{Cf}/gu, "")
  const exits = /^(?:exit|quit|:w?q!?)$/.test(bare.trim())
  if (exits || /^[/!]/.test(bare.trimStart())) clean = bare
  if (atStart && exits) return `[user message]\n${bare}`
  if (atStart && /^[/!#&]/.test(bare.trimStart()))
    return `\n${bare.trimStart()}`
  return clean
}

export function bracketClaudePaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`
}

const JOINING = /^[\p{M}\p{Cf}]/u
const FORMAT = /^\p{Cf}/u
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)["']?(?=[ \t\n]|$)/gi

/** Short pastes stay ordinary user input instead of becoming pasted attachments. */
function typedParts(text: string): Array<string> {
  const imageCuts = new Set(
    [...text.matchAll(IMAGE_NAME)].map((match) => match.index + 1),
  )
  const parts: Array<string> = []
  for (let start = 0; start < text.length; ) {
    let units = 0,
      bytes = 12,
      breaks = 0
    let end = start,
      line = start,
      space = start,
      safe = start
    let previous = ""
    for (; end < text.length && !imageCuts.has(end); ) {
      const char = String.fromCodePoint(text.codePointAt(end)!)
      if (!JOINING.test(char) && !FORMAT.test(previous)) {
        safe = end
        if (previous === "\n") line = end
        else if (previous === " " || previous === "\t") space = end
      }
      const width = char === "\t" ? 4 : char.length
      const size = Buffer.byteLength(char)
      if (
        units + width > 780
        || bytes + size > 1000
        || (char === "\n" && breaks === 2)
      ) {
        // A pathological cluster can itself exceed the limits; still make progress.
        end = [line, space, safe, end].find((cut) => cut > start)!
        break
      }
      units += width
      bytes += size
      end += char.length
      if (char === "\n") breaks++
      previous = char
    }
    parts.push(text.slice(start, end))
    start = end
    imageCuts.delete(start)
  }
  return parts
}

export function claudePasteGroups(
  text: string,
): Array<{ parts: Array<string>; collapsed?: boolean }> {
  const parts = typedParts(text)
  let head = 0,
    tail = parts.length,
    bytes = 0
  while (
    head < tail
    && head < 500
    && (bytes += Buffer.byteLength(parts[head])) <= 64 * 1024
  )
    head++
  bytes = 0
  while (
    tail > head
    && parts.length - tail < 1500
    && (bytes += Buffer.byteLength(parts[tail - 1])) <= 192 * 1024
  )
    tail--
  if (head === tail) return [{ parts }]
  const middle = parts.slice(head, tail).join("")
  // Keep forced filename cuts even when rejoining the middle into long pastes.
  const groups: Array<{ parts: Array<string>; collapsed?: boolean }> = [
    { parts: parts.slice(0, head) },
  ]
  let start = 0
  for (const match of middle.matchAll(IMAGE_NAME)) {
    const end = match.index + 1
    groups.push({ parts: [middle.slice(start, end)], collapsed: true })
    start = end
  }
  if (start < middle.length)
    groups.push({ parts: [middle.slice(start)], collapsed: true })
  groups.push({ parts: parts.slice(tail) })
  return groups.filter((group) => group.parts.length)
}
