import { Hono } from "hono"

import { forwardError, LocalPayloadUnsupportedError } from "~/lib/error"
import { getProviderConnection } from "~/lib/provider-connections"
import { findEffectiveCredential } from "~/lib/provider-connections/anonymous-credential"
import { runRedactedCall, withRedactionUpstream } from "~/lib/redaction/context"
import { prepareRequestAdmission } from "~/lib/request-admission"
import { MAX_MEDIA_JSON_BODY_BYTES, readJsonBody } from "~/lib/request-body"
import { recordTraceError } from "~/lib/request-log"
import { recordUsage } from "~/lib/usage"
import {
  createXaiVideoGeneration,
  retrieveXaiVideo,
  type VideoGenerationRequest,
} from "~/services/xai/create-videos"
import {
  lookupVideoTaskOwner,
  rememberVideoTaskOwner,
  type VideoTaskOwner,
} from "~/services/xai/video-affinity"

export const videoRoutes = new Hono()

/** 记录过的任务主人仍可用时优先使用，否则回退到 admission 的 wildcard 选择。 */
function recordedVideoSubject(owner: VideoTaskOwner | undefined) {
  if (!owner) return undefined
  const connection = getProviderConnection(owner.connectionId)
  if (
    !connection
    || !connection.enabled
    || connection.protocol !== "xai-native"
  )
    return undefined
  const credential = findEffectiveCredential(connection, owner.credentialId)
  if (!credential || !credential.enabled) return undefined
  return { connection, credential }
}

videoRoutes.post("/generations", async (c) => {
  try {
    const payload = await readJsonBody<VideoGenerationRequest>(
      c.req.raw,
      MAX_MEDIA_JSON_BODY_BYTES,
    )
    const admission = await prepareRequestAdmission(c, {
      model: payload.model,
      endpoint: "videos",
    })
    if (admission.connection.protocol !== "xai-native") {
      throw new LocalPayloadUnsupportedError(
        `Videos API is not supported by protocol "${admission.connection.protocol}"`,
      )
    }

    const idempotencyKey = c.req.header("x-idempotency-key")
    const result = await runRedactedCall(payload, c, (prepared) =>
      withRedactionUpstream(
        {
          id: admission.connection.id,
          name: admission.connection.name,
          protocol: admission.connection.protocol,
          model: payload.model,
        },
        prepared,
        async () => ({
          accountId: admission.connection.id,
          response: await createXaiVideoGeneration(
            {
              connection: admission.connection,
              credential: admission.credential,
            },
            prepared,
            idempotencyKey,
            c.req.raw.signal,
          ),
        }),
      ),
    )
    const response = result.response
    rememberVideoTaskOwner(response.id, {
      connectionId: admission.connection.id,
      credentialId: admission.credential.id,
    })

    c.set("accountId", admission.connection.id)
    recordUsage({
      c,
      accountId: admission.connection.id,
      model: payload.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    })

    return c.json(response)
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})

videoRoutes.get("/:requestId", async (c) => {
  try {
    const requestId = c.req.param("requestId")
    // We don't know the model from the request_id alone: ask admission for any
    // account that can serve the videos endpoint instead of naming a model
    // (a disabled or non-allowed literal id would deny a legitimate lookup).
    const admission = await prepareRequestAdmission(c, {
      model: "grok-imagine-video",
      endpoint: "videos",
      wildcardModel: true,
    })
    const subject = recordedVideoSubject(lookupVideoTaskOwner(requestId)) ?? {
      connection: admission.connection,
      credential: admission.credential,
    }
    if (subject.connection.protocol !== "xai-native") {
      throw new LocalPayloadUnsupportedError(
        `Videos API is not supported by protocol "${subject.connection.protocol}"`,
      )
    }

    const response = await retrieveXaiVideo(
      subject,
      requestId,
      c.req.raw.signal,
    )

    c.set("accountId", subject.connection.id)

    return c.json(response)
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})
