/**
 * Structural validation for Gemini App image attachments, after
 * gemini-app2api's image-input (MIT, see GEMINI-APP2API-LICENSE).
 *
 * Never decompresses or renders caller bytes. Accepts PNG/JPEG/WebP/GIF, checks
 * dimensions and container structure, rejects animated PNG/WebP, and strips
 * harmless vendor metadata trailing a valid container before upload.
 */

import zlib from "node:zlib"

import { LocalPayloadUnsupportedError } from "~/lib/error"

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_PIXELS = 40_000_000
const MAX_DIMENSION = 32_768
const MAX_GIF_BLOCKS = 16_384
const MAX_GIF_SUBBLOCKS = 262_144
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

let crcTable: Uint32Array | null = null

function jsCrc32(bytes: Buffer): number {
  if (!crcTable) {
    crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
      let next = value
      for (let i = 0; i < 8; i++)
        next = next & 1 ? (next >>> 1) ^ 0xedb88320 : next >>> 1
      return next >>> 0
    })
  }
  let value = 0xffffffff
  for (const byte of bytes)
    value = crcTable[(value ^ byte) & 255]! ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function crc32(bytes: Buffer): number {
  const native = (zlib as { crc32?: (data: Buffer) => number }).crc32
  return typeof native === "function" ? native(bytes) >>> 0 : jsCrc32(bytes)
}

function fail(reason: string): never {
  throw new LocalPayloadUnsupportedError(
    `Gemini App cannot read the image: ${reason}`,
  )
}

function pngDimensions(bytes: Buffer): [number, number, number] {
  if (
    bytes.length < 57
    || !bytes.subarray(0, 8).equals(PNG_MAGIC)
    || bytes.readUInt32BE(8) !== 13
    || bytes.toString("latin1", 12, 16) !== "IHDR"
  )
    fail("invalid PNG bytes")
  let offset = 8
  let ended = false
  let chunks = 0
  let hasData = false
  while (offset + 12 <= bytes.length) {
    if (++chunks > 2048) fail("invalid PNG bytes")
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (!/^[A-Za-z]{4}$/.test(type) || length > bytes.length - offset - 12)
      fail("invalid PNG bytes")
    if (["acTL", "fcTL", "fdAT"].includes(type))
      fail("animated PNG is not supported")
    if (
      (type === "IHDR" && offset !== 8)
      || bytes.readUInt32BE(offset + 8 + length)
        !== crc32(bytes.subarray(offset + 4, offset + 8 + length))
    )
      fail("invalid PNG bytes")
    if (type === "IDAT" && length) hasData = true
    offset += length + 12
    if (type === "IEND") {
      if (length || !hasData) fail("invalid PNG bytes")
      ended = true
      break
    }
  }
  if (!ended) fail("invalid PNG bytes")
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20), offset]
}

/** Skip entropy-coded scan data; returns the next marker offset. */
function jpegScanEnd(bytes: Buffer, start: number): number {
  let offset = start
  let scanBytes = 0
  while (offset < bytes.length) {
    const idx = bytes.indexOf(255, offset)
    if (idx < 0 || idx + 1 >= bytes.length) fail("invalid JPEG bytes")
    scanBytes += idx - offset
    if (bytes[idx + 1] === 0) {
      scanBytes += 2
      offset = idx + 2
      continue
    }
    let next = idx + 1
    while (next < bytes.length && bytes[next] === 255) next++
    if (next >= bytes.length) fail("invalid JPEG bytes")
    const marker = bytes[next]!
    if (marker === 0) fail("invalid JPEG bytes")
    if (marker >= 208 && marker <= 215) {
      offset = next + 1
      continue
    }
    if (!scanBytes) fail("invalid JPEG bytes")
    return next - 1
  }
  fail("invalid JPEG bytes")
}

function jpegDimensions(bytes: Buffer): [number, number, number] {
  if (bytes.length < 12 || bytes[0] !== 255 || bytes[1] !== 216)
    fail("invalid JPEG bytes")
  let offset = 2
  let result: [number, number] | null = null
  let hasScan = false
  let segments = 0
  while (offset + 2 <= bytes.length) {
    if (++segments > 4096) fail("invalid JPEG bytes")
    if (bytes[offset++] !== 255) fail("invalid JPEG bytes")
    while (offset < bytes.length && bytes[offset] === 255) offset++
    if (offset >= bytes.length) fail("invalid JPEG bytes")
    const marker = bytes[offset++]!
    if (marker === 217) {
      if (!result || !hasScan) fail("invalid JPEG bytes")
      return [result[0], result[1], offset]
    }
    if (marker === 0 || marker === 216) fail("invalid JPEG bytes")
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue
    if (offset + 2 > bytes.length) fail("invalid JPEG bytes")
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || length > bytes.length - offset) fail("invalid JPEG bytes")
    if (marker === 218) {
      if (!result || length < 6) fail("invalid JPEG bytes")
      offset = jpegScanEnd(bytes, offset + length)
      hasScan = true
      continue
    }
    if (
      [
        192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
      ].includes(marker)
    ) {
      if (
        result
        || length < 8
        || !bytes[offset + 7]
        || length !== 8 + 3 * bytes[offset + 7]!
      )
        fail("invalid JPEG bytes")
      result = [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
    }
    offset += length
  }
  fail("invalid JPEG bytes")
}

function webpChunkPixels(
  bytes: Buffer,
  kind: string,
  start: number,
  size: number,
): [number, number] | undefined {
  if (kind === "VP8 ") {
    if (
      size >= 10
      && !(bytes[start]! & 1)
      && bytes[start + 3] === 157
      && bytes[start + 4] === 1
      && bytes[start + 5] === 42
    )
      return [
        bytes.readUInt16LE(start + 6) & 16383,
        bytes.readUInt16LE(start + 8) & 16383,
      ]
    fail("invalid WebP bytes")
  }
  if (kind === "VP8L") {
    if (size >= 5 && bytes[start] === 47)
      return [
        1 + bytes[start + 1]! + ((bytes[start + 2]! & 63) << 8),
        1
          + (bytes[start + 2]! >> 6)
          + (bytes[start + 3]! << 2)
          + ((bytes[start + 4]! & 15) << 10),
      ]
    fail("invalid WebP bytes")
  }
  return undefined
}

function webpDimensions(bytes: Buffer): [number, number, number] {
  if (
    bytes.length < 26
    || bytes.toString("latin1", 0, 4) !== "RIFF"
    || bytes.toString("latin1", 8, 12) !== "WEBP"
  )
    fail("invalid WebP bytes")
  const riffEnd = bytes.readUInt32LE(4) + 8
  if (riffEnd < 26 || riffEnd > bytes.length) fail("invalid WebP bytes")
  let offset = 12
  let chunks = 0
  let canvas: [number, number] | undefined
  let pixels: [number, number] | undefined
  while (offset + 8 <= riffEnd) {
    if (++chunks > 2048) fail("invalid WebP bytes")
    const kind = bytes.toString("latin1", offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    if (size > riffEnd - start || start + size + (size & 1) > riffEnd)
      fail("invalid WebP bytes")
    if (kind === "ANIM" || kind === "ANMF")
      fail("animated WebP is not supported")
    if (kind === "VP8X") {
      if (offset !== 12 || size !== 10) fail("invalid WebP bytes")
      if (bytes[start]! & 2) fail("animated WebP is not supported")
      canvas = [
        bytes.readUIntLE(start + 4, 3) + 1,
        bytes.readUIntLE(start + 7, 3) + 1,
      ]
    } else if (kind === "VP8 " || kind === "VP8L") {
      if (pixels || (!canvas && offset !== 12)) fail("invalid WebP bytes")
      pixels = webpChunkPixels(bytes, kind, start, size)
    }
    offset = start + size + (size & 1)
  }
  if (
    offset !== riffEnd
    || !pixels
    || (canvas && (canvas[0] !== pixels[0] || canvas[1] !== pixels[1]))
  )
    fail("invalid WebP bytes")
  return [pixels[0], pixels[1], riffEnd]
}

function gifSubBlocksEnd(
  bytes: Buffer,
  start: number,
  requireNonEmpty: boolean,
): number {
  let offset = start
  let hasData = false
  let subBlocks = 0
  while (offset < bytes.length) {
    if (++subBlocks > MAX_GIF_SUBBLOCKS) fail("invalid GIF bytes")
    const length = bytes[offset++]!
    if (length === 0) {
      if (requireNonEmpty && !hasData) fail("invalid GIF bytes")
      return offset
    }
    if (offset + length > bytes.length) fail("invalid GIF bytes")
    hasData = true
    offset += length
  }
  fail("invalid GIF bytes")
}

function gifDimensions(bytes: Buffer): [number, number, number] {
  if (bytes.length < 26) fail("invalid GIF bytes")
  const header = bytes.toString("latin1", 0, 6)
  if (header !== "GIF87a" && header !== "GIF89a") fail("invalid GIF bytes")
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  const packed = bytes[10]!
  if (!width || !height) fail("invalid GIF bytes")
  let offset = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0)
  if (offset >= bytes.length) fail("invalid GIF bytes")
  let blocks = 0
  let frameCount = 0
  let ended = false
  while (offset < bytes.length) {
    if (++blocks > MAX_GIF_BLOCKS) fail("invalid GIF bytes")
    const introducer = bytes[offset++]!
    if (introducer === 0x3b) {
      if (!frameCount || offset !== bytes.length) fail("invalid GIF bytes")
      ended = true
      break
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) fail("invalid GIF bytes")
      const left = bytes.readUInt16LE(offset)
      const top = bytes.readUInt16LE(offset + 2)
      const imgWidth = bytes.readUInt16LE(offset + 4)
      const imgHeight = bytes.readUInt16LE(offset + 6)
      const imgPacked = bytes[offset + 8]!
      offset += 9
      if (
        !imgWidth
        || !imgHeight
        || left + imgWidth > width
        || top + imgHeight > height
      )
        fail("invalid GIF bytes")
      if (imgPacked & 0x80) offset += 3 * (1 << ((imgPacked & 0x07) + 1))
      if (offset >= bytes.length) fail("invalid GIF bytes")
      const minCodeSize = bytes[offset++]!
      if (minCodeSize < 2 || minCodeSize > 8) fail("invalid GIF bytes")
      offset = gifSubBlocksEnd(bytes, offset, true)
      frameCount++
      continue
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) fail("invalid GIF bytes")
      const label = bytes[offset++]!
      if (label === 0xf9) {
        if (
          offset + 6 > bytes.length
          || bytes[offset] !== 4
          || bytes[offset + 5] !== 0
        )
          fail("invalid GIF bytes")
        offset += 6
        continue
      }
      offset = gifSubBlocksEnd(bytes, offset, false)
      continue
    }
    fail("invalid GIF bytes")
  }
  if (!ended) fail("invalid GIF bytes")
  return [width, height, bytes.length]
}

/**
 * Returns [width, height, canonicalEnd]: bytes after canonicalEnd are harmless
 * vendor metadata trailing a valid container.
 */
function dimensions(bytes: Buffer, mimeType: string): [number, number, number] {
  if (mimeType === "image/png") return pngDimensions(bytes)
  if (mimeType === "image/jpeg") return jpegDimensions(bytes)
  if (mimeType === "image/webp") return webpDimensions(bytes)
  if (mimeType === "image/gif") return gifDimensions(bytes)
  fail(`unsupported image format ${mimeType || "unknown"}`)
}

/** Validate a decoded image and return its canonical bytes and dimensions. */
export function decodeGeminiAppImage(
  data: Buffer,
  mimeType: string,
): { data: Buffer; width: number; height: number } {
  if (!data.length) fail("invalid image bytes")
  if (data.length > MAX_IMAGE_BYTES) fail("images are limited to 20 MB")
  const [width, height, canonicalEnd] = dimensions(data, mimeType)
  if (
    !width
    || !height
    || width > MAX_DIMENSION
    || height > MAX_DIMENSION
    || width * height > MAX_PIXELS
  )
    fail("image dimensions are too large")
  const canonicalData =
    canonicalEnd < data.length ?
      Buffer.from(data.subarray(0, canonicalEnd))
    : data
  return { data: canonicalData, width, height }
}
