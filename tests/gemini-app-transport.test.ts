import {
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test"
import { EventEmitter } from "node:events"
import http2 from "node:http2"

import {
  fetchGeminiAppUsage,
  openGeminiAppTurn,
} from "~/services/gemini-app/transport"

const input = { token: "fake", body: Buffer.alloc(0) }
const advance = (ms: number) => jest.advanceTimersByTime(ms)

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  mock.restore()
  jest.useRealTimers()
})

function upstream() {
  const stream = Object.assign(new EventEmitter(), {
    close: mock(() => {}),
    end(this: EventEmitter) {
      this.emit("response", { ":status": 200 })
    },
  })
  const client = Object.assign(new EventEmitter(), {
    request: () => stream,
    close: mock(() => {}),
  })
  spyOn(http2, "connect").mockReturnValue(
    client as unknown as http2.ClientHttp2Session,
  )
  return { stream, client, send: (data: Buffer) => stream.emit("data", data) }
}

// Extension 1003 → client → model → display → text. Short fixtures only.
function snapshot(text: string, completed = false, padded = false) {
  const n = Buffer.byteLength(text)
  const body = Buffer.concat([
    Buffer.from([0xda, 0x3e, n + 10, 10, n + 8, 10, n + 4, 18, n + 2, 10, n]),
    Buffer.from(text),
    Buffer.from([72, Number(completed)]),
  ])
  const bytes = Buffer.alloc(padded ? 1024 * 1024 : body.length + 5)
  bytes.writeUInt32BE(bytes.length - 5, 1)
  body.copy(bytes, 5)
  if (padded) {
    // An ignored length-delimited field pads the gRPC packet to exactly 1 MiB.
    const size = bytes.length - body.length - 9
    bytes.set(
      [18, (size & 127) | 128, ((size >> 7) & 127) | 128, size >> 14],
      body.length + 5,
    )
  }
  return bytes
}

const timedOut = (phase: string) => ({
  message: `Gemini App ${phase} timed out`,
  response: { status: 504 },
})

test("initial deadline covers a partial first frame", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn(input).next()
  send(Buffer.alloc(4))
  advance(60_000)
  await expect(pending).rejects.toMatchObject(timedOut("initial"))
})

test("empty frames start generation but cannot keep it alive", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn(input).next()
  send(Buffer.alloc(5))
  advance(179_999)
  send(Buffer.alloc(5))
  advance(1)
  await expect(pending).rejects.toMatchObject(timedOut("generation"))
})

test("only growing text resets progress, even with a paused consumer", async () => {
  const { stream, client, send } = upstream()
  const turn = openGeminiAppTurn(input)
  const first = turn.next()
  send(snapshot("a"))
  expect((await first).value.text).toBe("a")
  advance(14_000)
  send(snapshot("ab"))
  advance(14_999)
  send(snapshot("ab"))
  expect(stream.close).not.toHaveBeenCalled()
  advance(1)
  expect(stream.close).toHaveBeenCalledWith(http2.constants.NGHTTP2_CANCEL)
  expect(client.close).toHaveBeenCalledTimes(1)
  await expect(turn.next()).rejects.toMatchObject(timedOut("text"))
})

test("tool stall applies after the closing fence", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn(input).next()
  const text = '```tool_call\n{"name":"read","arguments":{}}'
  send(snapshot(text))
  advance(7_000)
  send(snapshot(`${text}\n\x60\x60\x60`))
  advance(6_000)
  await expect(pending).rejects.toMatchObject(timedOut("tool"))
})

test("duplicate completion does not replace clean end", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn(input).next()
  send(snapshot("done", true))
  advance(1_999)
  send(snapshot("done", true))
  advance(1)
  await expect(pending).rejects.toMatchObject(timedOut("completion"))
})

test("longer unfinished text supersedes completion; duplicates and metadata do not renew progress", async () => {
  const { send, stream } = upstream()
  const turn = openGeminiAppTurn(input)
  const first = turn.next()
  send(snapshot("a", true))
  await first
  advance(1_999)
  send(snapshot("ab"))
  advance(14_999)
  expect(stream.close).not.toHaveBeenCalled()
  send(snapshot("ab"))
  // Extension 1003 with an empty client message (no text or completion).
  send(Buffer.from([0, 0, 0, 0, 5, 0xda, 0x3e, 2, 10, 0]))
  advance(1)
  await expect(turn.next()).rejects.toMatchObject(timedOut("text"))
})

test("late status after completion still fails the turn", async () => {
  const { send, stream } = upstream()
  const turn = openGeminiAppTurn(input)
  const first = turn.next()
  send(snapshot("done", true))
  expect((await first).value.completed).toBe(true)
  advance(1_999)
  stream.emit("trailers", { "grpc-status": "8" })
  stream.emit("end")
  await expect(turn.next()).rejects.toMatchObject({ response: { status: 429 } })
})

test("total deadline survives progress", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn({ ...input, timeoutMs: 20_000 }).next()
  advance(10_000)
  send(snapshot("a"))
  advance(10_000)
  await expect(pending).rejects.toMatchObject(timedOut("total"))
})

test("abort discards the backlog and immediately closes the session", async () => {
  const { send, client } = upstream()
  const controller = new AbortController()
  const turn = openGeminiAppTurn({ ...input, signal: controller.signal })
  const first = turn.next()
  send(Buffer.concat([snapshot("a"), snapshot("ab")]))
  await first
  controller.abort(new Error("cancelled"))
  expect(client.close).toHaveBeenCalledTimes(1)
  await expect(turn.next()).rejects.toThrow("cancelled")
})

test("unrecognised messages count against the frame budget", async () => {
  const { send, stream } = upstream()
  const pending = openGeminiAppTurn(input).next()
  send(Buffer.alloc(4096 * 5))
  expect(stream.close).not.toHaveBeenCalled()
  send(Buffer.alloc(5))
  await expect(pending).rejects.toThrow("frame count limit")
})

test("split headers and UTF-8 bodies survive bytewise delivery", async () => {
  const { send, stream } = upstream()
  const turn = openGeminiAppTurn(input)
  const first = turn.next()
  for (const byte of snapshot("你好")) send(Buffer.from([byte]))
  send(Buffer.concat([Buffer.alloc(5), snapshot("你好！", true)]))
  stream.emit("end")
  expect((await first).value.text).toBe("你好")
  expect((await turn.next()).value.text).toBe("你好！")
  expect((await turn.next()).done).toBe(true)
})

test("rejects oversized frames before protobuf decoding", async () => {
  const { send } = upstream()
  const pending = openGeminiAppTurn(input).next()
  const header = Buffer.alloc(5)
  header.writeUInt32BE(1024 * 1024 + 1, 1)
  send(header)
  await expect(pending).rejects.toThrow("frame too large")
})

test("queue includes partial packets and limits slow readers", async () => {
  const { send, stream } = upstream()
  const pending = openGeminiAppTurn(input).next()
  const packet = snapshot("x", false, true)
  for (let i = 0; i < 8; i++) send(packet)
  expect(stream.close).not.toHaveBeenCalled()
  send(Buffer.alloc(1))
  await expect(pending).rejects.toThrow("queue limit")
})

test("dequeue releases backlog bytes but not lifetime wire bytes", async () => {
  const { send, stream } = upstream()
  const turn = openGeminiAppTurn(input)
  const packet = snapshot("x", false, true)
  for (let i = 0; i < 256; i++) {
    const pending = turn.next()
    send(packet)
    await pending
  }
  expect(stream.close).not.toHaveBeenCalled()
  send(Buffer.alloc(1))
  await expect(turn.next()).rejects.toThrow("wire byte limit")
})

test("usage does not require a completion marker", async () => {
  const { send, stream } = upstream()
  const rows = fetchGeminiAppUsage(input)
  send(Buffer.alloc(5))
  stream.emit("end")
  expect(await rows).toEqual([])
})
