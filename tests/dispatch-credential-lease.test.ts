/**
 * Per-credential in-flight gate (`tryAcquireCredentialLease`).
 *
 * Regression coverage for a gate that never actually bounded a streaming turn:
 * `execute()` returns a `decorateResult` wrapper (`{ credentialId, response,
 * identity }`), so testing `isAsyncIterable(result)` on the wrapper was always
 * false and the lease was released before the first chunk. See
 * `holdLeaseForStream` in ~/services/dispatch/failover.
 */

import { initializeSystemConfig, updateSystemConfig } from "~/lib/system-config"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { ProviderAdmission } from "~/lib/request-admission"

import { PATHS, redirectPathsToDir } from "~/lib/paths"
import {
  __resetProviderConnectionsForTest,
  createConnection,
  getProviderConnection,
} from "~/lib/provider-connections"
import {
  holdLimiterLockForTest,
  resetAdaptiveRateLimiterForTest,
} from "~/lib/rate-limit"
import {
  __resetRouteTargetRoundRobin,
  buildRouteTargets,
  selectRouteTarget,
} from "~/lib/route-target"
import {
  __resetCredentialGatesForTest,
  CredentialConcurrencyLimitError,
  tryAcquireCredentialLease,
  type CredentialLease,
} from "~/services/dispatch/concurrency"
import { executeWithFailover } from "~/services/dispatch/failover"
import { clearSessionAffinityForTest } from "~/lib/routing/session-affinity"
import { state } from "~/lib/state"

import { setTestConnections } from "./helpers/set-connections"

const isolationRoot = PATHS.APP_DIR
let tempAppDir: string

beforeEach(async () => {
  tempAppDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `failover-lease-test-${randomUUID()}-`),
  )
  redirectPathsToDir(tempAppDir)
  resetAdaptiveRateLimiterForTest()
  __resetCredentialGatesForTest()
  initializeSystemConfig({ save: () => {}, onChange: () => {} })
  updateSystemConfig({
    logLevel: "info",
    requestDump: false,
    memoryVerbose: false,
    performanceDetails: true,
    debugMinutes: 15,
    concurrencyQueueLimit: 0,
  })
})

afterEach(async () => {
  initializeSystemConfig({ save: () => {}, onChange: () => {} })
  redirectPathsToDir(isolationRoot)
  __resetProviderConnectionsForTest()
  __resetRouteTargetRoundRobin()
  resetAdaptiveRateLimiterForTest()
  __resetCredentialGatesForTest()
  setTestConnections([])
  await fs.rm(tempAppDir, { recursive: true, force: true }).catch(() => {})
})

async function setupConnection(id: string, priority = 0) {
  return createConnection({
    id,
    name: id,
    protocol: "openai-compatible",
    baseUrl: `https://${id}.example.com/v1`,
    priority,
    credentials: [{ id: `${id}-cred`, value: "sk-test", authMode: "bearer" }],
    models: [
      {
        publicId: "model-x",
        upstreamId: "model-x",
        endpoints: ["chat"],
        enabled: true,
      },
    ],
  })
}

function buildAdmissionFor(modelId: string): ProviderAdmission {
  const targets = buildRouteTargets({
    publicModelId: modelId,
    endpoint: "chat",
  })
  const selected = selectRouteTarget(targets)
  expect(selected).not.toBeNull()
  const conn = getProviderConnection(
    (selected as NonNullable<typeof selected>).connectionId,
  )
  expect(conn).not.toBeNull()
  const connection = conn as NonNullable<typeof conn>
  return {
    target: selected as NonNullable<typeof selected>,
    connection,
    credential: connection.credentials[0],
    initiator: "user",
  }
}

/**
 * How many more leases the gate will grant right now, releasing them again.
 * Used to observe whether a turn is still counted as in flight without
 * hard-coding the cap (which is env-configurable).
 */
function remainingLeases(target: ProviderAdmission["target"]): number {
  const held: Array<CredentialLease> = []
  for (;;) {
    const lease = tryAcquireCredentialLease(target)
    if (!lease) break
    held.push(lease)
  }
  for (const lease of held) lease.release()
  return held.length
}

/** A controllable stream: `push()` feeds it, `finish()` ends it. */
function controllableStream<T>() {
  const queue: Array<T> = []
  let done = false
  let wake: (() => void) | undefined

  const settle = () => {
    const pending = wake
    wake = undefined
    pending?.()
  }

  const stream: AsyncIterable<T> = {
    [Symbol.asyncIterator]: () => ({
      async next(): Promise<IteratorResult<T>> {
        while (queue.length === 0 && !done) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
        if (queue.length > 0) {
          return { value: queue.shift() as T, done: false }
        }
        return { value: undefined as never, done: true }
      },
    }),
  }

  return {
    stream,
    push: (value: T) => {
      queue.push(value)
      settle()
    },
    finish: () => {
      done = true
      settle()
    },
  }
}

async function* failingStream(): AsyncIterable<{ data: string }> {
  yield { data: "chunk-1" }
  throw new Error("upstream died mid-stream")
}

function wrapped(stream: unknown, provider = "openai-compatible") {
  return {
    credentialId: "conn-cred",
    response: stream,
    identity: {
      ownerId: "conn",
      connectionId: "conn",
      credentialId: "conn-cred",
      provider,
    },
  }
}

describe("per-credential lease across a streaming turn", () => {
  test("holds the lease while a wrapped stream is still open", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)
    expect(cap).toBeGreaterThan(1)

    const source = controllableStream<{ data: string }>()
    const result = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      // Exactly what dispatchRequest's execute() returns: a decorateResult
      // wrapper with the stream on `.response`.
      execute: () => Promise.resolve(wrapped(source.stream)),
    })

    // The wrapper shape must be preserved for callers.
    expect(result.identity.provider).toBe("openai-compatible")
    expect(
      typeof (result.response as { [Symbol.asyncIterator]?: unknown })[
        Symbol.asyncIterator
      ],
    ).toBe("function")

    // The gate must still count this turn as in flight.
    expect(remainingLeases(admission.target)).toBe(cap - 1)

    // Consume the stream to completion; the lease releases at the end.
    source.push({ data: "chunk-1" })
    source.finish()
    const seen: Array<{ data: string }> = []
    for await (const event of result.response as AsyncIterable<{
      data: string
    }>) {
      seen.push(event)
    }
    expect(seen).toEqual([{ data: "chunk-1" }])
    expect(remainingLeases(admission.target)).toBe(cap)
  })

  test("releases the lease when a stream errors mid-flight", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)

    const result = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      execute: () => Promise.resolve(wrapped(failingStream())),
    })
    expect(remainingLeases(admission.target)).toBe(cap - 1)

    await expect(
      (async () => {
        for await (const _event of result.response as AsyncIterable<unknown>) {
          // consume until the stream throws
        }
      })(),
    ).rejects.toThrow("upstream died mid-stream")

    // A mid-stream failure must not leak the gate.
    expect(remainingLeases(admission.target)).toBe(cap)
  })

  test("releases the lease immediately for a non-streaming result", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)

    const result = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      execute: () =>
        Promise.resolve(wrapped({ id: "chatcmpl-1", choices: [] })),
    })

    expect(result.response).toEqual({ id: "chatcmpl-1", choices: [] })
    // Nothing held: a completed response frees its slot immediately.
    expect(remainingLeases(admission.target)).toBe(cap)
  })

  test("still holds the lease for a bare async iterable result", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)

    const source = controllableStream<string>()
    const result = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      // An execute() that returns the stream directly (no wrapper).
      execute: () => Promise.resolve(source.stream),
    })

    expect(remainingLeases(admission.target)).toBe(cap - 1)

    source.push("value")
    source.finish()
    const seen: Array<string> = []
    for await (const item of result as unknown as AsyncIterable<string>) {
      seen.push(item)
    }
    expect(seen).toEqual(["value"])
    expect(remainingLeases(admission.target)).toBe(cap)
  })

  test("caps concurrent streaming turns on one credential", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)

    // Open `cap` never-ending streams: each must hold its slot.
    const results: Array<{ response: unknown }> = []
    for (let i = 0; i < cap; i += 1) {
      const source = controllableStream<unknown>()
      const result = await executeWithFailover({
        payload: { model: "model-x" },
        admission,
        routeKind: "chat",
        execute: () => Promise.resolve(wrapped(source.stream)),
      })
      results.push(result)
      // End the source, but do not drain the returned wrapper: the lease is
      // held by the wrapper, so the slot stays occupied until it is consumed.
      source.finish()
    }
    expect(remainingLeases(admission.target)).toBe(0)

    // The next concurrent turn is refused, which is what makes failover
    // rotate to another credential instead of flooding this one.
    expect(tryAcquireCredentialLease(admission.target)).toBeNull()

    // Draining one returned stream frees exactly one slot.
    for await (const _item of results[0].response as AsyncIterable<unknown>) {
      // drain to trigger the lease release
    }
    expect(remainingLeases(admission.target)).toBe(1)
  })

  test("at the cap, failover surfaces a retryable 429 and does not cool the credential", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const cap = remainingLeases(admission.target)

    // Saturate from "other turns" so the gate refuses this one outright.
    const held: Array<CredentialLease> = []
    for (let i = 0; i < cap; i += 1) {
      const lease = tryAcquireCredentialLease(admission.target)
      expect(lease).not.toBeNull()
      held.push(lease as CredentialLease)
    }

    let executed = false
    const error = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      execute: () => {
        executed = true
        return Promise.resolve("unreachable")
      },
    }).then(
      () => null,
      (e: unknown) => e,
    )

    // The turn must never reach the upstream while the gate refuses it.
    expect(executed).toBe(false)
    expect(error).toBeInstanceOf(CredentialConcurrencyLimitError)
    // Retryable 429, not a 500: a saturated credential is transient.
    const httpError = error as CredentialConcurrencyLimitError
    expect(httpError.response.status).toBe(429)
    expect(httpError.response.headers.get("Retry-After")).toBe("1")

    // The credential is healthy, just busy: no cooldown was written.
    const connection = getProviderConnection("conn")
    expect(connection?.credentials[0]?.cooldownUntil).toBeUndefined()
    expect(connection?.credentials[0]?.status).not.toBe("error")

    for (const lease of held) lease.release()
    // Once drained, the same credential serves the next turn again.
    expect(remainingLeases(admission.target)).toBe(cap)
  })

  test("rejects a saturated credential before waiting for its pacing lock", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const held: Array<CredentialLease> = []
    for (;;) {
      const lease = tryAcquireCredentialLease(admission.target)
      if (!lease) break
      held.push(lease)
    }
    const blocked = holdLimiterLockForTest("conn", 100)
    try {
      const error = await executeWithFailover({
        payload: { model: "model-x" },
        admission,
        routeKind: "chat",
        signal: AbortSignal.timeout(25),
        execute: () => Promise.resolve("unreachable"),
      }).then(
        () => null,
        (error: unknown) => error,
      )
      expect(error).toBeInstanceOf(CredentialConcurrencyLimitError)
    } finally {
      for (const lease of held) lease.release()
      await blocked
    }
  })

  test("releases its reserved slot when cancelled during pacing", async () => {
    await setupConnection("conn")
    const admission = buildAdmissionFor("model-x")
    const capacity = remainingLeases(admission.target)
    const blocked = holdLimiterLockForTest("conn", 100)
    try {
      await expect(
        executeWithFailover({
          payload: { model: "model-x" },
          admission,
          routeKind: "chat",
          signal: AbortSignal.timeout(25),
          execute: () => Promise.resolve("unreachable"),
        }),
      ).rejects.toThrow()
      expect(remainingLeases(admission.target)).toBe(capacity)
      expect(
        getProviderConnection("conn")?.credentials[0]?.cooldownUntil,
      ).toBeUndefined()
    } finally {
      await blocked
    }
  })

  test("rotates to another credential at the cap without cooling the saturated one", async () => {
    await setupConnection("conn")
    await setupConnection("acc", 5)
    const admission = buildAdmissionFor("model-x")
    expect(admission.connection.id).toBe("conn")
    const cap = remainingLeases(admission.target)

    const held: Array<CredentialLease> = []
    for (let i = 0; i < cap; i += 1) {
      const lease = tryAcquireCredentialLease(admission.target)
      held.push(lease as CredentialLease)
    }

    const executed: Array<string> = []
    const result = await executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      execute: (_adapter, target) => {
        executed.push(target.connectionId)
        if (target.connectionId === "conn") {
          throw new Error("saturated connection must not execute")
        }
        return Promise.resolve("from-acc")
      },
    })

    expect(result).toBe("from-acc")
    expect(executed).toEqual(["acc"])
    // Local saturation is not an upstream failure: the rejected credential is
    // left untouched so its other clients keep routing to it.
    const connection = getProviderConnection("conn")
    expect(connection?.credentials[0]?.cooldownUntil).toBeUndefined()

    for (const lease of held) lease.release()
  })

  test("a local concurrency refusal serves elsewhere but keeps the session on its cached account", async () => {
    const saved = { ...state.routing }
    state.routing.sessionAffinity = true
    state.routing.affinity = "session"
    try {
      // One tier, so a binding to either account is honoured.
      await setupConnection("conn")
      await setupConnection("acc")
      const targets = () =>
        buildRouteTargets({ publicModelId: "model-x", endpoint: "chat" })
      const bound = selectRouteTarget(targets(), { sessionId: "conv-1" })
      if (!bound) throw new Error("no route target")
      const connection = getProviderConnection(bound.connectionId)
      if (!connection) throw new Error("no connection")

      const result = await executeWithFailover({
        payload: { model: "model-x" },
        admission: {
          target: bound,
          connection,
          credential: connection.credentials[0],
          initiator: "user",
          sessionId: "conv-1",
        },
        routeKind: "chat",
        execute: (_adapter, target) => {
          // An adapter's own per-account cap (Windsurf's) rejects inside execute.
          if (target.connectionId === bound.connectionId)
            throw new CredentialConcurrencyLimitError(bound.connectionId)
          return Promise.resolve(target.connectionId)
        },
      })

      expect(result).not.toBe(bound.connectionId)
      for (let i = 0; i < 3; i += 1)
        expect(
          selectRouteTarget(targets(), { sessionId: "conv-1" })?.connectionId,
        ).toBe(bound.connectionId)
    } finally {
      Object.assign(state.routing, saved)
      clearSessionAffinityForTest()
    }
  })
})

test("HTTP waits across saturated candidates and holds its granted lease until stream completion", async () => {
  updateSystemConfig({
    logLevel: "info",
    requestDump: false,
    memoryVerbose: false,
    performanceDetails: true,
    debugMinutes: 15,
    concurrencyQueueLimit: 5,
  })
  await setupConnection("queue-a", 10)
  await setupConnection("queue-b", 0)
  const admission = buildAdmissionFor("model-x")
  const targets = buildRouteTargets({
    publicModelId: "model-x",
    endpoint: "chat",
  })
  const held = targets.map((target) => {
    const leases: CredentialLease[] = []
    for (;;) {
      const lease = tryAcquireCredentialLease(target)
      if (!lease) return { target, leases }
      leases.push(lease)
    }
  })
  const source = controllableStream<string>()
  const called: string[] = []
  const waiting = executeWithFailover({
    payload: { model: "model-x" },
    admission,
    routeKind: "chat",
    execute: (_adapter, target) => {
      called.push(target.connectionId)
      return Promise.resolve(wrapped(source.stream))
    },
  })
  await Bun.sleep(10)
  expect(called).toEqual([])
  const lane = held.find(
    (entry) => entry.target.connectionId === admission.connection.id,
  )!
  lane.leases.pop()!.release()
  const result = await waiting
  expect(called).toEqual([admission.connection.id])
  expect(tryAcquireCredentialLease(lane.target)).toBeNull()
  source.finish()
  for await (const _item of result.response as AsyncIterable<string>) {
    /* drain */
  }
  expect(remainingLeases(lane.target)).toBe(1)
  for (const entry of held) for (const lease of entry.leases) lease.release()
})

test("cancellation while HTTP is queued sends nothing and does not cool a healthy credential", async () => {
  updateSystemConfig({
    logLevel: "info",
    requestDump: false,
    memoryVerbose: false,
    performanceDetails: true,
    debugMinutes: 15,
    concurrencyQueueLimit: 5,
  })
  await setupConnection("queue-cancel")
  const admission = buildAdmissionFor("model-x")
  const held: CredentialLease[] = []
  for (;;) {
    const lease = tryAcquireCredentialLease(admission.target)
    if (!lease) break
    held.push(lease)
  }
  let called = false
  const signal = AbortSignal.timeout(10)
  await expect(
    executeWithFailover({
      payload: { model: "model-x" },
      admission,
      routeKind: "chat",
      signal,
      execute: () => {
        called = true
        return Promise.resolve("unexpected")
      },
    }),
  ).rejects.toMatchObject({ name: "TimeoutError" })
  expect(called).toBe(false)
  expect(
    getProviderConnection(admission.connection.id)?.credentials[0]
      .cooldownUntil,
  ).toBeUndefined()
  for (const lease of held) lease.release()
  expect(remainingLeases(admission.target)).toBe(held.length)
})
