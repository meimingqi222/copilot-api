import { Hono } from "hono"

import { forwardError, LocalPayloadUnsupportedError } from "~/lib/error"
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

export const videoRoutes = new Hono()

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
    if (admission.connection.protocol !== "xai-native") {
      throw new LocalPayloadUnsupportedError(
        `Videos API is not supported by protocol "${admission.connection.protocol}"`,
      )
    }

    const response = await retrieveXaiVideo(
      {
        connection: admission.connection,
        credential: admission.credential,
      },
      requestId,
      c.req.raw.signal,
    )

    c.set("accountId", admission.connection.id)

    return c.json(response)
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})
