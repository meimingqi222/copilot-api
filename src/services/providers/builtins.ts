import { isProviderId, type ProviderId } from "~/lib/provider-config"
import type { ProviderModule } from "~/services/providers/module"
import { getCopilotModule } from "~/services/providers/modules/copilot"
import { getCodebuffModule } from "~/services/providers/modules/codebuff"
import { getWindsurfModule } from "~/services/providers/modules/windsurf"
import { getMimoModule } from "~/services/providers/modules/mimo-aistudio"
import { getCodexModule } from "~/services/providers/modules/codex"
import { getClaudeModule } from "~/services/providers/modules/claude"
import { getAntigravityModule } from "~/services/providers/modules/antigravity"
import { getKimiModule } from "~/services/providers/modules/kimi"
import { getKiroModule } from "~/services/providers/modules/kiro"
import { getXaiModule } from "~/services/providers/modules/xai"
import { getCodebuddyModule } from "~/services/providers/modules/codebuddy"
import { getCodebuddyCnModule } from "~/services/providers/modules/codebuddy-cn"
import { getLobsteraiModule } from "~/services/providers/modules/lobsterai"
import { getMinimaxModule } from "~/services/providers/modules/minimax"
import {
  getQoderModule,
  getQoderCnModule,
} from "~/services/providers/modules/qoder"
import { getFactoryModule } from "~/services/providers/modules/factory"
import { getZcodeModule } from "~/services/providers/modules/zcode"
import { getCommandCodeModule } from "~/services/providers/modules/commandcode-plan"
import { getZedModule } from "~/services/providers/modules/zed"
import { getOmpPassModule } from "~/services/providers/modules/omp-pass"
import { getCroliModule } from "~/services/providers/modules/croli"
import { getDimagentModule } from "~/services/providers/modules/dimagent"
import { getGeminiAppModule } from "~/services/providers/modules/gemini-app"
import { getGeminiModule } from "~/services/providers/modules/gemini"
import {
  getTraeCnModule,
  getTraeGlobalModule,
} from "~/services/providers/modules/trae-cn"
import { getAIStudioModule } from "~/services/providers/modules/aistudio"
import { getAstudioModule } from "~/services/providers/modules/astudio"
import { getCodeArtsModule } from "~/services/providers/modules/codearts"
import { getDisabledDoubaoWorkModule } from "~/services/providers/modules/doubao-work"
import { getDuMateModule } from "~/services/providers/modules/dumate"
import { getFireworksNexusModule } from "~/services/providers/modules/fireworks-nexus"
import { getInkstoneModule } from "~/services/providers/modules/inkstone"
import { getOpenKodoModule } from "~/services/providers/modules/openkodo"
import { getMeooModule } from "~/services/providers/modules/meoo"
import { getRaccoonModule } from "~/services/providers/modules/raccoon"
import { getWpsLingxiModule } from "~/services/providers/modules/wps-lingxi"
import { getStepfunModule } from "~/services/providers/modules/stepfun"
import { getRiverModule } from "~/services/providers/modules/river"
import { getAwsQuickModule } from "~/services/providers/modules/aws-quick"

// Factories keep registration independent of module import order.
const modules: Record<ProviderId, () => ProviderModule> = {
  copilot: getCopilotModule,
  codebuff: getCodebuffModule,
  windsurf: getWindsurfModule,
  "mimo-aistudio": getMimoModule,
  codebuddy: getCodebuddyModule,
  "codebuddy-cn": getCodebuddyCnModule,
  lobsterai: getLobsteraiModule,
  qoder: getQoderModule,
  "qoder-cn": getQoderCnModule,
  "commandcode-plan": getCommandCodeModule,
  codex: getCodexModule,
  claude: getClaudeModule,
  antigravity: getAntigravityModule,
  kimi: getKimiModule,
  kiro: getKiroModule,
  xai: getXaiModule,
  minimax: getMinimaxModule,
  factory: getFactoryModule,
  zcode: getZcodeModule,
  zed: getZedModule,
  "omp-pass": getOmpPassModule,
  dimagent: getDimagentModule,
  gemini: getGeminiModule,
  "trae-cn": getTraeCnModule,
  "trae-global": getTraeGlobalModule,
  aistudio: getAIStudioModule,
  astudio: getAstudioModule,
  codearts: getCodeArtsModule,
  "doubao-work": getDisabledDoubaoWorkModule,
  dumate: getDuMateModule,
  inkstone: getInkstoneModule,
  meoo: getMeooModule,
  raccoon: getRaccoonModule,
  "wps-lingxi": getWpsLingxiModule,
  stepfun: getStepfunModule,
  "aws-quick": getAwsQuickModule,
  croli: getCroliModule,
  "gemini-app": getGeminiAppModule,
  openkodo: getOpenKodoModule,
  "fireworks-nexus": getFireworksNexusModule,
  river: getRiverModule,
}

export function listBuiltinProviderModules(): Array<ProviderModule> {
  return Object.values(modules).map((create) => create())
}

export function getBuiltinProviderModule(
  id: string,
): ProviderModule | undefined {
  return isProviderId(id) ? modules[id]() : undefined
}
