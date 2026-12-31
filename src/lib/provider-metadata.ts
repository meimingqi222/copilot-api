import { providerMetadata as antigravityMetadata } from "~/lib/provider-descriptors/antigravity"
import { providerMetadata as aistudioMetadata } from "~/lib/provider-descriptors/aistudio"
import { providerMetadata as astudioMetadata } from "~/lib/provider-descriptors/astudio"
import { providerMetadata as awsQuickMetadata } from "~/lib/provider-descriptors/aws-quick"
import { providerMetadata as claudeMetadata } from "~/lib/provider-descriptors/claude"
import { providerMetadata as codeartsMetadata } from "~/lib/provider-descriptors/codearts"
import {
  codebuddyCnMetadata,
  codebuddyMetadata,
} from "~/lib/provider-descriptors/codebuddy"
import { providerMetadata as codebuffMetadata } from "~/lib/provider-descriptors/codebuff"
import { providerMetadata as codexMetadata } from "~/lib/provider-descriptors/codex"
import { providerMetadata as commandCodePlanMetadata } from "~/lib/provider-descriptors/commandcode-plan"
import { providerMetadata as copilotMetadata } from "~/lib/provider-descriptors/copilot"
import { providerMetadata as croliMetadata } from "~/lib/provider-descriptors/croli"
import { providerMetadata as dimagentMetadata } from "~/lib/provider-descriptors/dimagent"
import { providerMetadata as doubaoWorkMetadata } from "~/lib/provider-descriptors/doubao-work"
import { providerMetadata as dumateMetadata } from "~/lib/provider-descriptors/dumate"
import { providerMetadata as factoryMetadata } from "~/lib/provider-descriptors/factory"
import { providerMetadata as fireworksNexusMetadata } from "~/lib/provider-descriptors/fireworks-nexus"
import { providerMetadata as geminiMetadata } from "~/lib/provider-descriptors/gemini"
import { providerMetadata as geminiAppMetadata } from "~/lib/provider-descriptors/gemini-app"
import { providerMetadata as inkstoneMetadata } from "~/lib/provider-descriptors/inkstone"
import { providerMetadata as kimiMetadata } from "~/lib/provider-descriptors/kimi"
import { providerMetadata as kiroMetadata } from "~/lib/provider-descriptors/kiro"
import { providerMetadata as lobsteraiMetadata } from "~/lib/provider-descriptors/lobsterai"
import { providerMetadata as meooMetadata } from "~/lib/provider-descriptors/meoo"
import { providerMetadata as mimoMetadata } from "~/lib/provider-descriptors/mimo-aistudio"
import { providerMetadata as minimaxMetadata } from "~/lib/provider-descriptors/minimax"
import { providerMetadata as ompPassMetadata } from "~/lib/provider-descriptors/omp-pass"
import { providerMetadata as openkodoMetadata } from "~/lib/provider-descriptors/openkodo"
import { providerMetadata as qoderMetadata } from "~/lib/provider-descriptors/qoder"
import { providerMetadata as qoderCnMetadata } from "~/lib/provider-descriptors/qoder-cn"
import { providerMetadata as raccoonMetadata } from "~/lib/provider-descriptors/raccoon"
import { providerMetadata as riverMetadata } from "~/lib/provider-descriptors/river"
import { providerMetadata as stepfunMetadata } from "~/lib/provider-descriptors/stepfun"
import { providerMetadata as traeCnMetadata } from "~/lib/provider-descriptors/trae-cn"
import { providerMetadata as traeGlobalMetadata } from "~/lib/provider-descriptors/trae-global"
import { providerMetadata as windsurfMetadata } from "~/lib/provider-descriptors/windsurf"
import { providerMetadata as wpsLingxiMetadata } from "~/lib/provider-descriptors/wps-lingxi"
import { providerMetadata as xaiMetadata } from "~/lib/provider-descriptors/xai"
import { providerMetadata as zcodeMetadata } from "~/lib/provider-descriptors/zcode"
import { providerMetadata as zedMetadata } from "~/lib/provider-descriptors/zed"
import { createProviderMetadataCatalog } from "~/lib/provider-descriptors/metadata"

/** The only pure metadata assembly list; identity is declared by each contribution. */
export const PROVIDER_METADATA_ENTRIES = [
  copilotMetadata,
  codebuffMetadata,
  windsurfMetadata,
  mimoMetadata,
  codexMetadata,
  claudeMetadata,
  antigravityMetadata,
  kimiMetadata,
  kiroMetadata,
  xaiMetadata,
  codebuddyMetadata,
  codebuddyCnMetadata,
  lobsteraiMetadata,
  minimaxMetadata,
  qoderMetadata,
  qoderCnMetadata,
  factoryMetadata,
  zcodeMetadata,
  commandCodePlanMetadata,
  zedMetadata,
  ompPassMetadata,
  dimagentMetadata,
  geminiMetadata,
  traeCnMetadata,
  traeGlobalMetadata,
  aistudioMetadata,
  astudioMetadata,
  codeartsMetadata,
  doubaoWorkMetadata,
  dumateMetadata,
  inkstoneMetadata,
  meooMetadata,
  raccoonMetadata,
  wpsLingxiMetadata,
  stepfunMetadata,
  awsQuickMetadata,
  croliMetadata,
  geminiAppMetadata,
  openkodoMetadata,
  fireworksNexusMetadata,
  riverMetadata,
] as const

export const PROVIDER_METADATA = createProviderMetadataCatalog(
  PROVIDER_METADATA_ENTRIES,
)
