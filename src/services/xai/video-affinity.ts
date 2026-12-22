/**
 * xAI 视频任务与创建账号的亲和性映射。
 *
 * `GET /videos/{request_id}` 必须由创建该任务的同一 xAI 账号/凭证查询，
 * 否则会换到别的账号得到 404。创建成功后记住 request_id 的原主人；进程内
 * 有界保存（24 小时），记录不存在或被清理时调用方回退到普通 wildcard 选路。
 */

import { createHash } from "node:crypto"

export interface VideoTaskOwner {
  connectionId: string
  credentialId: string
}

interface Entry {
  owner: VideoTaskOwner
  expiresAt: number
  bytes: number
}

const MAX_ENTRIES = 4096
const MAX_BYTES = 2 * 1024 * 1024
const TTL_MS = 24 * 60 * 60 * 1000

const tasks = new Map<string, Entry>()
let retainedBytes = 0

function keyFor(requestId: string): string {
  return createHash("sha256").update(requestId).digest("hex")
}

export function rememberVideoTaskOwner(
  requestId: string,
  owner: VideoTaskOwner,
  now = Date.now(),
): void {
  if (!requestId) return
  const key = keyFor(requestId)
  const previous = tasks.get(key)
  if (previous) {
    retainedBytes -= previous.bytes
    tasks.delete(key)
  }
  const bytes =
    Buffer.byteLength(key)
    + Buffer.byteLength(owner.connectionId)
    + Buffer.byteLength(owner.credentialId)
    + 64
  if (bytes > MAX_BYTES) return
  tasks.set(key, { owner, expiresAt: now + TTL_MS, bytes })
  retainedBytes += bytes
  while (tasks.size > MAX_ENTRIES || retainedBytes > MAX_BYTES) {
    const oldest = tasks.entries().next().value
    if (!oldest) break
    tasks.delete(oldest[0])
    retainedBytes -= oldest[1].bytes
  }
}

export function lookupVideoTaskOwner(
  requestId: string,
  now = Date.now(),
): VideoTaskOwner | undefined {
  if (!requestId) return undefined
  const key = keyFor(requestId)
  const entry = tasks.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    tasks.delete(key)
    retainedBytes -= entry.bytes
    return undefined
  }
  return entry.owner
}

export function __resetVideoTaskAffinityForTest(): void {
  tasks.clear()
  retainedBytes = 0
}
