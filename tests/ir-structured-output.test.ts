import { expect, test } from "bun:test"
import { planTranslation } from "~/services/ir"
import {
  decodeMessagesRequest,
  decodeChatRequest,
  encodeChatRequest,
} from "~/services/ir/codecs/messages-chat/request"
import {
  decodeResponsesRequest,
  encodeResponsesRequest,
} from "~/services/ir/codecs/responses/request"
import {
  decodeGeminiRequest,
  encodeGeminiRequest,
} from "~/services/ir/codecs/gemini/request"

const schema = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
}
const messages = () =>
  decodeMessagesRequest({
    model: "test",
    max_tokens: 100,
    messages: [{ role: "user", content: "Give a person" }],
    output_config: { format: { type: "json_schema", schema } },
  })
const chat = () =>
  decodeChatRequest({
    model: "test",
    messages: [{ role: "user", content: "Give a person" }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "person",
        description: "A person",
        strict: true,
        schema,
      },
    },
  })

test("Messages schema becomes a named flat Responses format", () => {
  expect(encodeResponsesRequest(messages()).text?.format).toEqual({
    type: "json_schema",
    name: "response",
    schema,
  })
})

test("Chat schema metadata survives native Responses encoding and decoding", () => {
  const response = encodeResponsesRequest(chat())
  expect(response.text?.format).toEqual({
    type: "json_schema",
    name: "person",
    description: "A person",
    strict: true,
    schema,
  })
  expect(
    encodeChatRequest(decodeResponsesRequest(response)).response_format,
  ).toEqual(encodeChatRequest(chat()).response_format)
})

test("Gemini carries schemas as responseMimeType plus responseSchema", () => {
  for (const request of [messages(), chat()]) {
    expect(planTranslation(request, { wire: "gemini" }).accepted).toBe(true)
    const encoded = encodeGeminiRequest(request)
    expect(encoded.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      responseSchema: schema,
    })
  }
  const decoded = decodeGeminiRequest({
    contents: [{ role: "user", parts: [{ text: "Give a person" }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
    },
  })
  expect(decoded.generation?.textFormat).toEqual({
    type: "json_schema",
    jsonSchema: schema,
  })
})

test("JSON object mode is rejected by wires that cannot carry it", () => {
  const request = decodeChatRequest({
    model: "test",
    messages: [{ role: "user", content: "JSON please" }],
    response_format: { type: "json_object" },
  })
  expect(planTranslation(request, { wire: "messages" }).accepted).toBe(false)
  expect(planTranslation(request, { wire: "gemini" }).accepted).toBe(true)
  expect(planTranslation(request, { wire: "responses" }).accepted).toBe(true)
  const gemini = encodeGeminiRequest(request)
  expect(gemini.generationConfig?.responseMimeType).toBe("application/json")
  expect(gemini.generationConfig?.responseSchema).toBeUndefined()
  expect(
    decodeGeminiRequest({
      contents: [{ role: "user", parts: [{ text: "JSON please" }] }],
      generationConfig: { responseMimeType: "application/json" },
    }).generation?.textFormat,
  ).toEqual({ type: "json_object" })
})

test("text output and schema-capable targets remain available", () => {
  for (const wire of ["messages", "responses", "chat", "gemini"] as const)
    expect(planTranslation(messages(), { wire }).accepted).toBe(true)
  expect(
    planTranslation(
      { ...messages(), generation: { textFormat: { type: "text" } } },
      { wire: "gemini" },
    ).accepted,
  ).toBe(true)
})
