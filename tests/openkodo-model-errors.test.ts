import { describe, expect, test } from "bun:test"

import { HTTPError, UpstreamModelUnavailableError } from "~/lib/error"
import {
  isOpenKodoConcurrencyLimit,
  isOpenKodoModelUnavailable,
} from "~/services/openkodo/model-errors"

describe("OpenKodo upstream answers", () => {
  test("a missing model is recognized", () => {
    expect(
      isOpenKodoModelUnavailable(
        '{"error":{"code":"model_not_found","message":"Model \\"MiniMax-M3.1-Flash\\" not found"}}',
      ),
    ).toBe(true)
  })

  test("a concurrency limit is recognized", () => {
    expect(
      isOpenKodoConcurrencyLimit(
        '{"error":{"code":"concurrency_limit","message":"This plan\'s concurrency limit is reached"}}',
      ),
    ).toBe(true)
  })

  test("other failures are not mistaken for them", () => {
    // A 404 that is not about the model is still a request problem.
    expect(isOpenKodoModelUnavailable('{"error":{"code":"not_found"}}')).toBe(
      false,
    )
    expect(
      isOpenKodoModelUnavailable('{"error":{"code":"model_not_found"}}'),
    ).toBe(true)
    // A rate limit is a rate limit, not a missing model.
    expect(
      isOpenKodoModelUnavailable('{"error":{"code":"rate_limit_exceeded"}}'),
    ).toBe(false)
    expect(isOpenKodoConcurrencyLimit("")).toBe(false)
    expect(isOpenKodoModelUnavailable("")).toBe(false)
    expect(isOpenKodoModelUnavailable("not json")).toBe(false)
  })
})

describe("OpenKodo failover signal", () => {
  test("a missing model becomes a model-unavailable error the dispatcher rotates on", async () => {
    const { openkodoNativeAdapter } = await import(
      "~/services/protocols/openkodo-native"
    )
    const body =
      '{"error":{"code":"model_not_found","message":"Model \\"x\\" not found"}}'
    const error = new HTTPError(
      "Failed to create chat completions",
      new Response(body, { status: 404 }),
      body,
    )

    // The adapter turns the upstream answer into the signal the dispatcher
    // understands: rotate to another provider.
    const translated = (
      openkodoNativeAdapter as unknown as {
        translateError?: (error: unknown, params: unknown) => unknown
      }
    ).translateError?.(error, {
      wire: "chat",
      target: { upstreamModelId: "MiniMax-M3.1-Flash" },
      connection: { id: "conn-1" },
      credential: { id: "cred-1" },
    })

    expect(translated).toBeInstanceOf(UpstreamModelUnavailableError)
  })
})
