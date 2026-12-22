/**
 * Embeddings 调度器。
 *
 * 与大模型端点共用 failover：任一实现 `createEmbeddings` 的 connection 都可
 * 服务该请求，协议不支持时抛 `LocalPayloadUnsupportedError` 让候选池换下一个。
 */

import type { Context } from "hono"

import type { RequestAdmission } from "~/lib/request-admission"
import type {
  EmbeddingRequest,
  EmbeddingResponse,
} from "~/services/protocols/chat/types"

import { LocalPayloadUnsupportedError } from "~/lib/error"
import { connectionProvider } from "~/lib/provider-connections"
import { executeWithFailover } from "~/services/dispatch/failover"
import { resolveDispatchModel } from "~/services/dispatch/shared"

interface EmbeddingsDispatchIdentity {
  ownerId: string
  connectionId: string
  credentialId: string
  provider: string
}

interface EmbeddingsDispatchResult {
  accountId: string
  response: EmbeddingResponse
  identity: EmbeddingsDispatchIdentity
}

export async function dispatchEmbeddings(
  payload: EmbeddingRequest,
  admission: RequestAdmission,
  signal?: AbortSignal,
  c?: Context,
): Promise<EmbeddingsDispatchResult> {
  return executeWithFailover({
    payload,
    admission,
    signal,
    routeKind: "embeddings",
    logPrefix: "[dispatch/embeddings]",
    c,
    execute: async (adapter, target, current) => {
      if (!adapter?.createEmbeddings) {
        throw new LocalPayloadUnsupportedError(
          `Protocol "${target.protocol}" does not support embeddings`,
        )
      }
      const result = await adapter.createEmbeddings({
        target,
        connection: current.connection,
        credential: current.credential,
        payload: {
          ...payload,
          model: resolveDispatchModel(target, adapter),
        },
        signal,
      })
      return {
        accountId: current.connection.id,
        response: result.response,
        identity: {
          ownerId: current.connection.id,
          connectionId: current.target.connectionId,
          credentialId: current.target.credentialId,
          provider: connectionProvider(current.connection),
        },
      } satisfies EmbeddingsDispatchResult
    },
  })
}
