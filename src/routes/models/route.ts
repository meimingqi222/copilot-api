import { Hono } from "hono"

import { forwardError } from "~/lib/error"
import { getPublicModelData } from "~/lib/model-catalog"
import { recordTraceError } from "~/lib/request-log"
import { state } from "~/lib/state"
import { publicRoutingGroupModels } from "~/lib/routing-groups/catalog"
import { isApiKeyAllowedModel, type User, type UserApiKey } from "~/lib/users"
import {
  getModelsCatalogForOwner,
  refreshModelsForAllAccounts,
} from "~/lib/utils"
import { buildCodexClientModelsResponse } from "~/services/codex/client-models"
import {
  buildGrokShellModelsResponse,
  isGrokShellUserAgent,
} from "~/services/xai/grok-models"

export const modelRoutes = new Hono()

modelRoutes.on("GET", ["/", "/:model{.+}"], async (c) => {
  try {
    if (!state.models) {
      await refreshModelsForAllAccounts()
    }

    const user = c.get("user") as User | undefined
    const apiKey = c.get("apiKey") as UserApiKey | undefined
    const ownerCatalog = getModelsCatalogForOwner(user?.id)
    const catalog = new Map(
      [
        ...(ownerCatalog?.data ?? []),
        ...(await publicRoutingGroupModels(user?.id)),
      ].map((model) => [model.id, model]),
    )
    const filtered = [...catalog.values()].filter(
      (model) => !user || isApiKeyAllowedModel(user, apiKey, model.id),
    )

    const modelId = c.req.param("model")
    if (modelId !== undefined) {
      const model = filtered.find((entry) => entry.id === modelId)
      if (!model) {
        return c.json(
          {
            error: {
              message: `Model '${modelId}' does not exist or you do not have access to it.`,
              type: "invalid_request_error",
              param: "model",
              code: "model_not_found",
            },
          },
          404,
        )
      }
      return c.json(getPublicModelData(model))
    }

    const clientVersion = c.req.query("client_version")
    if (clientVersion !== undefined) {
      return c.json(buildCodexClientModelsResponse(filtered, clientVersion))
    }

    // Grok Shell / Grok Build clients expect a dedicated model catalog shape
    // (api_backend, supported_in_api, reasoning_efforts). Mirrors CPA
    // handleGrokModels / grokbuild.BuildResponse.
    if (isGrokShellUserAgent(c.req.header("User-Agent"))) {
      return c.json(buildGrokShellModelsResponse(filtered))
    }

    const models = filtered.map((model) => getPublicModelData(model))

    return c.json({
      object: "list",
      data: models,
      has_more: false,
    })
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})
