import { test } from "bun:test"

const skipLoopback =
  process.env.CI !== "true"
  && process.env.COPILOT_API_TEST_SKIP_LOOPBACK === "1"

/**
 * Use only for tests that must open a real local listening socket.
 * Restricted local sandboxes can opt out explicitly. CI always runs them.
 */
export const loopbackTest = skipLoopback ? test.skip : test

/** Concurrent variant of {@link loopbackTest} for self-contained socket tests. */
export const loopbackConcurrentTest = skipLoopback ? test.skip : test.concurrent
