import {
  globalPoConfigPath,
  mergePoConfigs as mergeSharedPoConfigs,
  type PlanningAgentConfig,
  type PlanningModeConfig,
  type PlanningThinkingLevel,
  parsePlanningModeConfig,
  parsePoConfig as parseSharedPoConfig,
  repositoryPoConfigPath,
  resolvePlanningPlansDirectory,
} from '@agimon-ai/po-config';

export type { PlanningAgentConfig, PlanningModeConfig, PlanningThinkingLevel };

export interface PoConfig {
  modes?: {
    planning?: PlanningModeConfig;
  };
}

const DEFAULT_PROJECT_TRUST = 'ask' as const;

export { globalPoConfigPath, parsePlanningModeConfig, repositoryPoConfigPath, resolvePlanningPlansDirectory };

export function parsePoConfig(content: string, filePath: string): PoConfig {
  const config = parseSharedPoConfig(content, filePath);
  return config.modes ? { modes: config.modes } : {};
}

export function mergePoConfigs(globalConfig: PoConfig, repositoryConfig: PoConfig): PoConfig {
  const merged = mergeSharedPoConfigs(
    { ...globalConfig, projectTrust: DEFAULT_PROJECT_TRUST },
    { ...repositoryConfig, projectTrust: DEFAULT_PROJECT_TRUST },
  );
  return merged.modes ? { modes: merged.modes } : {};
}
