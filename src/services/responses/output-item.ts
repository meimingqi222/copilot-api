import { asRecord, asString } from "~/lib/json-shape"
import { getResponsesReasoningText } from "~/services/protocols/responses/types"

type Item = Record<string, unknown>

// A call_id links the result to an execution even if the terminal item ID changed.
function identity(item: Item): string | undefined {
  const call = asString(item.call_id)?.trim()
  if (call) return `${item.type}:call:${call}`
  const id = asString(item.id)?.trim()
  return id ? `${item.type}:id:${id}` : undefined
}

export function reasoningChannel(type: string) {
  if (type === "response.reasoning_text.delta") return "content"
  if (type === "response.reasoning_summary_text.delta") return "summary"
  return undefined
}

// The first nonempty delta commits a live item to one representation. Whole
// snapshots without deltas prefer content. Never reopen a completed channel.
export class ResponseThought {
  private channel?: "content" | "summary"
  private closed = false
  text = ""

  append(type: string, delta: string): boolean {
    const channel = reasoningChannel(type)
    if (!channel || !delta || this.closed) return false
    this.channel ??= channel
    if (this.channel !== channel) return false
    this.text += delta
    return true
  }

  complete(item: Item, strict = false): string | undefined {
    const content =
      this.channel === "summary" ?
        ""
      : getResponsesReasoningText({ content: item.content })
    const text =
      content
      || (this.channel === "content" ?
        ""
      : getResponsesReasoningText({ summary: item.summary }))
    if (!text) return undefined
    if (!text.startsWith(this.text) || (this.closed && text !== this.text)) {
      if (strict)
        throw new Error("Responses reasoning changed after being streamed")
      return undefined
    }
    const suffix = text.slice(this.text.length)
    this.text = text
    this.channel = content ? "content" : "summary"
    this.closed = true
    return suffix
  }

  fill(item: Item): Item {
    if (!this.text || !this.channel) return item
    const channel = this.channel
    if (getResponsesReasoningText({ [channel]: item[channel] })) return item
    const type = channel === "summary" ? "summary_text" : "reasoning_text"
    return { ...item, [channel]: [{ type, text: this.text }] }
  }
}

function combine(previous: Item, final: Item): Item {
  // Retain final arguments and other terminal fields. Never transfer an ID
  // between types or lose the seal / readable text to an empty snapshot.
  const merged = { ...final }
  if (
    previous.id
    && (!final.id || (previous.call_id && previous.call_id === final.call_id))
  )
    merged.id = previous.id
  if (previous.call_id && !final.call_id) merged.call_id = previous.call_id
  if (final.type === "reasoning") {
    if (previous.encrypted_content && !final.encrypted_content)
      merged.encrypted_content = previous.encrypted_content
    for (const channel of ["content", "summary"]) {
      if (
        getResponsesReasoningText({ [channel]: previous[channel] })
        && !getResponsesReasoningText({ [channel]: final[channel] })
      )
        merged[channel] = previous[channel]
    }
  }
  return merged
}

// Only completed items and actual thinking deltas can fill a terminal gap.
// A tool that was merely added may still have invalid arguments.
export class ResponsesOutput {
  private readonly indexed = new Map<number, Item>()
  private readonly live = new Map<string, number>()

  // Live positions can be sparse. They identify parts already sent to a client,
  // never the position of an item in a compacted terminal array.
  start(item: Item, index: number, rawId?: string, rawCall?: string): void {
    if (rawId && rawId !== item.id)
      this.alias(`${item.type}:id:${rawId}`, index)
    if (rawCall && rawCall !== item.call_id)
      this.alias(`${item.type}:call:${rawCall}`, index)
    this.rememberTool(item, index)
    const key = identity(item)
    if (key) this.live.set(key, index)
    if (item.id) this.live.set(`${item.type}:id:${item.id}`, index)
  }

  liveIndex(value: object): number | undefined {
    const item = asRecord(value)
    if (!item) return undefined
    const key = identity(item)
    return (
      (key ? this.live.get(key) : undefined)
      ?? (item.id ? this.live.get(`${item.type}:id:${item.id}`) : undefined)
    )
  }

  // Calls link future results to executions. Terminal array offsets can shift,
  // and a relay may reuse an item ID for a different call after reordering.
  private readonly tools = new Map<
    number,
    { type: unknown; id?: string; call_id?: string }
  >()
  private readonly calls = new Map<string, number>()
  private readonly aliases = new Map<string, number | null>()

  private alias(key: string, index: number): void {
    const prior = this.aliases.get(key)
    this.aliases.set(key, prior === undefined || prior === index ? index : null)
  }

  // Raw collectors can see both events without going through the wire codec.
  // Index aliases separately so a later real call always outranks an alias.
  private rememberTool(item: Item, index: number): void {
    const prior = this.tools.get(index)
    if (prior && prior.type !== item.type) return
    const call = asString(item.call_id)
    const id = asString(item.id)
    if (!prior && !call) return
    if (prior && prior.id === id && prior.call_id === call) return
    const tool = prior ?? { type: item.type, id, call_id: call }
    if (!prior) {
      this.tools.set(index, tool)
      const key = identity(item)
      if (key) this.calls.set(key, index)
    }
    tool.id ??= id
    if (call && call !== tool.call_id)
      this.alias(`${item.type}:call:${call}`, index)
    if (id) this.alias(`${item.type}:id:${id}`, index)
  }

  private resolveTool(item: Item, index?: number): Item {
    if (!this.tools.size) return item
    const key = identity(item)
    const slot =
      index
      ?? (key ? (this.calls.get(key) ?? this.aliases.get(key)) : undefined)
      ?? (item.id ? this.aliases.get(`${item.type}:id:${item.id}`) : undefined)
    const tool = slot == null ? undefined : this.tools.get(slot)
    if (!tool || tool.type !== item.type) return item
    if ((!tool.id || item.id === tool.id) && item.call_id === tool.call_id)
      return item
    return {
      ...item,
      ...(tool.id && { id: tool.id }),
      call_id: tool.call_id,
    }
  }

  private readonly fallback: Item[] = []
  private readonly provisional = new Map<string, number>()
  private readonly thoughts = new Map<string, ResponseThought>()

  private thought(item: Item, index?: number): ResponseThought {
    const id = asString(item.item_id) ?? asString(item.id)
    const slot = index === undefined ? undefined : "index:" + index
    if (!id && !slot) return new ResponseThought()
    const key = id ? "id:" + id : slot!
    const prior = index === undefined ? undefined : this.indexed.get(index)
    const sameSlot = slot && (!id || !prior?.id || prior.id === id)
    const thought =
      this.thoughts.get(key)
      ?? (sameSlot ? this.thoughts.get(slot) : undefined)
      ?? new ResponseThought()
    this.thoughts.set(key, thought)
    if (slot) this.thoughts.set(slot, thought)
    return thought
  }

  observe(event: Item): void {
    let index =
      typeof event.output_index === "number" ? event.output_index : undefined
    const type = asString(event.type) ?? ""
    if (reasoningChannel(type)) {
      const delta = asString(event.delta)
      if (!delta) return
      const id = asString(event.item_id)
      index ??= this.provisional.get(id ?? "") ?? this.indexed.size
      if (
        this.thought(event, index).append(type, delta)
        && !this.indexed.has(index)
      ) {
        this.provisional.set(id ?? "", index)
        this.indexed.set(index, {
          type: "reasoning",
          ...(id && { id }),
          summary: [],
        })
      }
      return
    }
    if (
      type !== "response.output_item.added"
      && type !== "response.output_item.done"
    )
      return
    const raw = asRecord(event.item)
    if (!raw) return
    if (index !== undefined) this.rememberTool(raw, index)
    if (type === "response.output_item.added") return
    const item = index === undefined ? raw : this.resolveTool(raw, index)
    if (item.type === "reasoning") {
      const key = asString(item.id) ?? ""
      const provisional = this.provisional.get(key)
      index ??= provisional
      if (provisional !== undefined && provisional !== index)
        this.indexed.delete(provisional)
      this.provisional.delete(key)
      this.thought(item, index).complete(item)
    }
    if (index === undefined) this.fallback.push(item)
    else {
      const prior = this.indexed.get(index)
      this.indexed.set(
        index,
        prior && prior.type === item.type && prior.id === item.id ?
          combine(prior, item)
        : item,
      )
    }
  }

  // Cache the channel actually shown to the caller. Keep both representations
  // on the wire so the decoder can still validate and complete its live prefix.
  readableText(item: Item, index: number): string {
    return this.thought(item, index).text || getResponsesReasoningText(item)
  }

  finish(raw: unknown): Item[] {
    const terminal: Item[] = []
    if (Array.isArray(raw)) {
      for (const value of raw) {
        const item = asRecord(value)
        if (item) terminal.push(this.resolveTool(item))
      }
    }
    const entries = [...this.indexed.entries()].sort(([a], [b]) => a - b)
    const positions = new Map<string, number>()
    for (const [index, item] of entries) {
      const key = identity(item)
      if (key) positions.set(key, index)
    }
    const pending = new Set(
      terminal.map(identity).filter((key): key is string => !!key),
    )
    const seen = new Set<string>()
    const result: Item[] = []
    const append = (item: Item, index?: number) => {
      const key = identity(item)
      if (key && seen.has(key)) return
      if (key) seen.add(key)
      if (item.type === "reasoning") {
        const thought = this.thought(item, index)
        thought.complete(item)
        item = thought.fill(item)
      }
      result.push(item)
    }
    let cursor = 0
    const flush = (before: number) => {
      while (cursor < entries.length && entries[cursor]![0] < before) {
        const [index, item] = entries[cursor++]!
        const key = identity(item)
        if (!key || !pending.has(key)) append(item, index)
      }
    }
    for (const item of terminal) {
      const key = identity(item)
      const anchor = key ? positions.get(key) : undefined
      if (anchor !== undefined) flush(anchor)
      // A terminal-only tool may have no done event to anchor it.
      while (
        anchor === undefined
        && item.type !== "reasoning"
        && entries[cursor]?.[1].type === "reasoning"
        && !pending.has(identity(entries[cursor]![1]) ?? "")
      ) {
        const [index, thought] = entries[cursor++]!
        append(thought, index)
      }
      const slot = anchor ?? result.length
      const prior = this.indexed.get(slot)
      const same =
        prior
        && prior.type === item.type
        && (anchor !== undefined
          || (!pending.has(identity(prior) ?? "")
            && (!prior.call_id
              || !item.call_id
              || prior.call_id === item.call_id)
            && (item.type !== "reasoning"
              || !prior.id
              || !item.id
              || prior.id === item.id)))
      if (
        prior
        && entries[cursor]?.[0] === slot
        && (same
          || (item.type === "reasoning"
            && prior.type === "reasoning"
            && !pending.has(identity(prior) ?? "")))
      )
        cursor++
      append(same ? combine(prior, item) : item, slot)
    }
    flush(Infinity)
    for (const item of this.fallback) {
      if (!terminal.length || identity(item)) append(item)
    }
    return result
  }
}
