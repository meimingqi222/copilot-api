/**
 * Image upload for Gemini App, after gemini-app2api's image-upload (MIT, see
 * GEMINI-APP2API-LICENSE). A turn refers to images by blob id, so each one is
 * sent first through Google's resumable upload (start, then upload+finalize).
 *
 * Clients resend every image with every turn, so blob ids are kept per
 * connection for 15 minutes, as gemini-app2api does; image bytes are not kept.
 */

import { createHash } from "node:crypto"

import { HTTPError } from "~/lib/error"

import type { GeminiAppImage } from "./prompt"
import { geminiAppUserAgent } from "./transport"
import type { GeminiAppAttachment } from "./wire"

const ORIGIN = "https://push.clients6.google.com"
const BLOB_TTL_MS = 15 * 60_000
const MAX_BLOBS = 1024
const CONCURRENCY = 8

/** Insertion order is recency: the first entry is the least recently used. */
const blobs = new Map<string, { blobId: string; expiresAt: number }>()

function uploadError(status: number, message: string): HTTPError {
  const body = JSON.stringify({ error: { message, type: "upstream_error" } })
  return new HTTPError(message, new Response(body, { status }), body)
}

function failed(response: Response, step: string): HTTPError {
  const { status } = response
  return uploadError(
    status === 401 || status === 403 || status === 429 ? status : 502,
    `Gemini App image upload ${step} failed (HTTP ${status})`,
  )
}

interface UploadOptions {
  /** Blob ids belong to the account that uploaded them. */
  connectionId: string
  token: string
  fetch: typeof globalThis.fetch
  signal?: AbortSignal
}

async function upload(
  image: GeminiAppImage,
  options: UploadOptions,
): Promise<string> {
  const { fetch, signal } = options
  const start = await fetch(`${ORIGIN}/upload/`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.token}`,
      "push-id": "feeds/mcudyrk2a4khkz",
      "x-tenant-id": "bard-storage",
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-content-type": image.mimeType,
      "x-goog-upload-content-length": String(image.data.length),
      "user-agent": geminiAppUserAgent(),
    },
    body: "",
    signal,
  })
  await start.body?.cancel()
  const location = start.headers.get("x-goog-upload-url")
  if (
    !start.ok
    || start.headers.get("x-goog-upload-status")?.toLowerCase() !== "active"
    || !location
  ) {
    throw failed(start, "start")
  }
  // The upload URL carries no token, so it must stay on Google's host.
  const target = new URL(location)
  if (
    target.origin !== ORIGIN
    || !target.pathname.startsWith("/upload/")
    || target.username
    || target.password
  ) {
    throw uploadError(502, "Gemini App image upload went to an unexpected URL")
  }
  const done = await fetch(target, {
    method: "PUT",
    headers: {
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "upload, finalize",
      "x-goog-upload-offset": "0",
      "user-agent": geminiAppUserAgent(),
    },
    body: image.data,
    signal,
  })
  const blobId = await done.text()
  if (
    !done.ok
    || done.headers.get("x-goog-upload-status")?.toLowerCase() !== "final"
    || !blobId
    || /\s/.test(blobId)
  ) {
    throw failed(done, "finalize")
  }
  return blobId
}

async function blobFor(
  image: GeminiAppImage,
  options: UploadOptions,
): Promise<string> {
  const tokenKey = createHash("sha256")
    .update(options.token)
    .digest("hex")
    .slice(0, 16)
  const key = `${options.connectionId}\0${tokenKey}\0${image.mimeType}\0${image.digest}`
  const known = blobs.get(key)
  blobs.delete(key)
  if (known && known.expiresAt > Date.now()) {
    blobs.set(key, known)
    return known.blobId
  }
  const blobId = await upload(image, options)
  blobs.set(key, { blobId, expiresAt: Date.now() + BLOB_TTL_MS })
  while (blobs.size > MAX_BLOBS) blobs.delete(blobs.keys().next().value!)
  return blobId
}

/** Upload `images` (a few at a time) and return them as turn attachments. */
export async function uploadGeminiAppImages(
  images: Array<GeminiAppImage>,
  options: UploadOptions,
): Promise<Array<GeminiAppAttachment>> {
  const attachments: Array<GeminiAppAttachment> = []
  let next = 0
  const worker = async () => {
    while (next < images.length) {
      const index = next++
      const image = images[index]!
      attachments[index] = {
        blobId: await blobFor(image, options),
        mimeType: image.mimeType,
        name: image.name,
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, images.length) }, worker),
  )
  return attachments
}

/** Test hook. */
export function clearGeminiAppBlobs(): void {
  blobs.clear()
}
