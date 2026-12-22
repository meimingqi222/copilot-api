import { Hono } from "hono"

import { forwardError } from "~/lib/error"
import { prepareRequestAdmission } from "~/lib/request-admission"
import { runRedactedCall } from "~/lib/redaction/context"
import { readJsonBody } from "~/lib/request-body"
import { recordTraceError } from "~/lib/request-log"
import { recordUsage } from "~/lib/usage"
import { dispatchEmbeddings } from "~/services/dispatch/embeddings"
import type { EmbeddingRequest } from "~/services/protocols/chat/types"

export const embeddingRoutes = new Hono()

embeddingRoutes.post("/", async (c) => {
  try {
    const payload = await readJsonBody<EmbeddingRequest>(c.req.raw)
    const admission = await prepareRequestAdmission(c, {
      model: payload.model,
      endpoint: "embeddings",
    })
    const result = await runRedactedCall(payload, c, (prepared) =>
      dispatchEmbeddings(prepared, admission, c.req.raw.signal, c),
    )

    // Set accountId for logging
    c.set("accountId", result.accountId)

    const usage = result.response.usage
    recordUsage({
      c,
      accountId: result.accountId,
      model: result.response.model,
      promptTokens: usage.prompt_tokens,
      completionTokens: 0,
      totalTokens: usage.total_tokens,
    })

    return c.json(result.response)
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})
