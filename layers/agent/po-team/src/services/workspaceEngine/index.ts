import type { PoConfigContext, ResolvedPackageConfiguration } from '@agimon-ai/po-config';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { mergeTeamPackageConfigurations } from '../../schemas/team/packageConfig';
import type { AgentConfig, AgentScope } from '../../types/agent';
import { previewChildRuns } from '../sessionSummary/preview';

/**
 * Merge the sources into one list, later sources shadowing earlier ones.
 *
 * Precedence is plugin, then user, then project: the definition closest to the
 * work being done wins, which is what lets a repository pin an agent that the
 * user has also defined globally.
 */
export function mergeAgentsForScope(
  scope: AgentScope,
  userAgents: AgentConfig[],
  projectAgents: AgentConfig[],
  pluginAgents: AgentConfig[] = [],
): AgentConfig[] {
  const byName = new Map<string, AgentConfig>();
  for (const agent of pluginAgents) byName.set(agent.name, agent);
  if (scope !== 'project') {
    for (const agent of userAgents) byName.set(agent.name, agent);
  }
  if (scope !== 'user') {
    for (const agent of projectAgents) byName.set(agent.name, agent);
  }
  return [...byName.values()];
}

function prepare(
  configurations: readonly ResolvedPackageConfiguration[],
  defaults: PoConfigContext['settings']['subagents'],
) {
  const config = mergeTeamPackageConfigurations(configurations);
  const configuredModels = defaults?.model !== undefined || defaults?.fallbackModels !== undefined;
  const models = configuredModels
    ? [...(defaults?.model ? [defaults.model] : []), ...(defaults?.fallbackModels ?? [])]
    : undefined;
  return {
    models,
    thinking: defaults?.thinking,
    excludeTools: defaults?.excludeTools
      ? [...new Set([...(config?.excludeTools ?? []), ...defaults.excludeTools])]
      : config?.excludeTools,
    configuredModels,
    hasPackage: config !== undefined,
  };
}

/** Only the caller owns the inputs and results. Never retain a catalog or policy. */
export function createTeamCatalog() {
  return Object.freeze({ prepare, mergeAgentsForScope, previewChildRuns });
}
export const TeamCatalog = defineServiceContract<ReturnType<typeof createTeamCatalog>>()('po/team-catalog-engine', {
  scope: 'workspace',
  description: 'Parse Team package settings and merge caller-supplied agent definitions.',
});
export const makeTeamCatalog = Effect.sync(createTeamCatalog);
