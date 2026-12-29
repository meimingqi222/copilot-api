export type KiroMethod =
  | "social"
  | "idc"
  | "external-idp"
  | "machine-token"
  | "apikey"

export interface KiroStoredCredential {
  access: string
  refresh: string
  /** Milliseconds since epoch; 0 when unknown. */
  expires: number
  method: KiroMethod
  loginProvider: string
  region: string
  profile: string
  clientId: string
  clientSecret: string
  tokenURL: string
  scope: string
  builderID: boolean
  profiles?: Record<string, string>
  source?: "kiro-cli" | "kiro-ide"
  dbKey?: string
  idePath?: string
}

export interface KiroAuthContext {
  token: string
  tokenType: string
  idc: boolean
  profile: string
  region: string
  key?: string
  profiles?: Record<string, string>
  open?: Array<string>
  /** Per-connection IDE machine id; falls back to the host id when absent. */
  machineId?: string
}

export interface KiroNativeSettings {
  path: "output_config" | "reasoning"
  levels: Array<string>
  adaptive: boolean
}

export interface KiroModel {
  id: string
  name: string
  context: number
  output: number
  images: boolean
  native?: KiroNativeSettings
  rate?: number
}

export interface KiroWho {
  profile: string
  email: string
  plan: string
}

export interface KiroFetchOptions {
  signal?: AbortSignal
  proxyUrl?: string
}
