import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { TEAM_AGENTS_ROUTE, type TeamSettingsAgent, type TeamSettingsAgentsView } from '../../types/teamSettings';
import { AgentDiscoveryService } from '../agentDiscovery';
import { getConfigDirName } from '../configDir';
import { createTeamConfig, type TeamConfig } from '../teamConfig';
import type { TeamConfigOptions } from '../teamConfig/type';
/**
 * Team config for a settings page, which runs outside any session: no session config is bound, so
 * discovery reports each agent file's own model. A host page has no repository and lists user agents.
 */
export async function openTeamSettings(
  options: Pick<TeamConfigOptions, 'hostConfig' | 'workspaceConfig'> & {
    path: Path.Path;
    fs: FileSystem;
    environment: Readonly<Record<string, string | undefined>>;
    homeDirectory: string;
    workspaceRoot?: string;
  },
): Promise<TeamConfig> {
  const io = {
    path: options.path,
    fs: options.fs,
    context: BACKGROUND_CONTEXT,
    environment: options.environment,
    homeDirectory: options.homeDirectory,
    configDirName: await getConfigDirName(options.path, options.environment, options.fs, BACKGROUND_CONTEXT),
  };
  return createTeamConfig({
    hostConfig: options.hostConfig,
    workspaceConfig: options.workspaceConfig,
    io,
    discovery: new AgentDiscoveryService(io),
    cwd: options.workspaceRoot ?? options.homeDirectory,
    workspaceRoot: options.workspaceRoot,
    agentScope: options.workspaceRoot ? 'both' : 'user',
    effective: async () => undefined,
  });
}
/**
 * The agents a settings page can pick models for: every agent file at this scope, then any name
 * config.yaml already sets. Plugin and domain agents load with a session, so outside one they
 * appear only once a setting names them.
 */
export async function listSettingsAgents(
  config: Pick<TeamConfig, 'agents' | 'settings'>,
): Promise<TeamSettingsAgentsView> {
  const [found, settings] = await Promise.all([config.agents(), config.settings()]);
  const agents: TeamSettingsAgent[] = found.map(({ name, description, model, modelFrom }) => ({
    name,
    description,
    // Only the file's own model: a default merged in by discovery is not this agent's choice.
    ...(model && modelFrom === 'agent file' ? { model } : {}),
  }));
  const known = new Set(agents.map((agent) => agent.name));
  for (const name of [
    ...Object.keys(settings.host.values.agents ?? {}),
    ...Object.keys(settings.workspace?.values.agents ?? {}),
  ]) {
    if (known.has(name)) continue;
    known.add(name);
    agents.push({ name, description: '' });
  }
  return { agents: agents.sort((left, right) => left.name.localeCompare(right.name)) };
}

/** Read-only: writes go through the host settings API, which owns scope checks and stale-file refusal. */
export function createTeamSettingsApiHandler(
  config: () => Promise<Pick<TeamConfig, 'agents' | 'settings'>>,
  onNotice: (message: string) => void,
): PoApiHandler {
  return {
    async fetch(request) {
      if (new URL(request.url).pathname !== TEAM_AGENTS_ROUTE)
        return Response.json({ error: 'Not found.' }, { status: 404 });
      if (request.method !== 'GET')
        return Response.json({ error: 'Method not allowed.' }, { status: 405, headers: { Allow: 'GET' } });
      try {
        return Response.json(await listSettingsAgents(await config()));
      } catch (error) {
        // The cause can name config file paths, so it goes to the host log rather than the browser.
        onNotice(`Team agents could not be listed: ${error instanceof Error ? error.message : String(error)}`);
        return Response.json({ error: 'Po could not read the Team agents or config.yaml here.' }, { status: 500 });
      }
    },
    close: () => undefined,
  };
}
