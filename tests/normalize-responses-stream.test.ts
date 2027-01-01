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
  // Terminal offsets change when reasoning disappears. A reused item ID must
  // never move a different tool's arguments onto the call the client executed.
  test.each(["completed", "incomplete"])(
    "keeps parallel calls paired across compacted and reindexed %s snapshots",
    async (status) => {
      const thought = { type: "reasoning", id: "rs", summary: [] }
      const a = {
        type: "function_call",
        id: "fa",
        call_id: "a",
        name: "read",
        arguments: '{"path":"a"}',
      }
      const b = { ...a, id: "fb", call_id: "b", arguments: '{"path":"b"}' }
      const drift = { ...a, call_id: "new-a" }
      const renamed = { ...drift, id: "new-fa" }
      const run = async (done: typeof a, output: unknown[]) => {
        const packets = await collect([
          { type: "response.output_item.done", output_index: 0, item: thought },
          { type: "response.output_item.added", output_index: 1, item: a },
          { type: "response.output_item.done", output_index: 1, item: done },
          { type: "response.output_item.done", output_index: 3, item: b },
          { type: "response." + status, response: { id: "r", output } },
        ])
        return (packets.at(-1)?.response as { output: unknown[] }).output
      }
      expect(await run(drift, [drift, b])).toEqual([thought, a, b])
      expect(await run(renamed, [renamed, b])).toEqual([thought, a, b])
      expect(await run(a, [thought, { ...b, id: a.id }])).toEqual([
        thought,
        a,
        b,
      ])
      expect(
        await run(a, [thought, { ...b, id: a.id }, { ...a, id: b.id }]),
      ).toEqual([thought, b, a])
      // A known call wins even if a previous done used it as an alias.
      expect(await run({ ...a, call_id: b.call_id }, [b])).toEqual([
        thought,
        a,
        b,
      ])
    },
  )

  test("keeps the announced call id when a done event omits it", async () => {
    const item = {
      id: "f",
      type: "function_call",
      name: "read",
      arguments: "{}",
    }
    const packets = await collect([
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { ...item, call_id: "a" },
      },
      { type: "response.output_item.done", output_index: 2, item },
      { type: "response.completed", response: { id: "r", output: [] } },
    ])
    expect(packets[1]?.item).toMatchObject({ call_id: "a" })
    expect(packets[2]?.response).toEqual({
      id: "r",
      output: [{ ...item, call_id: "a" }],
    })
  })

  test("observers see the emitted custom tool events including synthesized done", async () => {
    const item = {
      type: "custom_tool_call",
      id: "ct",
      name: "edit",
      call_id: "a",
    }
    async function* source() {
      for (const packet of [
        { type: "response.output_item.added", item },
        {
          type: "response.function_call_arguments.delta",
          delta: '{"content":"abc"}',
        },
        { type: "response.output_item.done", item: { ...item, input: "abc" } },
      ])
        yield { data: JSON.stringify({ ...packet, output_index: 0 }) }
    }
    const watched: unknown[] = []
    const sent: unknown[] = []
    const normalized = normalizeResponsesStreamIds(source())
    for await (const event of normalizeResponsesStreamIds(
      normalized,
      (packet) => watched.push(packet),
    ))
      sent.push(JSON.parse(event.data!))
    expect(watched).toEqual(sent)
    expect(watched).toHaveLength(4)
  })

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

  // A tool can acquire another item ID in the terminal snapshot. Its call_id
  // still identifies the same execution. Keep the earlier identity and parallel tail.
  test("reconciles renamed tools and empty reasoning snapshots", async () => {
    const thought = {
      type: "reasoning",
      id: "rs",
      content: [{ type: "reasoning_text", text: "earlier" }],
    }
    const call = {
      type: "function_call",
      id: "fc",
      call_id: "c",
      arguments: "{}",
    }
    const other = { ...call, id: "fc2", call_id: "c2" }
    const events = await collect([
      ...[thought, call, other].map((item, output_index) => ({
        type: "response.output_item.done",
        item,
        output_index,
      })),
      {
        type: "response.completed",
        response: {
          id: "r",
          output: [
            { ...thought, content: [] },
            { ...call, id: "new" },
          ],
        },
      },
    ])
    expect(events.at(-1)?.response).toEqual({
      id: "r",
      output: [thought, call, other],
    })
  })

  // The terminal frame kept the drifted call_id after the done event was
  // anchored to the added one. Finishing on the raw terminal identity appends
  // the call twice — merged twin plus raw twin rewritten back onto the same
  // id — so terminal items resolve against the anchored slot identity first.
  test("collapses a terminal that keeps a renamed call_id into one item", async () => {
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "search",
          arguments: "",
        },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_2",
          name: "search",
          arguments: '{"q":1}',
        },
      },
      {
        type: "response.completed",
        response: {
          id: "r",
          output: [
            {
              type: "function_call",
              id: "fc_1",
              call_id: "call_2",
              name: "search",
              arguments: '{"q":1}',
            },
          ],
        },
      },
    ])
    const completed = events.at(-1)?.response as { output?: unknown[] }
    expect(completed.output).toEqual([
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "search",
        arguments: '{"q":1}',
      },
    ])
  })

  test("collapses a terminal that renamed an item id back onto it", async () => {
    const events = await collect([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "search",
          arguments: "",
        },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "search",
          arguments: '{"q":1}',
        },
      },
      {
        type: "response.completed",
        response: {
          id: "r",
          output: [
            {
              type: "function_call",
              id: "fc_9",
              call_id: "call_1",
              name: "search",
              arguments: '{"q":1}',
            },
          ],
        },
      },
    ])
    const completed = events.at(-1)?.response as { output?: unknown[] }
    expect(completed.output).toEqual([
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "search",
        arguments: '{"q":1}',
      },
    ])
  })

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
