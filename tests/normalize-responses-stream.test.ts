import { describe, expect, test } from "bun:test"

import type { CopilotStreamEventLike } from "~/services/protocols/responses/types"

import { normalizeResponsesStreamIds } from "~/services/protocols/responses/normalize-stream"

async function collect(events: Array<Record<string, unknown>>) {
  const stream = {
    async *[Symbol.asyncIterator](): AsyncIterableIterator<CopilotStreamEventLike> {
      await Promise.resolve()
      for (const event of events) yield { data: JSON.stringify(event) }
    },
  }
  const parsed: Array<Record<string, unknown>> = []
  for await (const event of normalizeResponsesStreamIds(stream)) {
    if (event.data)
      parsed.push(JSON.parse(event.data) as Record<string, unknown>)
  }
  return parsed
}

describe("normalizeResponsesStreamIds", () => {
  test("fills missing item ids and part indexes on indexed events", async () => {
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant", content: [] },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        part: { type: "output_text", text: "" },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        delta: "Hi",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "rs_1", type: "reasoning", summary: [] },
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 1,
        delta: "think",
      },
      {
        type: "response.output_text.delta",
        output_index: 2,
        delta: "orphan",
      },
    ])

    expect(events[1]).toMatchObject({
      item_id: "msg_1",
      content_index: 0,
    })
    expect(events[2]).toMatchObject({
      item_id: "msg_1",
      content_index: 0,
      delta: "Hi",
    })
    expect(events[4]).toMatchObject({
      item_id: "rs_1",
      summary_index: 0,
      delta: "think",
    })
    expect(typeof events[5]?.item_id).toBe("string")
    expect((events[5]?.item_id as string).length).toBeGreaterThan(0)
    expect(events[5]?.content_index).toBe(0)
  })

  // A compressed terminal array shifts the call from index 1 to 0. Filling IDs
  // by index first would assign the reasoning ID to the tool and duplicate it.
  test.each([true, false])(
    "restores omitted reasoning before normalizing tool IDs (id=%s)",
    async (hasId) => {
      const thought = {
        type: "reasoning",
        id: "rs_1",
        summary: [{ text: "check" }],
      }
      const call = {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        arguments: "{}",
      }
      const events = await collect([
        { type: "response.output_item.done", output_index: 0, item: thought },
        { type: "response.output_item.done", output_index: 1, item: call },
        {
          type: "response.completed",
          response: {
            id: "r",
            output: [
              {
                ...call,
                id: hasId ? call.id : undefined,
                arguments: '{"final":true}',
              },
            ],
          },
        },
      ])
      expect(
        events[2]?.response,
        "Keep the final arguments and the original reasoning/tool identities",
      ).toEqual({
        id: "r",
        output: [thought, { ...call, arguments: '{"final":true}' }],
      })
    },
  )

  test("hydrates empty completed output from output_item.done events", async () => {
    const events = await collect([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "ctc_1",
          type: "custom_tool_call",
          call_id: "call_1",
          name: "shell",
          input: "pwd",
        },
      },
      {
        type: "response.completed",
        response: { id: "resp_1", output: [] },
      },
    ])
    const completed = events[1]?.response as { output?: Array<unknown> }
    expect(completed.output).toEqual([
      {
        id: "ctc_1",
        type: "custom_tool_call",
        call_id: "call_1",
        name: "shell",
        input: "pwd",
      },
    ])
  })

  test("hydrates a missing completed item id by output index", async () => {
    const events = await collect([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant" },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [{ type: "message", role: "assistant" }],
        },
      },
    ])
    const completed = events[1]?.response as {
      output?: Array<Record<string, unknown>>
    }
    expect(completed.output?.[0]?.id).toBe("msg_1")
  })

  test("appends output_item.done items missing from a partial completed output", async () => {
    const events = await collect([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "rs_1", type: "reasoning", summary: [] },
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [{ id: "rs_1", type: "reasoning", summary: [] }],
        },
      },
    ])

    const completed = events[2]?.response as { output?: Array<unknown> }
    expect(completed.output).toEqual([
      { id: "rs_1", type: "reasoning", summary: [] },
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "done" }],
      },
    ])
  })

  test("hydrates response.incomplete output from observed done items", async () => {
    const events = await collect([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: "msg_1", content: [] },
      },
      {
        type: "response.incomplete",
        response: {
          id: "resp_1",
          object: "response",
          model: "gpt-5",
          status: "incomplete",
          output: [],
        },
      },
    ])

    const incomplete = events[1]?.response as { output?: Array<unknown> }
    expect(incomplete.output).toEqual([
      { type: "message", id: "msg_1", content: [] },
    ])
  })

  test("keeps response and output item ids stable across a streamed reasoning response", async () => {
    const events = await collect([
      {
        type: "response.created",
        response: { id: "resp_created", output: [] },
      },
      {
        type: "response.in_progress",
        response: { id: "resp_progress", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "reasoning_added", type: "reasoning", summary: [] },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        item_id: "reasoning_part",
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        item_id: "reasoning_delta_1",
        summary_index: 0,
        delta: "Thinking",
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        item_id: "reasoning_delta_2",
        summary_index: 0,
        delta: " more",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          id: "message_added",
          type: "message",
          role: "assistant",
          content: [],
        },
      },
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "message_delta",
        content_index: 0,
        delta: "76488",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "reasoning_done", type: "reasoning" },
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: {
          id: "message_done",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "76488" }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_completed",
          output: [
            {
              id: "reasoning_completed",
              type: "reasoning",
              summary: [{ type: "summary_text", text: "Thinking more" }],
            },
            {
              id: "message_completed",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "76488" }],
            },
          ],
        },
      },
    ])

    const created = events[0] as { response: { id: string } }
    const reasoningAdded = events[2] as { item: { id: string } }
    const messageAdded = events[6] as { item: { id: string } }
    const completed = events.at(-1) as {
      response: { id: string; output: Array<{ id: string }> }
    }

    expect(created.response.id).toBe("resp_created")
    expect((events[1] as { response: { id: string } }).response.id).toBe(
      "resp_created",
    )
    expect((events[3] as { item_id: string }).item_id).toBe(
      reasoningAdded.item.id,
    )
    expect((events[4] as { item_id: string }).item_id).toBe(
      reasoningAdded.item.id,
    )
    expect((events[5] as { item_id: string }).item_id).toBe(
      reasoningAdded.item.id,
    )
    expect((events[7] as { item_id: string }).item_id).toBe(
      messageAdded.item.id,
    )
    expect((events[8] as { item: { id: string } }).item.id).toBe(
      reasoningAdded.item.id,
    )
    expect((events[9] as { item: { id: string } }).item.id).toBe(
      messageAdded.item.id,
    )
    expect(completed.response.id).toBe("resp_created")
    expect(completed.response.output[0]?.id).toBe(reasoningAdded.item.id)
    expect(completed.response.output[1]?.id).toBe(messageAdded.item.id)
  })

  test("rewrites function_call_arguments events for custom_tool_call items", async () => {
    const input = 'text(`line1\nline2`);\ntext("done");'
    const argumentsJson = JSON.stringify({ content: input })
    const fragments = ["", ...(argumentsJson.match(/.{1,5}/gs) ?? [])]
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "ctc_1",
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input: "",
        },
      },
      ...fragments.map((delta, index) => ({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: "ctc_1",
        delta,
        sequence_number: index,
      })),
      {
        type: "response.function_call_arguments.done",
        output_index: 0,
        item_id: "ctc_1",
        arguments: argumentsJson,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "ctc_1",
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input,
        },
      },
      {
        type: "response.completed",
        response: { id: "resp_1", output: [] },
      },
    ])

    expect(
      events.some(
        (event) =>
          event.type === "response.function_call_arguments.delta"
          || event.type === "response.function_call_arguments.done",
      ),
    ).toBe(false)
    const deltas = events.filter(
      (event) => event.type === "response.custom_tool_call_input.delta",
    )
    expect(deltas.map((event) => event.delta).join("")).toBe(input)
    expect(
      events.find(
        (event) => event.type === "response.custom_tool_call_input.done",
      ),
    ).toMatchObject({ item_id: "ctc_1", input })
    expect(
      events.some(
        (event) =>
          event.type === "response.output_item.done"
          && (event.item as { type?: string } | undefined)?.type
            === "custom_tool_call",
      ),
    ).toBe(true)
  })

  test("leaves function_call_arguments events for function_call items untouched", async () => {
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "echo",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: "fc_1",
        delta: '{"text":"hi"}',
      },
      {
        type: "response.function_call_arguments.done",
        output_index: 0,
        item_id: "fc_1",
        arguments: '{"text":"hi"}',
      },
    ])

    expect(events.map((event) => event.type)).toEqual([
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
    ])
  })

  test("completes custom tool input at output_item.done when no done event arrives", async () => {
    const input = 'text("x")'
    const argumentsJson = JSON.stringify({ content: input })
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "ctc_1",
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: "ctc_1",
        delta: argumentsJson,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "ctc_1",
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input,
        },
      },
    ])

    const deltas = events.filter(
      (event) => event.type === "response.custom_tool_call_input.delta",
    )
    expect(deltas.map((event) => event.delta).join("")).toBe(input)
    const doneIndex = events.findIndex(
      (event) => event.type === "response.custom_tool_call_input.done",
    )
    const itemDoneIndex = events.findIndex(
      (event) => event.type === "response.output_item.done",
    )
    expect(doneIndex).toBeGreaterThanOrEqual(0)
    expect(doneIndex).toBeLessThan(itemDoneIndex)
    expect(events[doneIndex]).toMatchObject({ input })
  })
})
