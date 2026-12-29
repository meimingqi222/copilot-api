import "hono"

import type { PrincipalBehavior } from "../lib/protected-route-guard"
import type { AuthenticatedActor } from "../lib/request-auth"
import type { User, UserApiKey } from "../lib/users"

declare module "hono" {
  interface ContextVariableMap {
    accountId: string | undefined
    model: string | undefined
    userId: string | undefined
    username: string | undefined
    user: User | undefined
    apiKeyId: string | undefined
    apiKeyName: string | undefined
    apiKey: UserApiKey | undefined
    authActor: AuthenticatedActor | undefined
    guardInitiator: string | undefined
    protectedRouteGuardCapturePreview: boolean | undefined
    protectedRouteGuardPrincipal: string | undefined
    protectedRouteGuardBehavior: PrincipalBehavior | undefined
    protectedRouteGuardRisk: string | undefined
    guardRejected: boolean | undefined
  }
}
