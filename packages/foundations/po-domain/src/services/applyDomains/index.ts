import type { HostConfigService } from '@agimon-ai/po-config';
import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { resolvePluginEntriesAsync, resolveSharedSkillsAsync } from '@agimon-ai/po-config/domains';
import { requireHarnessPaths, updateHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import type { PoHarnessContext, HarnessState } from '@agimon-ai/po-config/types';
import { PO_USER_MCP_CONFIG_FILE } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { resolveMcpAllowlistAsync } from '../mcpFilter';
import { materializePluginEntries } from '../pluginMaterializer';
import { hostMarketplaceOrigin } from '../pluginSettings/authority';
import { collectResources } from '../resourceCollector';

interface ApplyDomainsHost {
  fs: FileSystem;
  environment: Record<string, string | undefined>;
  homeDirectory?: string;
  pid?: number;
  temporaryDirectory?: string;
}

async function createUniqueDirectory(
  fileSystem: FileSystem,
  path: Path.Path,
  parent: string,
  prefix: string,
): Promise<string> {
  for (;;) {
    const candidate = path.join(parent, `${prefix}${crypto.randomUUID()}`);
    const created = await fileSystem.createDir(candidate, { recursive: false, mode: 0o700 }, io);
    if (created.ok) return candidate;
    if (created.error.code === 'already_exists') continue;
    getOrThrow(created);
  }
}

/**
 * Live domain switching: skills, MCP config and subagent directories.
 *
 * Writes through the harness state module and relies on Pi's reload
 * re-executing extension modules. The replacement Config factory publishes the
 * persisted MCP projection on the new session's extension runner root.
 *
 * What reload cannot do is change the SET of loaded extensions: Pi freezes the
 * CLI --extension list at construction and re-resolves that same array on every
 * reload. Callers report those parts as needing a relaunch instead of pretending
 * they applied.
 *
 * The preset and profile switches live in
 * @agimon-ai/po-config/selectionSwitch: they are config writes with no
 * resource staging, and the synced startup path applies them before any command
 * exists to run. Domains stays here because it stages plugins, skills and MCP
 * config.
 */
export async function applyDomains(
  domainNames: string[],
  state: PoHarnessContext,
  hostConfig: HostConfigService | undefined,
  path: Path.Path,
  host: ApplyDomainsHost,
): Promise<HarnessState> {
  const { root, temporaryDirectory } = requireHarnessPaths(state);
  const fileSystem = host.fs;
  const { environment, homeDirectory, pid, temporaryDirectory: hostTemporaryDirectory } = host;
  if (!environment) throw new Error('applyDomains requires an injected environment.');
  if (homeDirectory === undefined) throw new Error('applyDomains requires an injected homeDirectory.');
  if (pid === undefined) throw new Error('applyDomains requires an injected pid; inject HostProcess.pid.');

  const origin = hostConfig ? await hostMarketplaceOrigin(hostConfig) : null;
  // Pi-process API (the edge twin throws): this process's environment is the session's,
  // as the PI_SUBAGENT_* writes below already assume, so PO_HOME places npm plugins.
  const pluginEntries = await materializePluginEntries(
    await resolvePluginEntriesAsync(
      fileSystem,
      root,
      domainNames,
      [...state.pluginDirectories],
      io,
      homeDirectory,
      environment,
      origin,
      path,
    ),
    { fs: fileSystem, path, environment },
  );
  const mcpAllowlist = await resolveMcpAllowlistAsync(fileSystem, root, domainNames, io, homeDirectory, path);
  // Keep the active generation untouched while the candidate is parsed and
  // normalized. Pi's reload later removes the whole process-owned run root, so
  // retired generations need no eager destructive cleanup here.
  const candidateDirectory = await createUniqueDirectory(fileSystem, path, temporaryDirectory, 'domains-');
  let resources: Awaited<ReturnType<typeof collectResources>>;
  try {
    resources = await collectResources(root, pluginEntries, {
      fs: fileSystem,
      path,
      agents: state.agents,
      mcp: state.mcp,
      temporaryDirectory: candidateDirectory,
      sharedSkills: await resolveSharedSkillsAsync(
        fileSystem,
        root,
        domainNames,
        io,
        homeDirectory,
        environment,
        path,
        origin,
      ),
      mcpAllowlist,
      userMcpConfigPath: path.join(globalPoConfigDirectory(homeDirectory, environment, path), PO_USER_MCP_CONFIG_FILE),
    });
  } catch (error) {
    getOrThrow(await fileSystem.remove(candidateDirectory, { recursive: true, force: true }, io));
    throw error;
  }

  let updated: HarnessState;
  try {
    updated = await updateHarnessStateAsync(
      fileSystem,
      {
        domains: domainNames,
        skillDirectories: resources.skillDirectories,
        agentDirectories: resources.agentDirectories,
        mcpConfigPath: resources.mcpConfigPath,
        mcpProjection: resources.mcpProjection,
      },
      environment,
      io,
      path,
      { pid, temporaryDirectory: hostTemporaryDirectory ?? temporaryDirectory },
    );
  } catch (error) {
    getOrThrow(await fileSystem.remove(candidateDirectory, { recursive: true, force: true }, io));
    throw error;
  }
  const delimiter = path.sep === '\\' ? ';' : ':';
  environment.PI_SUBAGENT_EXTRA_AGENT_DIRS = resources.agentDirectories.join(delimiter);
  environment.PI_SUBAGENT_EXTRA_SKILL_DIRS = resources.skillDirectories.join(delimiter);
  return updated;
}
