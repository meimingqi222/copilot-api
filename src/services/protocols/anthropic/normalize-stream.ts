import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"

type Frame = { data: string; event?: string }

// Recover at the consumer boundary so transport adapters can keep their raw frames.
export async function* normalizeMessagesStream<T>(
  source: AsyncIterable<T>,
): AsyncGenerator<T | Frame> {
  const blocks = new Map<number, "started" | "inferred" | "closed">()
  for await (const raw of source) {
    const frame = asRecord(raw)
    const data = frame?.data
    if (typeof data !== "string" || !data.includes("content_block_")) {
      yield raw
      continue
    }
    let event
    try {
      event = asRecord(JSON.parse(data))
    } catch {
      yield raw
      continue
    }
    const index = typeof event?.index === "number" ? event.index : 0
    if (event?.type === "content_block_start") {
      if (blocks.get(index) === "inferred") continue
      blocks.set(index, "started")
    } else if (event?.type === "content_block_stop") {
      blocks.set(index, "closed")
    } else if (event?.type === "content_block_delta") {
      if (blocks.get(index) === "closed") continue
      const delta = asRecord(event.delta)
      if (!blocks.has(index)) {
        // Arguments contain neither the tool name nor the call ID. Never
        // guess those fields or silently execute an empty argument object.
        if (
          delta?.type === "input_json_delta"
          || typeof delta?.partial_json === "string"
        )
          throw new HTTPError(
            "Missing Messages tool start before argument delta",
            new Response(null, { status: 502 }),
          )
        const block =
          typeof delta?.text === "string" ? { type: "text", text: "" }
          : (
            typeof delta?.thinking === "string"
            || typeof delta?.signature === "string"
          ) ?
            { type: "thinking", thinking: "" }
          : undefined
        if (block) {
          blocks.set(index, "inferred")
          const type = "content_block_start"
          yield {
            ...(typeof frame?.event === "string" && { event: type }),
            data: JSON.stringify({ type, index, content_block: block }),
          }
        }
      }
      // Some NDJSON transports omit the delta tag as well as the block start.
      if (frame && delta && delta.type === undefined) {
        const type =
          typeof delta.text === "string" ? "text_delta"
          : typeof delta.thinking === "string" ? "thinking_delta"
          : typeof delta.signature === "string" ? "signature_delta"
          : typeof delta.partial_json === "string" ? "input_json_delta"
          : undefined
        if (type) {
          yield {
            ...frame,
            data: JSON.stringify({ ...event, delta: { ...delta, type } }),
          }
          continue
        }
      }
    }
    yield raw
  }
}
