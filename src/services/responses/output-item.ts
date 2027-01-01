import { asRecord } from "~/lib/json-shape"

/**
 * Responses output item 的去重键：优先 `id`，其次 `call_id`，都带 `type` 前缀。
 *
 * replay（transcript）、流式收集与归一化三条路必须算出同一个键，否则同一个
 * item 会在回放里出现两次。
 */
export function outputItemKey(
  item: Record<string, unknown>,
): string | undefined {
  const type = typeof item.type === "string" ? item.type.trim() : ""
  const id = typeof item.id === "string" ? item.id.trim() : ""
  if (id) return `${type}:id:${id}`
  const callId = typeof item.call_id === "string" ? item.call_id.trim() : ""
  return callId ? `${type}:call_id:${callId}` : undefined
}

type OutputItem = Record<string, unknown>

// Some terminals compact away reasoning and shift later items left. Only fill
// a contiguous gap of observed thoughts anchored by the same later item.
export function restoreOmittedReasoning(
  terminal: Array<unknown>,
  observed: ReadonlyMap<number, OutputItem>,
): Array<unknown> {
  if (!terminal.length || !observed.size) return terminal
  const positions = new Map<string, number>()
  for (const [index, item] of observed) {
    const key = outputItemKey(item)
    if (key) positions.set(key, index)
    // A terminal tool may keep only call_id even if done supplied both IDs.
    if (item.id && item.call_id) {
      const callKey = outputItemKey({ type: item.type, call_id: item.call_id })
      if (callKey) positions.set(callKey, index)
    }
  }
  const seen = new Set(
    terminal.map((value) => {
      const item = asRecord(value)
      return item && outputItemKey(item)
    }),
  )
  const output: Array<unknown> = []
  for (const value of terminal) {
    const item = asRecord(value)
    const key = item && outputItemKey(item)
    const index = key ? positions.get(key) : undefined
    if (index !== undefined && index > output.length) {
      const missing: OutputItem[] = []
      for (let i = output.length; i < index; i++) {
        const thought = observed.get(i)
        if (thought?.type !== "reasoning") break
        const id = outputItemKey(thought)
        if (id && seen.has(id)) break
        missing.push(thought)
      }
      if (output.length + missing.length === index) {
        for (const thought of missing) {
          output.push(thought)
          seen.add(outputItemKey(thought))
        }
      }
    }
    output.push(value)
  }
  return output
}
