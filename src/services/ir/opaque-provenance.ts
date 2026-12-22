import { createHash } from "node:crypto"

import type { IRSealedReasoning, IRWire } from "./types"

/**
 * Process-local provenance for opaque reasoning signatures and sealed blocks.
 *
 * A client echoes a signature or sealed payload back without its origin. The
 * wire payload cannot carry that provenance, so remember it by content hash
 * while the reply is decoded and recover it when the next request is read.
 * Bounded like the other process-local caches: older entries are evicted once
 * the entry or byte budget is reached, after which the caller falls back to
 * wire-only checks rather than rejecting a valid replay.
 */
interface OpaqueOrigin {
  wire: IRWire
  issuer?: string
}

const MAX_ENTRIES = 4096
const MAX_BYTES = 8 * 1024 * 1024

const origins = new Map<string, { origin: OpaqueOrigin; bytes: number }>()
let retainedBytes = 0

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null"
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonical(entry)).join(",")}]`
  }
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`
}

function hashKey(prefix: string, value: string): string {
  return `${prefix}:${createHash("sha256").update(value).digest("hex")}`
}

function remember(key: string, origin: OpaqueOrigin): void {
  const previous = origins.get(key)
  if (
    previous
    && (previous.origin.wire !== origin.wire
      || (previous.origin.issuer
        && origin.issuer
        && previous.origin.issuer !== origin.issuer))
  ) {
    // The same opaque value attributed to two origins is ambiguous: forget it
    // instead of authorizing one upstream to receive the other's material.
    origins.delete(key)
    retainedBytes -= previous.bytes
    return
  }
  if (previous) {
    const merged: OpaqueOrigin = {
      wire: origin.wire,
      ...((origin.issuer ?? previous.origin.issuer) ?
        { issuer: origin.issuer ?? previous.origin.issuer }
      : {}),
    }
    origins.delete(key)
    retainedBytes -= previous.bytes
    const bytes = key.length * 2 + (merged.issuer?.length ?? 0) * 2 + 64
    origins.set(key, { origin: merged, bytes })
    retainedBytes += bytes
    return
  }
  const bytes = key.length * 2 + (origin.issuer?.length ?? 0) * 2 + 64
  origins.set(key, { origin, bytes })
  retainedBytes += bytes
  while (origins.size > MAX_ENTRIES || retainedBytes > MAX_BYTES) {
    const oldest = origins.entries().next().value
    if (!oldest) break
    origins.delete(oldest[0])
    retainedBytes -= oldest[1].bytes
  }
}

function lookup(key: string): OpaqueOrigin | undefined {
  return origins.get(key)?.origin
}

export function rememberSignatureOrigin(
  signature: string | undefined,
  wire: IRWire,
  issuer?: string,
): void {
  if (!signature || !issuer) return
  remember(hashKey("sig", signature), { wire, issuer })
}

export function lookupSignatureOrigin(
  signature: string | undefined,
): OpaqueOrigin | undefined {
  if (!signature) return undefined
  return lookup(hashKey("sig", signature))
}

function sealedKey(sealed: IRSealedReasoning): string {
  return hashKey("sealed", `${sealed.by}\0${canonical(sealed.payload)}`)
}

export function rememberSealedOrigin(
  sealed: IRSealedReasoning | undefined,
): void {
  if (!sealed || !sealed.issuer) return
  remember(sealedKey(sealed), { wire: sealed.by, issuer: sealed.issuer })
}

function lookupSealedIssuer(sealed: IRSealedReasoning): string | undefined {
  return lookup(sealedKey(sealed))?.issuer
}

/** Recover a sealed block's remembered issuer without mutating it. */
export function withSealedIssuer(sealed: IRSealedReasoning): IRSealedReasoning {
  if (sealed.issuer) return sealed
  const issuer = lookupSealedIssuer(sealed)
  return issuer ? { ...sealed, issuer } : sealed
}

/** True when the target wire and issuer may replay this sealed block. */
export function sealedReplayable(
  sealed: IRSealedReasoning,
  wire: IRSealedReasoning["by"],
  issuer?: string,
): boolean {
  if (sealed.by !== wire) return false
  return !sealed.issuer || !issuer || sealed.issuer === issuer
}

/** True when the target wire and issuer may replay a part signature. */
export function signatureReplayable(
  signature: { by: IRWire; issuer?: string } | undefined,
  wire: IRWire,
  issuer?: string,
): boolean {
  if (!signature || signature.by !== wire) return false
  return !signature.issuer || !issuer || signature.issuer === issuer
}
