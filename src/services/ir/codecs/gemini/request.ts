import type {
  GeminiContent,
  GeminiGenerateContentRequest,
  GeminiGenerationConfig,
  GeminiPart,
  GeminiTool,
  GeminiToolConfig,
} from "~/services/protocols/gemini"
import type {
  DecodeLoss,
  IRFilePart,
  IRImagePart,
  IRPart,
  IRThinkingPart,
  IRTextFormat,
  IRTool,
  IRToolChoice,
  IRToolResultPart,
  IRTurn,
  RequestIR,
} from "~/services/ir/types"

import { sanitizeId } from "~/lib/id-sanitizer"
import {
  decodeGeminiPart,
  geminiThoughtIssuerMatches,
  replayableGeminiPartSignature,
} from "./part"

interface GeminiToolCallIds {
  used: Set<string>
  pending: Map<string, Array<string>>
}

/** Unique id for a `functionCall` that may share its name with a parallel call. */
function geminiToolCallId(
  call: NonNullable<GeminiPart["functionCall"]>,
  state: GeminiToolCallIds,
): string {
  const base = sanitizeId(call.id ?? call.name)
  let id = base
  for (let suffix = 2; state.used.has(id); suffix++) id = `${base}_${suffix}`
  state.used.add(id)
  const queue = state.pending.get(call.name) ?? []
  queue.push(id)
  state.pending.set(call.name, queue)
  return id
}

/**
 * A response without an id answers the earliest unanswered call of that name,
 * so parallel calls to one function keep their call/result pairing.
 */
function geminiToolResultId(
  response: NonNullable<GeminiPart["functionResponse"]>,
  state: GeminiToolCallIds,
): string {
  if (response.id) {
    const id = sanitizeId(response.id)
    const queue = state.pending.get(response.name)
    const match = queue?.indexOf(id) ?? -1
    if (match >= 0) queue!.splice(match, 1)
    return id
  }
  const queue = state.pending.get(response.name)
  const next = queue?.shift()
  return next ?? sanitizeId(response.name)
}

/** Names the wire field of a Gemini part the IR has no representation for. */
function geminiPartFeature(part: GeminiPart): string {
  const record = part as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined)
  return (
    keys.find((key) => key !== "thought" && key !== "thoughtSignature")
    ?? keys[0]
    ?? "unknown"
  )
}

function decodeGeminiContents(
  contents: Array<GeminiContent>,
  options: { issuer?: string; losses?: Array<DecodeLoss> } = {},
): Array<IRTurn> {
  const ids: GeminiToolCallIds = { used: new Set(), pending: new Map() }
  return contents.map((content, contentIndex) => {
    const role: IRTurn["role"] = content.role === "model" ? "assistant" : "user"
    const parts = content.parts.flatMap((part, partIndex): Array<IRPart> => {
      const decoded = decodeGeminiPart(part, { issuer: options.issuer })
      if (!decoded) {
        options.losses?.push({
          path: `contents[${contentIndex}].parts[${partIndex}]`,
          feature: geminiPartFeature(part),
          action: "drop",
          reason: "content block has no equivalent on the target wire",
        })
        return []
      }
      if (part.functionCall && decoded.type === "tool_call")
        return [{ ...decoded, id: geminiToolCallId(part.functionCall, ids) }]
      if (part.functionResponse && decoded.type === "tool_result")
        return [
          {
            ...decoded,
            callId: geminiToolResultId(part.functionResponse, ids),
          },
        ]
      return [decoded]
    })
    return {
      role,
      parts,
      source: {
        wire: "gemini",
        ...(options.issuer && { issuer: options.issuer }),
      },
    }
  })
}

function decodeGeminiToolChoice(
  toolConfig: GeminiToolConfig | undefined,
): IRToolChoice | undefined {
  const config = toolConfig?.functionCallingConfig
  if (!config) return undefined
  const allowed = config.allowedFunctionNames
  if (config.mode === "NONE") return { type: "none" }
  if (config.mode === "AUTO")
    return allowed && allowed.length > 0 ?
        { type: "allowed", mode: "auto", names: allowed }
      : { type: "auto" }
  return (
    allowed && allowed.length === 1 ? { type: "tool", name: allowed[0] }
    : allowed && allowed.length > 0 ?
      { type: "allowed", mode: "required", names: allowed }
    : { type: "required" }
  )
}

function decodeGeminiTools(tools: Array<GeminiTool> | undefined): {
  tools?: Array<IRTool>
  webSearch: boolean
  losses: Array<DecodeLoss>
} {
  const declared: Array<IRTool> = []
  const losses: Array<DecodeLoss> = []
  let webSearch = false
  const known = new Set([
    "google_search",
    "googleSearch",
    "functionDeclarations",
  ])
  for (const [index, tool] of (tools ?? []).entries()) {
    if (tool.google_search || tool.googleSearch) webSearch = true
    for (const fn of tool.functionDeclarations ?? [])
      declared.push({
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters ?? {},
      })
    for (const key of Object.keys(tool)) {
      if (known.has(key)) continue
      losses.push({
        path: `tools[${index}].${key}`,
        feature: key,
        action: "drop",
        reason: "hosted tool cannot be offered to a translated target",
      })
    }
  }
  return {
    ...(declared.length > 0 && { tools: declared }),
    webSearch,
    losses,
  }
}

function decodeGeminiTextFormat(
  config: GeminiGenerationConfig | undefined,
): IRTextFormat | undefined {
  const schema = config?.responseJsonSchema ?? config?.responseSchema
  if (schema) return { type: "json_schema", jsonSchema: schema }
  const mime = config?.responseMimeType?.toLowerCase()
  if (mime === "application/json") return { type: "json_object" }
  return undefined
}

export function decodeGeminiRequest(
  payload: GeminiGenerateContentRequest,
  options: { issuer?: string } = {},
): RequestIR {
  const { tools, webSearch, losses } = decodeGeminiTools(payload.tools)
  const systemTexts: Array<string> = []
  for (const [index, part] of (
    payload.systemInstruction?.parts ?? []
  ).entries()) {
    if (typeof part.text === "string") {
      if (part.text !== "") systemTexts.push(part.text)
      continue
    }
    losses.push({
      path: `systemInstruction.parts[${index}]`,
      feature: geminiPartFeature(part),
      action: "drop",
      reason: "content block has no equivalent on the target wire",
    })
  }
  const systemText = systemTexts.join("\n\n")
  const config = payload.generationConfig
  const thinking = config?.thinkingConfig
  const textFormat = decodeGeminiTextFormat(config)
  return {
    model: payload.model ?? "",
    source: {
      wire: "gemini",
      ...(options.issuer && { issuer: options.issuer }),
    },
    instructions:
      systemText ?
        [
          {
            role: "system",
            parts: [{ type: "text", text: systemText }],
            source: {
              wire: "gemini",
              ...(options.issuer && { issuer: options.issuer }),
            },
          },
        ]
      : [],
    turns: decodeGeminiContents(payload.contents, { ...options, losses }),
    ...(losses.length ? { decodeLosses: losses } : {}),
    ...(tools && { tools }),
    ...(payload.toolConfig && {
      toolChoice: decodeGeminiToolChoice(payload.toolConfig),
    }),
    generation: {
      maxOutputTokens: config?.maxOutputTokens,
      temperature: config?.temperature,
      topP: config?.topP,
      topK: config?.topK,
      stopSequences: config?.stopSequences,
      ...(textFormat && { textFormat }),
      ...(webSearch && { webSearch: true }),
      ...(thinking && {
        reasoning: {
          ...(thinking.thinkingBudget !== undefined && {
            budgetTokens: thinking.thinkingBudget,
          }),
          ...(thinking.thinkingLevel && {
            effort: geminiLevelToEffort(thinking.thinkingLevel),
          }),
          ...(thinking.includeThoughts !== undefined && {
            display: thinking.includeThoughts ? "summarized" : "omitted",
          }),
        },
      }),
    },
  }
}

function geminiLevelToEffort(
  level: string,
): "none" | "minimal" | "low" | "medium" | "high" | undefined {
  switch (level.toLowerCase()) {
    case "none":
      return "none"
    case "minimal":
      return "minimal"
    case "low":
      return "low"
    case "medium":
      return "medium"
    case "high":
      return "high"
    default:
      return undefined
  }
}

function effortToGeminiLevel(effort: string): string | undefined {
  if (effort === "minimal") return "minimal"
  if (effort === "low") return "low"
  if (effort === "medium") return "medium"
  if (effort === "high" || effort === "xhigh" || effort === "max") return "high"
  return undefined
}

export function toBase64Image(
  part: IRImagePart | IRFilePart,
  issuer?: string,
): GeminiPart | undefined {
  const signature = replayableGeminiPartSignature(part.signature, issuer)
  if (part.source.type === "base64")
    return {
      inlineData: { mimeType: part.source.mediaType, data: part.source.data },
      ...(signature && { thoughtSignature: signature }),
    }
  if (part.source.type !== "url") return undefined
  return /^https?:\/\//i.test(part.source.url) ?
      {
        fileData: { fileUri: part.source.url },
        ...(signature && { thoughtSignature: signature }),
      }
    : undefined
}

/** Gemini carries tool results as `functionResponse` parts inside a user content. */
function toFunctionResponseParts(
  part: IRToolResultPart,
  names: Map<string, string>,
  options: { issuer?: string } = {},
): Array<GeminiPart> {
  const text = part.content
    .filter((entry) => entry.type === "text")
    .map((entry) => entry.text)
    .join("\n\n")
  let result: unknown = text
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null) result = parsed
  } catch {
    /* Non-JSON tool output is passed through as a string. */
  }
  const parts: Array<GeminiPart> = [
    {
      functionResponse: {
        id: part.callId,
        name: names.get(part.callId) ?? part.callId,
        response: { result },
      },
    },
  ]
  for (const entry of part.content) {
    if (entry.type !== "image" && entry.type !== "file") continue
    const media = toBase64Image(entry, options.issuer)
    if (media) parts.push(media)
  }
  return parts
}

function thinkingToGeminiPart(
  part: IRThinkingPart,
  options: { issuer?: string } = {},
): GeminiPart {
  // The preflight drops signatures that are not valid for this wire; the
  // readable reasoning text is still replayed as a thought part.
  const replayable =
    part.signature !== undefined
    && part.signedText === part.text
    && geminiThoughtIssuerMatches(part, options.issuer)
  return {
    text: part.text,
    thought: true,
    ...(replayable && { thoughtSignature: part.signature }),
  }
}

function toolCallNameIndex(turns: Array<IRTurn>): Map<string, string> {
  const names = new Map<string, string>()
  for (const turn of turns)
    for (const part of turn.parts)
      if (part.type === "tool_call") names.set(part.id, part.name)
  return names
}

function encodeGeminiContents(
  turns: Array<IRTurn>,
  names: Map<string, string>,
  options: { issuer?: string } = {},
): Array<GeminiContent> {
  const contents: Array<GeminiContent> = []
  let pendingResults: Array<GeminiPart> = []
  const flushResults = (): void => {
    if (pendingResults.length === 0) return
    contents.push({ role: "user", parts: pendingResults })
    pendingResults = []
  }
  for (const turn of turns) {
    if (turn.role === "tool") {
      for (const part of turn.parts)
        if (part.type === "tool_result")
          pendingResults.push(...toFunctionResponseParts(part, names, options))
      continue
    }
    if (turn.role === "user") {
      const parts: Array<GeminiPart> = []
      for (const part of turn.parts) {
        if (part.type === "tool_result") {
          pendingResults.push(...toFunctionResponseParts(part, names, options))
          continue
        }
        if (part.type === "text") parts.push({ text: part.text })
        if (part.type === "image" || part.type === "file") {
          const media = toBase64Image(part, options.issuer)
          if (media) parts.push(media)
        }
      }
      if (pendingResults.length > 0) {
        contents.push({ role: "user", parts: [...pendingResults, ...parts] })
        pendingResults = []
      } else if (parts.length > 0) {
        contents.push({ role: "user", parts })
      }
      continue
    }
    flushResults()
    const parts: Array<GeminiPart> = []
    for (const part of turn.parts) {
      if (part.type === "thinking")
        parts.push(thinkingToGeminiPart(part, options))
      if (part.type === "text") {
        const signature = replayableGeminiPartSignature(
          part.signature,
          options.issuer,
        )
        parts.push({
          text: part.text,
          ...(signature && { thoughtSignature: signature }),
        })
      }
      if (part.type === "image" || part.type === "file") {
        const media = toBase64Image(part, options.issuer)
        if (media) parts.push(media)
      }
      if (part.type === "tool_call") {
        let args: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(part.arguments)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            args = parsed as Record<string, unknown>
        } catch {
          /* Truncated tool JSON cannot be represented; send an empty object. */
        }
        const signature = replayableGeminiPartSignature(
          part.signature,
          options.issuer,
        )
        parts.push({
          functionCall: { id: part.id, name: part.name, args },
          ...(signature && { thoughtSignature: signature }),
        })
      }
    }
    if (parts.length > 0) contents.push({ role: "model", parts })
  }
  flushResults()
  return contents
}

function encodeGeminiToolConfig(
  choice: IRToolChoice | undefined,
): GeminiToolConfig | undefined {
  if (!choice) return undefined
  if (choice.type === "none") return { functionCallingConfig: { mode: "NONE" } }
  if (choice.type === "required")
    return { functionCallingConfig: { mode: "ANY" } }
  if (choice.type === "tool")
    return {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: [choice.name],
      },
    }
  if (choice.type === "allowed")
    return {
      functionCallingConfig: {
        mode: choice.mode === "required" ? "ANY" : "AUTO",
        allowedFunctionNames: choice.names,
      },
    }
  return { functionCallingConfig: { mode: "AUTO" } }
}

function encodeGeminiGenerationConfig(
  ir: RequestIR,
): GeminiGenerationConfig | undefined {
  const generation = ir.generation
  const reasoning = generation?.reasoning
  const thinkingConfig: NonNullable<GeminiGenerationConfig["thinkingConfig"]> =
    {}
  if (reasoning?.budgetTokens !== undefined)
    thinkingConfig.thinkingBudget = reasoning.budgetTokens
  else if (reasoning?.mode === "disabled") thinkingConfig.thinkingBudget = 0
  const level =
    reasoning?.effort === "none" ? undefined
    : reasoning?.effort ? effortToGeminiLevel(reasoning.effort)
    : undefined
  if (level) thinkingConfig.thinkingLevel = level
  if (reasoning?.effort === "none") thinkingConfig.thinkingBudget = 0
  if (reasoning?.display !== undefined)
    thinkingConfig.includeThoughts = reasoning.display === "summarized"
  const config: GeminiGenerationConfig = {
    ...(generation?.maxOutputTokens !== undefined && {
      maxOutputTokens: generation.maxOutputTokens,
    }),
    ...(generation?.temperature !== undefined && {
      temperature: generation.temperature,
    }),
    ...(generation?.topP !== undefined && { topP: generation.topP }),
    ...(generation?.topK !== undefined && { topK: generation.topK }),
    ...(generation?.stopSequences && {
      stopSequences: generation.stopSequences,
    }),
    ...(Object.keys(thinkingConfig).length > 0 && { thinkingConfig }),
  }
  const format = generation?.textFormat
  if (format?.type === "json_object") {
    config.responseMimeType = "application/json"
  } else if (format?.type === "json_schema") {
    config.responseMimeType = "application/json"
    config.responseSchema = (format.jsonSchema.schema ?? format.jsonSchema) as
      | Record<string, unknown>
      | undefined
  }
  return Object.keys(config).length > 0 ? config : undefined
}

export function encodeGeminiRequest(
  ir: RequestIR,
  options: { stream?: boolean; issuer?: string } = {},
): GeminiGenerateContentRequest {
  const systemText = ir.instructions
    .flatMap((instruction) => instruction.parts)
    .map((part) => part.text)
    .join("\n\n")
  const tools: Array<GeminiTool> = []
  if (ir.tools?.length)
    tools.push({
      functionDeclarations: ir.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description && { description: tool.description }),
        parameters: tool.parameters,
      })),
    })
  if (ir.generation?.webSearch) tools.push({ google_search: {} })
  const toolConfig = encodeGeminiToolConfig(ir.toolChoice)
  const generationConfig = encodeGeminiGenerationConfig(ir)
  return {
    ...(ir.model && { model: ir.model }),
    contents: encodeGeminiContents(
      ir.turns,
      toolCallNameIndex(ir.turns),
      options,
    ),
    ...(systemText && {
      systemInstruction: { parts: [{ text: systemText }] },
    }),
    ...(tools.length > 0 && { tools }),
    ...(toolConfig && { toolConfig }),
    ...(generationConfig && { generationConfig }),
    ...(options.stream !== undefined && { stream: options.stream }),
  }
}
