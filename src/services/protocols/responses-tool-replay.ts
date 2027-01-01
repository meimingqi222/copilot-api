import { randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import { hashKeyPart, PersistentTTLMap } from "~/lib/cache/persistent-map"
import { asRecord, asString } from "~/lib/json-shape"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import { getResponsesReasoningText } from "~/services/protocols/responses/types"
import { ResponsesOutput } from "~/services/responses/output-item"

type Item = Record<string, unknown>
interface ReplayBatch {
  items: Array<{ index: number; item: Item; reference?: string }>
}

const cache = new PersistentTTLMap<ReplayBatch>(
  "responses-tool-replay-v1",
  60 * 60_000,
  256,
)
const MAX_BATCH_BYTES = 120 * 1024
const REPLAY_ID = /^call_rp_([a-f0-9]{32})_(\d+)$/
const READABLE_ID = /^call_r([\w-]{22})_(\d+)(?:_([\w-]+))?$/
let initialized: Promise<void> | undefined

// The random reference isolates replay batches. An optional public ID lets
// River restore the wire call/result pair without consulting private state.
// Long or nonportable IDs use the same bounded reference on hits and misses.
function callReference(token: string, index: number, item: Item): string {
  if (token.length === 32) return `call_rp_${token}_${index}`
  const ref = `call_r${token}_${index}`
  const original = asString(item.call_id)
  return (
      original
        && /^[\w-]+$/.test(original)
        && ref.length + 1 + original.length <= 64
    ) ?
      `${ref}_${original}`
    : ref
}

function readableThought(text: string): Item {
  return {
    type: "reasoning",
    summary: [],
    content: [{ type: "reasoning_text", text }],
  }
}

function sameCall(left: Item, right: Item): boolean {
  if (left.name !== right.name || left.namespace !== right.namespace)
    return false
  if (left.arguments === right.arguments) return true
  if (typeof left.arguments !== "string" || typeof right.arguments !== "string")
    return false
  try {
    return isDeepStrictEqual(
      JSON.parse(left.arguments),
      JSON.parse(right.arguments),
    )
  } catch {
    return false
  }
}

/** Carries a Responses upstream's own reasoning through standard Chat/Messages tool IDs. */
export class ResponsesToolReplay {
  private readonly token: string
  private readonly completed = new ResponsesOutput()
  private readonly references = new Map<string, string>()
  private readonly joinThinking: boolean
  private readonly scope: string
  private readonly preferReadable: boolean

  constructor(
    scope: string,
    options?: { preferReadable?: boolean; joinThinking?: boolean },
  ) {
    this.joinThinking = options?.joinThinking === true
    this.scope = scope
    this.preferReadable = options?.preferReadable === true
    this.token = randomBytes(16).toString(
      this.preferReadable ? "base64url" : "hex",
    )
  }

  private key(token: string): string {
    return hashKeyPart(`${this.scope}\0${token}`)
  }

  async restore(payload: ResponsesPayload): Promise<ResponsesPayload> {
    if (!Array.isArray(payload.input)) return payload
    const batches = new Map<string, ReplayBatch | undefined>()
    const restored = new Set<string>()
    const callIds = new Map<string, string>()
    const clientCalls = new Map(
      payload.input.flatMap((value) => {
        const item = asRecord(value)
        return (
            item?.type === "function_call" && typeof item.call_id === "string"
          ) ?
            [[item.call_id, item] as const]
          : []
      }),
    )
    const input: Array<Item> = []
    let stepStart = 0
    let clientThinking = false
    for (const value of payload.input) {
      const item = asRecord(value)
      if (!item) continue
      // Parallel calls share a single assistant step. A client echo anywhere
      // before those calls takes precedence over the entire cached thought.
      if (this.preferReadable) {
        if (item.type === "reasoning" && getResponsesReasoningText(item))
          clientThinking = true
        else if (
          item.type !== "reasoning"
          && item.type !== "function_call"
          && item.role !== "assistant"
        )
          clientThinking = false
      }
      if (item.type === "function_call") {
        const clientId = asString(item.call_id) ?? ""
        const readable = this.preferReadable ? READABLE_ID.exec(clientId) : null
        const match = readable ?? REPLAY_ID.exec(clientId)
        const wireId = readable?.[3] ?? clientId
        if (readable) callIds.set(clientId, wireId)
        if (match && !clientThinking) {
          const token = match[1]!
          if (!batches.has(token)) {
            await (initialized ??= cache.init())
            let batch = cache.get(this.key(token))
            if (
              batch?.items.some((part) => {
                const client = clientCalls.get(
                  part.reference ?? callReference(token, part.index, part.item),
                )
                return (
                  part.item.type === "function_call"
                  && client
                  && !sameCall(client, part.item)
                )
              })
            )
              batch = undefined
            batches.set(token, batch)
          }
          const batch = batches.get(token)
          const entry = batch?.items.find(
            (part) =>
              part.item.type === "function_call"
              && clientId
                === (part.reference
                  ?? callReference(token, part.index, part.item)),
          )
          if (entry && sameCall(item, entry.item)) {
            const { index, item: call } = entry
            const reasoning = batch!.items.filter(
              (part) =>
                part.index < index
                && part.item.type === "reasoning"
                && !restored.has(`${token}:${part.index}`),
            )
            for (const part of reasoning) restored.add(`${token}:${part.index}`)
            input.splice(
              stepStart,
              0,
              ...this.replayThoughts(reasoning.map((part) => part.item)),
            )
            if (!this.preferReadable)
              callIds.set(clientId, asString(call.call_id) ?? clientId)
            input.push(
              this.preferReadable ? { ...item, call_id: wireId } : { ...call },
            )
            stepStart = input.length
            continue
          }
        }
      }
      if (item.type === "function_call_output") {
        input.push({
          ...item,
          call_id: callIds.get(String(item.call_id)) ?? item.call_id,
        })
      } else if (
        item.type === "function_call"
        && callIds.has(String(item.call_id))
      ) {
        input.push({ ...item, call_id: callIds.get(String(item.call_id)) })
      } else {
        input.push(item)
      }
      if (
        item.type === "function_call"
        || (item.type !== "reasoning" && item.role !== "assistant")
      ) {
        stepStart = input.length
      }
    }
    return {
      ...payload,
      input: input as ResponsesPayload["input"],
      include: [
        ...new Set([...(payload.include ?? []), "reasoning.encrypted_content"]),
      ],
    }
  }

  private replayThoughts(items: Item[]): Item[] {
    if (!this.preferReadable) return items.map((item) => ({ ...item }))
    // Chat echoes all of an assistant's thinking as one string. Messages can
    // echo separate blocks. Match the client shape even on a cache fallback.
    const result: Item[] = []
    let joined = ""
    for (const item of items) {
      const text = getResponsesReasoningText(item)
      if (text && this.joinThinking) joined += text
      else if (text) result.push(readableThought(text))
      else if (asString(item.encrypted_content)) result.push({ ...item })
    }
    if (joined) return [readableThought(joined)]
    return result
  }

  private carry(item: Item, index: number): Item {
    if (item.type !== "function_call") return item
    // A compacted terminal can shift positions. A live reference must remain
    // the same even after missing reasoning and parallel calls are restored.
    const key = asString(item.call_id) ?? asString(item.id) ?? String(index)
    let ref = this.references.get(key)
    if (!ref) {
      ref = callReference(this.token, this.references.size, item)
      this.references.set(key, ref)
    }
    return { ...item, call_id: ref }
  }

  async response(response: ResponsesResponse): Promise<ResponsesResponse> {
    const terminal = this.completed.finish(response.output)
    const hasReasoning = terminal.some((item) => item.type === "reasoning")
    if (!hasReasoning && !this.references.size) return response
    const output = terminal.map((item, index) => this.carry(item, index))
    if (
      hasReasoning
      && this.references.size
      && response.status === "completed"
    ) {
      // Persist only reconciled, completed snapshots. Never cache an added
      // tool's argument placeholder or an empty thought over a finished one.
      const batch: ReplayBatch = { items: [] }
      for (const [index, item] of terminal.entries()) {
        if (item.type === "function_call") {
          batch.items.push({
            index,
            item,
            reference: asString(output[index]?.call_id),
          })
        } else if (item.type === "reasoning") {
          const text =
            this.preferReadable && this.completed.readableText(item, index)
          batch.items.push({ index, item: text ? readableThought(text) : item })
        }
      }
      if (Buffer.byteLength(JSON.stringify(batch)) <= MAX_BATCH_BYTES) {
        await (initialized ??= cache.init())
        cache.set(this.key(this.token), batch)
      }
    }
    return {
      ...response,
      output: output as unknown as ResponsesResponse["output"],
    }
  }

  async *stream(
    upstream: AsyncIterable<CopilotStreamEventLike>,
  ): AsyncIterable<CopilotStreamEventLike> {
    for await (const event of upstream) {
      const data = event.data
      if (
        !data
        || (!data.includes("response.output_item.")
          && !data.includes("response.reasoning_")
          && !data.includes("response.completed")
          && !data.includes("response.incomplete"))
      ) {
        yield event
        continue
      }
      const packet = JSON.parse(data) as Item
      this.completed.observe(packet)
      if (
        packet.type === "response.output_item.added"
        || packet.type === "response.output_item.done"
      ) {
        const item = asRecord(packet.item)
        if (item) {
          const index =
            typeof packet.output_index === "number" ?
              packet.output_index
            : this.references.size
          packet.item = this.carry(item, index)
        }
      } else if (
        (packet.type === "response.completed"
          || packet.type === "response.incomplete")
        && packet.response
      ) {
        packet.response = await this.response(
          packet.response as ResponsesResponse,
        )
      } else {
        yield event
        continue
      }
      yield { ...event, data: JSON.stringify(packet) }
    }
  }
}
