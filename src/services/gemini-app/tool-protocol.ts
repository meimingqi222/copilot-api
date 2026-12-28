/**
 * Prompt tool protocol hardening for Gemini App.
 *
 * Ported from gemini-app2api (MIT, see GEMINI-APP2API-LICENSE): bounded JSON
 * parsing rejects duplicate keys, non-finite numbers, raw control characters
 * and oversized trees; tool declarations and arguments are validated against
 * a bounded JSON Schema subset without executing caller regexes or loading
 * remote references.
 */

import { HTTPError } from "~/lib/error"

export const TOOL_LIMITS = Object.freeze({
  bytes: 256 * 1024,
  depth: 16,
  nodes: 4096,
  calls: 32,
})

const DEFAULT_MAX_PROMPT_TOOLS = 256
const MIN_PROMPT_TOOLS = 1
const MAX_PROMPT_TOOLS = 512
const DEFAULT_MAX_TOOL_DECLARATION_BYTES = 512 * 1024
const MIN_TOOL_DECLARATION_BYTES = 16 * 1024
const MAX_TOOL_DECLARATION_BYTES = 1024 * 1024
const MAX_TOOL_DECLARATION_NODES = 32768

interface GeminiAppToolLimits {
  readonly bytes: number
  readonly declarationBytes: number
  readonly depth: number
  readonly nodes: number
  readonly declarationNodes: number
  readonly tools: number
  readonly work: number
}

const PROMPT_TOOL_LIMITS: GeminiAppToolLimits = Object.freeze({
  bytes: 256 * 1024,
  declarationBytes: DEFAULT_MAX_TOOL_DECLARATION_BYTES,
  depth: 16,
  nodes: 4096,
  declarationNodes: Math.floor(DEFAULT_MAX_TOOL_DECLARATION_BYTES / 32),
  tools: DEFAULT_MAX_PROMPT_TOOLS,
  work: 65536,
})

export class GeminiAppToolProtocolError extends Error {
  readonly code: string
  readonly status: number
  readonly reason: string | undefined

  constructor(code: string, message: string, status: number, reason?: string) {
    super(message)
    this.name = "GeminiAppToolProtocolError"
    this.code = code
    this.status = status
    this.reason = reason
  }
}

function protocolError(
  code: string,
  message: string,
  status = 400,
  reason?: string,
): GeminiAppToolProtocolError {
  return new GeminiAppToolProtocolError(code, message, status, reason)
}

function httpToolError(error: GeminiAppToolProtocolError): HTTPError {
  const status =
    (
      Number.isSafeInteger(error.status)
      && error.status >= 400
      && error.status < 600
    ) ?
      error.status
    : 400
  const message = `Gemini App: ${error.message}`
  const body = JSON.stringify({
    error: {
      message,
      type: status === 429 ? "rate_limit_error" : "invalid_request_error",
      code: error.code,
      ...(error.reason ? { reason: error.reason } : {}),
    },
  })
  return new HTTPError(message, new Response(body, { status }), body)
}

function badSchema(message: string): never {
  throw protocolError(
    "UNSUPPORTED_TOOL_SCHEMA",
    `Unsupported tool schema: ${message}`,
    400,
  )
}

function badDeclaration(message: string): never {
  throw protocolError(
    "INVALID_TOOL_DECLARATION",
    `Invalid tool declaration: ${message}`,
    400,
  )
}

type JsonObject = Record<string, unknown>

export function isPlainRecord(value: unknown): value is JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const JSON_SCALAR_RE =
  /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y
const HEX4_RE = /[0-9a-fA-F]{4}/y

/**
 * Strict JSON parser for tool arguments and structured output. Rejects
 * duplicate keys, raw newlines/control characters in strings, invalid escapes
 * and surrogates, trailing commas, multiple roots, non-finite numbers and
 * trees over the 256 KiB / depth 16 / 4096 node budget.
 */
export function parseBoundedJson(text: string, status = 400): unknown {
  const bad = (reason: string): never => {
    throw protocolError(
      "INVALID_TOOL_JSON",
      `Invalid tool JSON (${reason})`,
      status,
      reason,
    )
  }
  if (typeof text !== "string") bad("invalid_syntax")
  if (Buffer.byteLength(text) > TOOL_LIMITS.bytes) bad("limit_exceeded")
  let pos = 0
  let nodes = 0
  const ws = () => {
    while (pos < text.length) {
      const code = text.charCodeAt(pos)
      if (code === 32 || code === 9 || code === 10 || code === 13) pos++
      else break
    }
  }
  const readString = (): string => {
    const start = pos++
    while (pos < text.length) {
      const ch = text[pos++]!
      if (ch === '"') {
        let result = ""
        try {
          result = JSON.parse(text.slice(start, pos)) as string
        } catch {
          bad("invalid_syntax")
        }
        if (!result.isWellFormed()) bad("invalid_surrogate")
        return result
      }
      if (ch === "\n" || ch === "\r") bad("raw_newline_in_string")
      if (ch.charCodeAt(0) < 0x20) bad("control_char_in_string")
      if (ch === "\\") {
        if (pos >= text.length) bad("unterminated_json")
        const esc = text[pos++]!
        if (esc === "u") {
          HEX4_RE.lastIndex = pos
          if (!HEX4_RE.test(text)) bad("invalid_escape")
          pos += 4
        } else if (!'"\\/bfnrt'.includes(esc)) {
          bad("invalid_escape")
        }
      }
    }
    return bad("unterminated_json")
  }
  const readValue = (depth: number): unknown => {
    if (++nodes > TOOL_LIMITS.nodes || depth > TOOL_LIMITS.depth)
      bad("limit_exceeded")
    ws()
    if (pos >= text.length) bad("unterminated_json")
    if (text[pos] === '"') return readString()
    if (text[pos] === "{" || text[pos] === "[") {
      const object = text[pos++] === "{"
      const result: Record<string, unknown> | Array<unknown> =
        object ? Object.create(null) : []
      const end = object ? "}" : "]"
      ws()
      if (pos >= text.length) bad("unterminated_json")
      if (text[pos] === end) {
        pos++
        return result
      }
      for (;;) {
        ws()
        if (pos >= text.length) bad("unterminated_json")
        if (text[pos] === end) bad("trailing_comma")
        let key = ""
        if (object) {
          if (text[pos] !== '"') bad("invalid_syntax")
          key = readString()
          if (Object.hasOwn(result, key)) bad("duplicate_key")
          ws()
          if (pos >= text.length) bad("unterminated_json")
          if (text[pos++] !== ":") bad("unexpected_token_after_string")
        }
        ws()
        const childWasString = text[pos] === '"'
        const child = readValue(depth + 1)
        if (object) (result as Record<string, unknown>)[key] = child
        else (result as Array<unknown>).push(child)
        ws()
        if (pos >= text.length) bad("unterminated_json")
        const separator = text[pos++]
        if (separator === end) return result
        if (separator !== ",") {
          bad(
            childWasString ? "unexpected_token_after_string" : "invalid_syntax",
          )
        }
      }
    }
    JSON_SCALAR_RE.lastIndex = pos
    const token = JSON_SCALAR_RE.exec(text)
    if (!token) return bad("invalid_syntax")
    pos += token[0].length
    const result: unknown = JSON.parse(token[0])
    if (typeof result === "number" && !Number.isFinite(result))
      bad("nonfinite_number")
    return result
  }
  const result = readValue(0)
  ws()
  if (pos !== text.length) {
    bad(
      text[pos] === "{" || text[pos] === "[" || text[pos] === "," ?
        "multiple_root_values"
      : "invalid_syntax",
    )
  }
  return result
}

interface JsonTreeLimits {
  readonly maxNodes: number
  readonly maxBytes: number
  readonly paramPrefix: string
}

interface JsonTreeContext {
  nodes: number
  bytes: number
  readonly maxDepth: number
  readonly limits: JsonTreeLimits
  readonly seen: Set<object>
}

function treeContext(
  maxNodes: number,
  maxBytes: number,
  maxDepth: number,
  paramPrefix = "tools",
): JsonTreeContext {
  return {
    nodes: 0,
    bytes: 0,
    maxDepth,
    limits: { maxNodes, maxBytes, paramPrefix },
    seen: new Set(),
  }
}

function jsonTree(value: unknown, depth: number, ctx: JsonTreeContext): void {
  if (++ctx.nodes > ctx.limits.maxNodes) {
    throw protocolError(
      "TOOL_SIZE_LIMIT",
      `Tool size limit exceeded (${ctx.limits.paramPrefix}.nodes)`,
      400,
    )
  }
  if (depth > ctx.maxDepth) {
    throw protocolError(
      "TOOL_SIZE_LIMIT",
      `Tool size limit exceeded (${ctx.limits.paramPrefix}.depth)`,
      400,
    )
  }
  const add = (bytes: number) => {
    ctx.bytes += bytes
    if (ctx.bytes > ctx.limits.maxBytes) {
      throw protocolError(
        "TOOL_SIZE_LIMIT",
        `Tool size limit exceeded (${ctx.limits.paramPrefix}.bytes)`,
        400,
      )
    }
  }
  if (typeof value === "string") {
    if (!value.isWellFormed())
      throw protocolError("INVALID_TOOL_STRING", "Invalid tool string", 400)
    add(Buffer.byteLength(value))
    return
  }
  if (value === null || typeof value === "boolean") {
    add(4)
    return
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) badDeclaration("Non-finite JSON number")
    add(8)
    return
  }
  if (typeof value !== "object") badDeclaration("Value is not plain JSON")
  if (ctx.seen.has(value)) badDeclaration("Cyclic JSON value")
  if (!Array.isArray(value) && !isPlainRecord(value))
    badDeclaration("Non-plain JSON object")
  ctx.seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) badDeclaration("Sparse array")
      jsonTree(value[i], depth + 1, ctx)
    }
  } else {
    for (const key of Object.keys(value)) {
      add(Buffer.byteLength(key))
      jsonTree(value[key], depth + 1, ctx)
    }
  }
  ctx.seen.delete(value)
}

function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson)
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = Object.create(null)
    for (const [key, child] of Object.entries(value))
      out[key] = cloneJson(child)
    return out
  }
  return value
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value))
    return
  Object.freeze(value)
  for (const child of Array.isArray(value) ? value : Object.values(value))
    deepFreeze(child)
}

const hasOwn = (value: JsonObject, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const SCHEMA_TYPES = new Set([
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "integer",
  "string",
])

function schemaType(schema: JsonObject): Array<string> | null {
  if (!hasOwn(schema, "type")) return null
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (
    !types.length
    || types.some((type) => typeof type !== "string" || !SCHEMA_TYPES.has(type))
    || new Set(types).size !== types.length
  )
    badSchema("Invalid schema type")
  return types as Array<string>
}

function nonnegativeInt(schema: JsonObject, key: string): void {
  if (
    hasOwn(schema, key)
    && (typeof schema[key] !== "number"
      || !Number.isSafeInteger(schema[key])
      || (schema[key] as number) < 0)
  )
    badSchema(`Invalid ${key}`)
}

function finiteNumber(schema: JsonObject, key: string): void {
  if (
    hasOwn(schema, key)
    && (typeof schema[key] !== "number" || !Number.isFinite(schema[key]))
  )
    badSchema(`Invalid ${key}`)
}

function literalValid(value: unknown): boolean {
  try {
    jsonTree(
      value,
      0,
      treeContext(
        PROMPT_TOOL_LIMITS.nodes,
        PROMPT_TOOL_LIMITS.bytes,
        PROMPT_TOOL_LIMITS.depth,
      ),
    )
    return true
  } catch {
    return false
  }
}

const SCHEMA_ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "title",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "format",
])

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "$defs",
  "definitions",
  "patternProperties",
])
const SCHEMA_DIRECT_KEYS = new Set([
  "items",
  "additionalProperties",
  "additionalItems",
  "not",
  "if",
  "then",
  "else",
])
const SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"])

/** Drop JSON Schema annotations before prompting or hashing a declaration. */
function stripGeminiAppSchemaAnnotations(
  value: unknown,
  seen = new Map<object, unknown>(),
): unknown {
  if (!isPlainRecord(value)) return value
  const known = seen.get(value)
  if (known !== undefined) return known
  const out: Record<string, unknown> = {}
  seen.set(value, out)
  for (const [key, child] of Object.entries(value)) {
    if (SCHEMA_ANNOTATIONS.has(key)) continue
    if (SCHEMA_MAP_KEYS.has(key) && isPlainRecord(child)) {
      const mapped: Record<string, unknown> = {}
      for (const [name, schema] of Object.entries(child))
        mapped[name] = stripGeminiAppSchemaAnnotations(schema, seen)
      out[key] = mapped
    } else if (SCHEMA_DIRECT_KEYS.has(key)) {
      out[key] =
        Array.isArray(child) ?
          child.map((item) => stripGeminiAppSchemaAnnotations(item, seen))
        : stripGeminiAppSchemaAnnotations(child, seen)
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      out[key] = child.map((item) =>
        stripGeminiAppSchemaAnnotations(item, seen),
      )
    } else out[key] = child
  }
  return out
}

/** Strip schema annotations from prompt tool declarations (upstream parity). */
export function stripGeminiAppToolAnnotations(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools
  return tools.map((tool) => {
    if (!isPlainRecord(tool)) return tool
    const fn = isPlainRecord(tool.function) ? tool.function : tool
    if (!isPlainRecord(fn) || !hasOwn(fn, "parameters")) return tool
    const cleaned = {
      ...fn,
      parameters: stripGeminiAppSchemaAnnotations(fn.parameters),
    }
    return isPlainRecord(tool.function) ?
        { ...tool, function: cleaned }
      : cleaned
  })
}

const OUTPUT_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "$defs",
  "definitions",
  "type",
  "nullable",
  "const",
  "enum",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "items",
  "prefixItems",
  "additionalItems",
  "minProperties",
  "maxProperties",
  "required",
  "properties",
  "additionalProperties",
  "patternProperties",
])

const OUTPUT_SCHEMA_METADATA = new Set([
  ...SCHEMA_ANNOTATIONS,
  "description",
  "$comment",
])

const DIRECT_SCHEMA_STEP_KEYS = new Set([
  "not",
  "additionalProperties",
  "additionalItems",
])
const MAPPED_SCHEMA_STEP_KEYS = new Set([
  "properties",
  "$defs",
  "definitions",
  "patternProperties",
])
const ARRAY_SCHEMA_STEP_KEYS = new Set([
  "anyOf",
  "oneOf",
  "allOf",
  "prefixItems",
])

function isCanonicalIndexToken(part: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(part)
}

function resolveDefinition(
  root: unknown,
  ref: unknown,
  strictPointer: boolean,
): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/"))
    badSchema("External references are unsupported")
  const parts = ref
    .slice(2)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
  if (
    !["$defs", "definitions"].includes(parts[0]!)
    || parts.length < 2
    || parts.length > 36
  )
    badSchema("Unknown local reference")
  let target: unknown = root
  for (let i = 0; i < parts.length; ) {
    const part = parts[i]!
    if (!isPlainRecord(target) || !hasOwn(target, part))
      badSchema("Unknown local reference")
    if (i === 0) {
      const container = target[part]
      const defName = parts[1]!
      if (!isPlainRecord(container) || !hasOwn(container, defName))
        badSchema("Unknown local reference")
      target = container[defName]
      i = 2
      continue
    }
    if (DIRECT_SCHEMA_STEP_KEYS.has(part)) {
      target = target[part]
      i += 1
      continue
    }
    if (part === "items") {
      if (Array.isArray(target.items)) {
        if (i + 1 >= parts.length || !isCanonicalIndexToken(parts[i + 1]!))
          badSchema("Unknown local reference")
        const index = Number(parts[i + 1]!)
        if (index >= target.items.length) badSchema("Unknown local reference")
        target = target.items[index]
        i += 2
        continue
      }
      target = target.items
      i += 1
      continue
    }
    if (MAPPED_SCHEMA_STEP_KEYS.has(part)) {
      if (i + 1 >= parts.length) badSchema("Unknown local reference")
      const key = parts[i + 1]!
      if (
        part === "patternProperties"
        && strictPointer
        && key !== "^(.*)$"
        && key !== "^.*$"
      )
        badSchema("Unsupported patternProperties pattern")
      const map = target[part]
      if (!isPlainRecord(map) || !hasOwn(map, key))
        badSchema("Unknown local reference")
      target = map[key]
      i += 2
      continue
    }
    if (ARRAY_SCHEMA_STEP_KEYS.has(part)) {
      if (i + 1 >= parts.length || !isCanonicalIndexToken(parts[i + 1]!))
        badSchema("Unknown local reference")
      const list = target[part]
      const index = Number(parts[i + 1]!)
      if (!Array.isArray(list) || index >= list.length)
        badSchema("Unknown local reference")
      target = list[index]
      i += 2
      continue
    }
    throw badSchema("Invalid reference target")
  }
  if (typeof target !== "boolean" && !isPlainRecord(target))
    badSchema("Invalid reference target")
  return target
}

function checkSchemaKeywords(
  s: JsonObject,
  rejectUnsupportedKeywords: boolean,
): void {
  if (rejectUnsupportedKeywords) {
    for (const key of Object.keys(s)) {
      if (
        !OUTPUT_SCHEMA_KEYWORDS.has(key)
        && !OUTPUT_SCHEMA_METADATA.has(key)
      ) {
        badSchema(
          `Unsupported output schema keyword: ${/^[A-Za-z0-9_$-]{1,64}$/.test(key) ? key : "unknown"}`,
        )
      }
    }
    if (hasOwn(s, "description") && typeof s.description !== "string")
      badSchema("Invalid schema description")
    if (hasOwn(s, "$comment") && typeof s.$comment !== "string")
      badSchema("Invalid schema $comment")
    if (hasOwn(s, "additionalItems") && !Array.isArray(s.items))
      badSchema("additionalItems requires tuple items array")
    if (hasOwn(s, "prefixItems") && Array.isArray(s.items))
      badSchema("Cannot combine prefixItems with tuple items array")
  }
  schemaType(s)
  if (hasOwn(s, "nullable") && typeof s.nullable !== "boolean")
    badSchema("Invalid nullable")
  if (hasOwn(s, "const") && !literalValid(s.const)) badSchema("Invalid const")
  if (
    hasOwn(s, "enum")
    && (!Array.isArray(s.enum)
      || !s.enum.length
      || s.enum.some((value) => !literalValid(value)))
  )
    badSchema("Invalid enum")
  for (const key of [
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
  ])
    nonnegativeInt(s, key)
  for (const key of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
  ])
    finiteNumber(s, key)
  if (s.multipleOf !== undefined && (s.multipleOf as number) <= 0)
    badSchema("Invalid multipleOf")
  if (hasOwn(s, "uniqueItems") && typeof s.uniqueItems !== "boolean")
    badSchema("Invalid uniqueItems")
  if (
    hasOwn(s, "required")
    && (!Array.isArray(s.required)
      || s.required.some((item) => typeof item !== "string")
      || new Set(s.required).size !== s.required.length)
  )
    badSchema("Invalid required")
  if (hasOwn(s, "properties") && !isPlainRecord(s.properties))
    badSchema("Invalid properties")
  if (
    hasOwn(s, "additionalProperties")
    && typeof s.additionalProperties !== "boolean"
    && !isPlainRecord(s.additionalProperties)
  )
    badSchema("Invalid additionalProperties")
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (
      hasOwn(s, key)
      && (!Array.isArray(s[key]) || !(s[key] as Array<unknown>).length)
    )
      badSchema(`Invalid ${key}`)
  }
  if (
    hasOwn(s, "items")
    && typeof s.items !== "boolean"
    && (!s.items || typeof s.items !== "object")
  )
    badSchema("Invalid items")
  if (hasOwn(s, "prefixItems") && !Array.isArray(s.prefixItems))
    badSchema("Invalid prefixItems")
  for (const key of ["$defs", "definitions"]) {
    if (hasOwn(s, key) && !isPlainRecord(s[key]))
      badSchema("Invalid definitions")
  }
  if (hasOwn(s, "patternProperties") && !isPlainRecord(s.patternProperties))
    badSchema("Invalid patternProperties")
}

function schemaChildren(
  s: JsonObject,
  rejectUnsupportedKeywords: boolean,
): Array<unknown> {
  const children: Array<unknown> = []
  for (const key of ["properties", "$defs", "definitions"]) {
    const map = s[key]
    if (isPlainRecord(map)) children.push(...Object.values(map))
  }
  for (const key of [
    "items",
    "additionalProperties",
    "additionalItems",
    "not",
  ]) {
    if (!hasOwn(s, key)) continue
    if (key === "items" && Array.isArray(s[key])) {
      children.push(...(s[key] as Array<unknown>))
    } else {
      children.push(s[key])
    }
  }
  if (Array.isArray(s.prefixItems)) children.push(...s.prefixItems)
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const list = s[key]
    if (Array.isArray(list)) children.push(...list)
  }
  if (isPlainRecord(s.patternProperties)) {
    for (const [pattern, value] of Object.entries(s.patternProperties)) {
      if (pattern !== "^(.*)$" && pattern !== "^.*$") {
        if (rejectUnsupportedKeywords)
          badSchema("Unsupported patternProperties pattern")
        continue
      }
      children.push(value)
    }
  }
  return children
}

function checkSchema(root: unknown, rejectUnsupportedKeywords = false): void {
  const walked = new WeakSet<object>()
  const walk = (s: unknown, depth: number, visited: Set<object>): void => {
    if (depth > PROMPT_TOOL_LIMITS.depth) {
      throw protocolError(
        "TOOL_SIZE_LIMIT",
        "Tool size limit exceeded (tools.depth)",
        400,
      )
    }
    if (typeof s === "boolean") return
    if (!isPlainRecord(s)) badSchema("Schema must be an object")
    if (visited.has(s)) badSchema("Cyclic schema")
    visited.add(s)
    walked.add(s)
    checkSchemaKeywords(s, rejectUnsupportedKeywords)
    for (const child of schemaChildren(s, rejectUnsupportedKeywords))
      walk(child, depth + 1, visited)
    visited.delete(s)
  }
  walk(root, 0, new Set())
  const refs = (s: unknown, seen: Set<object>): void => {
    if (s === null || typeof s !== "object" || seen.has(s)) return
    seen.add(s)
    if (isPlainRecord(s) && hasOwn(s, "$ref")) {
      const target = resolveDefinition(root, s.$ref, rejectUnsupportedKeywords)
      if (target !== null && typeof target === "object" && !walked.has(target))
        walk(target, 0, new Set())
      refs(target, seen)
    }
    if (!isPlainRecord(s)) return
    for (const child of schemaChildren(s, false)) refs(child, seen)
  }
  refs(root, new Set())
}

interface CompiledGeminiAppTool {
  readonly name: string
  readonly parameters: unknown
}

type GeminiAppToolChoice =
  | "none"
  | "auto"
  | "required"
  | { readonly type: "function"; readonly function: { readonly name: string } }

export interface GeminiAppToolPolicy {
  readonly registry: ReadonlyMap<string, CompiledGeminiAppTool>
  readonly choice: GeminiAppToolChoice
  readonly forced: string | undefined
  readonly enabled: boolean
}

const compiledSchemas = new WeakSet<object>()

function parseBoundedIntEnv(
  raw: string | undefined,
  min: number,
  max: number,
  errorCode: string,
): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!/^\d+$/.test(trimmed)) {
    throw protocolError(errorCode, `Invalid tool limit (${errorCode})`, 400)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw protocolError(errorCode, `Invalid tool limit (${errorCode})`, 400)
  }
  return parsed
}

export function resolveGeminiAppToolLimits(
  env: Record<string, string | undefined> = process.env,
): GeminiAppToolLimits {
  const maxTools = parseBoundedIntEnv(
    env.GATEWAY_MAX_TOOLS,
    MIN_PROMPT_TOOLS,
    MAX_PROMPT_TOOLS,
    "INVALID_MAX_TOOLS",
  )
  const maxDeclarationBytes = parseBoundedIntEnv(
    env.GATEWAY_MAX_TOOL_DECLARATION_BYTES,
    MIN_TOOL_DECLARATION_BYTES,
    MAX_TOOL_DECLARATION_BYTES,
    "INVALID_MAX_TOOL_DECLARATION_BYTES",
  )
  const tools = maxTools ?? PROMPT_TOOL_LIMITS.tools
  const declarationBytes =
    maxDeclarationBytes ?? PROMPT_TOOL_LIMITS.declarationBytes
  if (
    tools === PROMPT_TOOL_LIMITS.tools
    && declarationBytes === PROMPT_TOOL_LIMITS.declarationBytes
  )
    return PROMPT_TOOL_LIMITS
  return Object.freeze({
    ...PROMPT_TOOL_LIMITS,
    tools,
    declarationBytes,
    declarationNodes: Math.min(
      MAX_TOOL_DECLARATION_NODES,
      Math.floor(declarationBytes / 32),
    ),
  })
}

function compilePromptTools(
  toolsInput: unknown,
  limits: GeminiAppToolLimits,
): Map<string, CompiledGeminiAppTool> {
  const tools = stripGeminiAppToolAnnotations(toolsInput)
  if (!Array.isArray(tools)) badDeclaration("Tools must be an array")
  if (tools.length > limits.tools) {
    throw protocolError(
      "TOOL_SIZE_LIMIT",
      "Tool size limit exceeded (tools.count)",
      400,
    )
  }
  jsonTree(
    tools,
    0,
    treeContext(
      limits.declarationNodes,
      limits.declarationBytes,
      PROMPT_TOOL_LIMITS.depth * 3 + 4,
    ),
  )
  let text: string
  try {
    text = JSON.stringify(tools)
  } catch {
    return badDeclaration("Tools are not JSON serializable")
  }
  if (
    typeof text !== "string"
    || Buffer.byteLength(text, "utf8") > limits.declarationBytes
  ) {
    throw protocolError(
      "TOOL_SIZE_LIMIT",
      "Tool size limit exceeded (tools.bytes)",
      400,
    )
  }
  const out = new Map<string, CompiledGeminiAppTool>()
  for (const tool of tools) {
    if (!isPlainRecord(tool) || tool.type !== "function") {
      throw protocolError("UNSUPPORTED_TOOL_TYPE", "Unsupported tool type", 400)
    }
    for (const key of Object.keys(tool)) {
      if (key !== "type" && key !== "function")
        badDeclaration(`Unexpected tool key ${key}`)
    }
    const fn = tool.function
    if (!isPlainRecord(fn)) badDeclaration("Invalid function declaration")
    for (const key of Object.keys(fn)) {
      if (!["name", "description", "parameters", "strict"].includes(key))
        badDeclaration(`Unexpected function key ${key}`)
    }
    if (typeof fn.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(fn.name))
      badDeclaration("Invalid function name")
    if (out.has(fn.name)) badDeclaration("Duplicate function name")
    if (hasOwn(fn, "description") && typeof fn.description !== "string")
      badDeclaration("Invalid description")
    if (hasOwn(fn, "strict") && typeof fn.strict !== "boolean")
      badDeclaration("Invalid strict hint")
    const parameters =
      hasOwn(fn, "parameters") ? fn.parameters : { type: "object" }
    jsonTree(
      parameters,
      0,
      treeContext(limits.nodes, limits.bytes, PROMPT_TOOL_LIMITS.depth * 3 + 4),
    )
    checkSchema(parameters)
    const compiledParameters = cloneJson(parameters)
    if (compiledParameters !== null && typeof compiledParameters === "object")
      compiledSchemas.add(compiledParameters)
    deepFreeze(compiledParameters)
    out.set(
      fn.name,
      Object.freeze({ name: fn.name, parameters: compiledParameters }),
    )
  }
  return out
}

export function compileGeminiAppToolPolicy(
  toolsInput: unknown,
  choiceInput: unknown,
  limits?: GeminiAppToolLimits,
): GeminiAppToolPolicy {
  try {
    const resolvedLimits = limits ?? resolveGeminiAppToolLimits()
    const registry = compilePromptTools(toolsInput ?? [], resolvedLimits)
    const rawChoice = choiceInput ?? "auto"
    let forced: string | undefined
    let choice: GeminiAppToolChoice = "auto"
    if (isPlainRecord(rawChoice)) {
      if (
        Object.keys(rawChoice).some(
          (key) => key !== "type" && key !== "function",
        )
        || rawChoice.type !== "function"
        || !isPlainRecord(rawChoice.function)
        || Object.keys(rawChoice.function).some((key) => key !== "name")
        || typeof rawChoice.function.name !== "string"
      ) {
        throw protocolError(
          "UNSUPPORTED_TOOL_CHOICE",
          "Unsupported tool_choice",
          400,
        )
      }
      forced = rawChoice.function.name
      choice = Object.freeze({
        type: "function",
        function: Object.freeze({ name: forced }),
      })
      if (!registry.has(forced)) {
        throw protocolError(
          "UNDECLARED_TOOL",
          `Undeclared tool in tool_choice: ${forced}`,
          400,
        )
      }
    } else if (
      rawChoice !== "none"
      && rawChoice !== "auto"
      && rawChoice !== "required"
    ) {
      throw protocolError(
        "UNSUPPORTED_TOOL_CHOICE",
        "Unsupported tool_choice",
        400,
      )
    } else {
      choice = rawChoice
    }
    if ((choice === "required" || forced) && !registry.size) {
      throw protocolError(
        "TOOLS_REQUIRED",
        "tool_choice requires at least one tool",
        400,
      )
    }
    return Object.freeze({
      registry: registry as ReadonlyMap<string, CompiledGeminiAppTool>,
      choice,
      forced,
      enabled: choice !== "none" && registry.size > 0,
    })
  } catch (error) {
    if (error instanceof GeminiAppToolProtocolError) throw httpToolError(error)
    throw error
  }
}

function parseFiniteDecimal(num: number): { coeff: bigint; exp: number } {
  if (num === 0) return { coeff: 0n, exp: 0 }
  const raw = Math.abs(num).toString()
  const eIndex = raw.indexOf("e")
  const mantissa = eIndex >= 0 ? raw.slice(0, eIndex) : raw
  const baseExp = eIndex >= 0 ? Number.parseInt(raw.slice(eIndex + 1), 10) : 0
  const dotIndex = mantissa.indexOf(".")
  const fracLength = dotIndex >= 0 ? mantissa.length - dotIndex - 1 : 0
  const digits =
    dotIndex >= 0 ?
      mantissa.slice(0, dotIndex) + mantissa.slice(dotIndex + 1)
    : mantissa
  return { coeff: BigInt(digits), exp: baseExp - fracLength }
}

function isExactMultipleOf(value: number, multiple: number): boolean {
  if (value === 0) return true
  if (!Number.isFinite(value) || !Number.isFinite(multiple) || multiple <= 0)
    return false
  const v = parseFiniteDecimal(value)
  const m = parseFiniteDecimal(multiple)
  const expDiff = Math.abs(v.exp - m.exp)
  if (expDiff > 1000) return false
  const scale = 10n ** BigInt(expDiff)
  const vCoeff = v.exp > m.exp ? v.coeff * scale : v.coeff
  const mCoeff = m.exp > v.exp ? m.coeff * scale : m.coeff
  return mCoeff !== 0n && vCoeff % mCoeff === 0n
}

function matchesSchemaType(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null
    case "boolean":
      return typeof value === "boolean"
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return Number.isSafeInteger(value)
    case "array":
      return Array.isArray(value)
    case "object":
      return (
        value !== null && typeof value === "object" && !Array.isArray(value)
      )
    default:
      return false
  }
}

function isSchemaMismatch(error: unknown, code: string): boolean {
  return error instanceof GeminiAppToolProtocolError && error.code === code
}

function validateValueAgainstSchema(
  value: unknown,
  schema: unknown,
  strictApplicability: boolean,
  mismatchCode = "TOOL_ARGUMENT_SCHEMA_MISMATCH",
  mismatchMessage = "Tool arguments do not match schema",
): void {
  let work = PROMPT_TOOL_LIMITS.work
  let exhausted = false
  const mismatch = (): never => {
    throw protocolError(mismatchCode, mismatchMessage, 502)
  }
  const take = (count = 1): void => {
    work -= count
    if (work < 0) {
      exhausted = true
      mismatch()
    }
  }
  const equal = (a: unknown, b: unknown): boolean => {
    take()
    if (typeof a === "string" && typeof b === "string")
      take(Math.ceil((a.length + b.length) / 64))
    if (a === b) return true
    if (
      !a
      || !b
      || typeof a !== "object"
      || typeof b !== "object"
      || Array.isArray(a) !== Array.isArray(b)
    )
      return false
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return (
      aKeys.length === bKeys.length
      && aKeys.every(
        (key) =>
          hasOwn(b as JsonObject, key)
          && equal((a as JsonObject)[key], (b as JsonObject)[key]),
      )
    )
  }
  const canonical = (v: unknown): string => {
    take()
    if (typeof v === "string") take(Math.ceil(v.length / 64))
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
    if (v !== null && typeof v === "object") {
      const record = v as JsonObject
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
        .join(",")}}`
    }
    return JSON.stringify(v) ?? "null"
  }
  try {
    jsonTree(
      value,
      0,
      treeContext(
        PROMPT_TOOL_LIMITS.nodes,
        PROMPT_TOOL_LIMITS.bytes,
        PROMPT_TOOL_LIMITS.depth,
      ),
    )
  } catch {
    mismatch()
  }
  const root = schema
  function visitCombined(v: unknown, s: JsonObject, depth: number): void {
    if (hasOwn(s, "$ref"))
      visit(v, resolveDefinition(root, s.$ref, strictApplicability), depth + 1)
    if (hasOwn(s, "const") && !equal(v, s.const)) mismatch()
    if (
      Array.isArray(s.enum)
      && !s.enum.some((candidate) => equal(v, candidate))
    )
      mismatch()
    if (Array.isArray(s.allOf))
      for (const branch of s.allOf) visit(v, branch, depth + 1)
    if (hasOwn(s, "not")) {
      let matched = true
      try {
        visit(v, s.not, depth + 1)
      } catch (error) {
        if (!isSchemaMismatch(error, mismatchCode) || exhausted) throw error
        matched = false
      }
      if (matched) mismatch()
    }
    for (const key of ["anyOf", "oneOf"]) {
      const branches = s[key]
      if (!Array.isArray(branches)) continue
      let count = 0
      for (const branch of branches) {
        try {
          visit(v, branch, depth + 1)
          count++
          if (key === "anyOf") break
        } catch (error) {
          if (!isSchemaMismatch(error, mismatchCode) || exhausted) throw error
        }
      }
      if (key === "anyOf" ? count < 1 : count !== 1) mismatch()
    }
  }
  function visitArray(v: Array<unknown>, s: JsonObject, depth: number): void {
    if (
      (typeof s.minItems === "number" && v.length < s.minItems)
      || (typeof s.maxItems === "number" && v.length > s.maxItems)
    )
      mismatch()
    if (s.uniqueItems === true && new Set(v.map(canonical)).size !== v.length)
      mismatch()
    const prefix =
      Array.isArray(s.prefixItems) ? s.prefixItems
      : Array.isArray(s.items) ? s.items
      : []
    for (let i = 0; i < Math.min(v.length, prefix.length); i++)
      visit(v[i], prefix[i], depth + 1)
    const rest = Array.isArray(s.items) ? s.additionalItems : s.items
    if (rest !== undefined)
      for (let i = prefix.length; i < v.length; i++)
        visit(v[i], rest, depth + 1)
  }
  function visitObject(record: JsonObject, s: JsonObject, depth: number): void {
    const keys = Object.keys(record)
    if (
      (typeof s.minProperties === "number" && keys.length < s.minProperties)
      || (typeof s.maxProperties === "number" && keys.length > s.maxProperties)
    )
      mismatch()
    if (Array.isArray(s.required))
      for (const required of s.required)
        if (!hasOwn(record, required)) mismatch()
    const properties = isPlainRecord(s.properties) ? s.properties : undefined
    const patterns =
      isPlainRecord(s.patternProperties) ? s.patternProperties : undefined
    for (const [key, child] of Object.entries(record)) {
      let covered = false
      if (properties && hasOwn(properties, key)) {
        visit(child, properties[key], depth + 1)
        covered = true
      }
      if (patterns) {
        for (const [pattern, patternSchema] of Object.entries(patterns)) {
          if (pattern !== "^(.*)$" && pattern !== "^.*$") continue
          visit(child, patternSchema, depth + 1)
          covered = true
        }
      }
      if (!covered && s.additionalProperties !== undefined)
        visit(child, s.additionalProperties, depth + 1)
    }
  }
  function visit(v: unknown, rawSchema: unknown, depth = 0): void {
    take()
    if (depth > PROMPT_TOOL_LIMITS.depth) {
      exhausted = true
      mismatch()
    }
    if (rawSchema === true) return
    if (rawSchema === false) return mismatch()
    if (!isPlainRecord(rawSchema)) return mismatch()
    const s: JsonObject = rawSchema
    if (v === null && s.nullable === true) return
    visitCombined(v, s, depth)
    let types = schemaType(s)
    if (
      !types
      && !strictApplicability
      && (s.properties
        || s.required
        || s.additionalProperties !== undefined
        || s.patternProperties)
    )
      types = ["object"]
    if (types && !types.some((type) => matchesSchemaType(type, v))) mismatch()
    if (typeof v === "string") {
      const length = [...v].length
      if (
        (typeof s.minLength === "number" && length < s.minLength)
        || (typeof s.maxLength === "number" && length > s.maxLength)
      )
        mismatch()
    }
    if (typeof v === "number") {
      if (
        (typeof s.minimum === "number" && v < s.minimum)
        || (typeof s.maximum === "number" && v > s.maximum)
        || (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum)
        || (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum)
        || (typeof s.multipleOf === "number"
          && !isExactMultipleOf(v, s.multipleOf))
      )
        mismatch()
    }
    if (Array.isArray(v)) visitArray(v, s, depth)
    else if (v !== null && typeof v === "object")
      visitObject(v as JsonObject, s, depth)
  }
  visit(value, schema)
}

export function validateGeminiAppToolArguments(
  value: unknown,
  schema: unknown,
): boolean {
  try {
    if (
      schema === null
      || typeof schema !== "object"
      || !compiledSchemas.has(schema)
    ) {
      jsonTree(
        schema,
        0,
        treeContext(
          PROMPT_TOOL_LIMITS.nodes,
          PROMPT_TOOL_LIMITS.bytes,
          PROMPT_TOOL_LIMITS.depth,
        ),
      )
      checkSchema(schema)
    }
    validateValueAgainstSchema(value, schema, false)
    return true
  } catch {
    return false
  }
}

export type GeminiAppResponseFormat =
  | { readonly type: "json_object" }
  | {
      readonly type: "json_schema"
      readonly json_schema: {
        readonly name?: string
        readonly description?: string
        readonly strict?: boolean
        readonly schema: Record<string, unknown>
      }
    }

const RESPONSE_FORMAT_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const RESPONSE_FORMAT_DESCRIPTION_MAX_BYTES = 4096

function mapOutputSchemaError(error: unknown): never {
  if (error instanceof GeminiAppToolProtocolError) {
    if (error.code === "TOOL_SIZE_LIMIT")
      throw protocolError(
        "OUTPUT_SCHEMA_SIZE_LIMIT",
        "Output schema exceeds size limit",
        400,
      )
    if (error.code === "UNSUPPORTED_TOOL_SCHEMA")
      throw protocolError("UNSUPPORTED_OUTPUT_SCHEMA", error.message, 400)
    throw protocolError("INVALID_RESPONSE_FORMAT", error.message, 400)
  }
  throw error
}

function compileResponseSchema(schema: unknown): Record<string, unknown> {
  if (!isPlainRecord(schema)) {
    throw protocolError(
      "INVALID_RESPONSE_FORMAT",
      "response_format JSON Schema must be an object",
      400,
    )
  }
  const stripped = stripGeminiAppSchemaAnnotations(schema)
  if (!isPlainRecord(stripped)) {
    throw protocolError(
      "INVALID_RESPONSE_FORMAT",
      "response_format JSON Schema must be an object",
      400,
    )
  }
  try {
    jsonTree(
      stripped,
      0,
      treeContext(
        PROMPT_TOOL_LIMITS.nodes,
        PROMPT_TOOL_LIMITS.bytes,
        PROMPT_TOOL_LIMITS.depth * 3 + 4,
      ),
    )
    const serialized = JSON.stringify(stripped)
    if (
      typeof serialized !== "string"
      || Buffer.byteLength(serialized, "utf8") > PROMPT_TOOL_LIMITS.bytes
    )
      throw protocolError(
        "TOOL_SIZE_LIMIT",
        "Output schema exceeds 256 KiB budget",
        400,
      )
    checkSchema(stripped, true)
  } catch (error) {
    mapOutputSchemaError(error)
  }
  return cloneJson(stripped) as Record<string, unknown>
}

/**
 * Validate and canonicalize Chat `response_format`, matching gemini-app2api:
 * `text` is the default plain-text mode, `json_object` is shape-checked, and
 * `json_schema` is checked against the supported bounded JSON Schema subset.
 */
export function normalizeGeminiAppResponseFormat(
  raw: unknown,
): GeminiAppResponseFormat | undefined {
  try {
    if (raw === undefined || raw === null) return undefined
    if (!isPlainRecord(raw)) {
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "response_format must be an object",
        400,
      )
    }
    if (raw.type === "text") {
      if (Object.keys(raw).some((key) => key !== "type"))
        throw protocolError(
          "INVALID_RESPONSE_FORMAT",
          "Invalid response_format",
          400,
        )
      return undefined
    }
    if (raw.type === "json_object") {
      if (Object.keys(raw).some((key) => key !== "type"))
        throw protocolError(
          "INVALID_RESPONSE_FORMAT",
          "Invalid response_format",
          400,
        )
      return Object.freeze({ type: "json_object" })
    }
    if (raw.type !== "json_schema") {
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    }
    if (Object.keys(raw).some((key) => key !== "type" && key !== "json_schema"))
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    const spec = raw.json_schema
    if (!isPlainRecord(spec))
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    if (
      Object.keys(spec).some(
        (key) =>
          key !== "name"
          && key !== "description"
          && key !== "schema"
          && key !== "strict",
      )
    )
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    if (
      spec.name !== undefined
      && (typeof spec.name !== "string"
        || !RESPONSE_FORMAT_NAME_RE.test(spec.name))
    )
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    if (spec.description !== undefined) {
      if (
        typeof spec.description !== "string"
        || !spec.description.isWellFormed()
        || Buffer.byteLength(spec.description, "utf8")
          > RESPONSE_FORMAT_DESCRIPTION_MAX_BYTES
      )
        throw protocolError(
          "INVALID_RESPONSE_FORMAT",
          "Invalid response_format",
          400,
        )
    }
    if (spec.strict !== undefined && typeof spec.strict !== "boolean")
      throw protocolError(
        "INVALID_RESPONSE_FORMAT",
        "Invalid response_format",
        400,
      )
    const schema = compileResponseSchema(spec.schema)
    return Object.freeze({
      type: "json_schema",
      json_schema: Object.freeze({
        ...(typeof spec.name === "string" ? { name: spec.name } : {}),
        ...(typeof spec.description === "string" ?
          { description: spec.description }
        : {}),
        schema,
        ...(typeof spec.strict === "boolean" ? { strict: spec.strict } : {}),
      }),
    })
  } catch (error) {
    if (error instanceof GeminiAppToolProtocolError) throw httpToolError(error)
    throw error
  }
}

/** Bounded structured-output validation against a normalized JSON Schema. */
export function validateGeminiAppStructuredOutputValue(
  value: unknown,
  schema: unknown,
): boolean {
  try {
    validateValueAgainstSchema(
      value,
      schema,
      true,
      "STRUCTURED_OUTPUT_SCHEMA_MISMATCH",
      "Structured output does not match schema",
    )
    return true
  } catch {
    return false
  }
}
