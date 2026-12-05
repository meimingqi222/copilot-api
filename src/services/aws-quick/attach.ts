// Cloud attachment upload for images too large to ride the 64 KB frame,
// ported from magpie-aws-quick lib/attach.mjs (MIT, see
// MAGPIE-AWS-QUICK-LICENSE):
//
//   1. POST {base}upload-attachment?name&contentType&contentLength → attachmentId
//   2. GET  {base}attachment-dlp-status?attachmentId=… until the DLP job ends
//   3. POST {base}qbs-event invokeAgent files/upload/<threadId> → workspace path
//   4. user_message.attachments[] = {type, name, size, mimeType, path,
//      attachmentId, contentSha256}, with no inline data.
import { createHash, randomUUID } from "node:crypto"

import { oauthFetch } from "~/services/oauth/fetch"

const DLP_DONE = new Set(["COMPLETED", "SKIPPED", "NOT_APPLICABLE"])
const DLP_FAIL = new Set(["FAILED", "ERROR"])
const POLL_MS = 1_500
const MAX_POLLS = 40

interface QuickUploadSession {
  token: string
  tenantUrl?: string
  wsHost: string
  outpostId?: string
  proxyUrl?: string
}

function attachBase(session: QuickUploadSession): string {
  const tenant = session.tenantUrl?.trim().replace(/\/+$/, "")
  if (tenant) return `${tenant}/integration/quick-work/`
  const ws = session.wsHost.trim().replace(/\/+$/, "")
  const http =
    /^wss:\/\//i.test(ws) ? `https://${ws.slice(6)}`
    : /^ws:\/\//i.test(ws) ? `http://${ws.slice(5)}`
    : `https://${ws}`
  return `${http}/integration/quick-work/`
}

const parse = (value: unknown): unknown => {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}
const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ?
    (value as Record<string, unknown>)[key]
  : undefined

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/** Upload bytes into a thread's cloud workspace; returns the attachment entry. */
export async function uploadQuickAttachment(options: {
  session: QuickUploadSession
  bytes: Buffer
  mimeType: string
  name: string
  type: "image" | "file"
  threadId: string
  signal?: AbortSignal
}): Promise<Record<string, unknown>> {
  const { session, bytes, signal } = options
  const base = attachBase(session)
  const headers = {
    Authorization: `Bearer ${session.token}`,
    "x-amzn-qs-internal-trace-id": randomUUID(),
  }
  const call = async (url: string, init: RequestInit, what: string) => {
    const response = await oauthFetch(
      url,
      { ...init, headers: { ...headers, ...init.headers } },
      { signal, proxyUrl: session.proxyUrl },
    )
    if (!response.ok)
      throw new Error(`Amazon Quick ${what} failed: HTTP ${response.status}`)
    return (await response.json().catch(() => ({}))) as unknown
  }

  const uploaded = await call(
    `${base}upload-attachment?${new URLSearchParams({
      name: options.name,
      contentType: options.mimeType,
      contentLength: String(bytes.length),
    })}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(bytes),
    },
    "upload",
  )
  const attachmentId = String(
    field(uploaded, "attachmentId") ?? field(uploaded, "attachment_id") ?? "",
  )
  if (!attachmentId) throw new Error("Amazon Quick upload returned no id")

  // Only an explicit ALLOW from the DLP scan lets the file through.
  let cleared = false
  for (let i = 0; i < MAX_POLLS && !cleared; i++) {
    const status = await call(
      `${base}attachment-dlp-status?attachmentId=${encodeURIComponent(attachmentId)}`,
      {},
      "DLP check",
    )
    const job = String(
      field(status, "dlpJobStatus") ?? field(status, "dlp_job_status") ?? "",
    )
    if (DLP_FAIL.has(job)) throw new Error(`Amazon Quick DLP job ${job}`)
    if (DLP_DONE.has(job)) {
      if (field(status, "policyAction") !== "ALLOW")
        throw new Error("Amazon Quick DLP policy did not allow the attachment")
      cleared = true
    } else if (i + 1 < MAX_POLLS) await sleep(POLL_MS, signal)
  }
  if (!cleared) throw new Error("Amazon Quick DLP scan did not finish")

  // outpostId must be a non-empty UUID here, but need not match the socket's.
  const delivered = await call(
    `${base}qbs-event`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventType: "invokeAgent",
        eventBody: {
          invokeAgent: {
            path: `files/upload/${options.threadId}`,
            queryParams: { _method: "POST" },
            body: { attachmentId },
            workingSessionId: randomUUID(),
            outpostId: session.outpostId || randomUUID(),
          },
        },
      }),
    },
    "file delivery",
  )
  let agent = parse(
    field(field(delivered, "eventResponse"), "invokeAgentResponse"),
  )
  agent = parse(field(agent, "api_response") ?? agent)
  const status = field(agent, "status")
  if (status != null && !(Number(status) >= 200 && Number(status) < 300))
    throw new Error(`Amazon Quick file delivery returned ${String(status)}`)
  const body = parse(field(agent, "body"))
  const files = field(body, "files")
  const filePath =
    field(body, "path")
    ?? (Array.isArray(files) ? field(files[0], "path") : undefined)
  if (typeof filePath !== "string" || !filePath)
    throw new Error("Amazon Quick file delivery returned no path")
  return {
    type: options.type,
    name: options.name,
    size: bytes.length,
    mimeType: options.mimeType,
    path: filePath,
    attachmentId,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  }
}
