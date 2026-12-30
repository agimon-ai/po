import type { HostConfigService } from '@agimon-ai/po-config';
import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { loadDomainsAsync, resolveManifestPluginEntriesAsync, sharedSkillsFor } from '@agimon-ai/po-config/domains';
import { requireHarnessPaths } from '@agimon-ai/po-config/harnessStore';
import type { PoHarnessContext, HarnessState } from '@agimon-ai/po-config/types';
import { PO_USER_MCP_CONFIG_FILE } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { mcpAllowlistOf } from '../mcpFilter/core';
import { materializePluginEntries } from '../pluginMaterializer/index.edge';
import { hostMarketplaceOrigin } from '../pluginSettings/authority';
import { collectResources } from '../resourceCollector/index.edge';

/** The tenant host must atomically publish against its admitted revision, rejecting stale generations. */
interface DomainHost {
  fs: FileSystem;
  path: Path.Path;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  revision: string;
  publish(patch: Partial<HarnessState>, expectedRevision: string): Promise<HarnessState>;
}
export async function applyDomains(
  domainNames: string[],
  state: PoHarnessContext,
  hostConfig?: HostConfigService,
  host?: DomainHost,
): Promise<HarnessState> {
  if (!host?.fs || !host.path || !host.homeDirectory?.startsWith('/') || !host.revision || !host.publish)
    throw new Error('Tenant domain host required');
  const { fs, path, homeDirectory, environment, revision } = host;
  const { root, temporaryDirectory } = requireHarnessPaths(state);
  const origin = hostConfig ? await hostMarketplaceOrigin(hostConfig) : null;
  const manifest = await loadDomainsAsync(fs, root, io, homeDirectory, environment, origin, path);
  const entries = await resolveManifestPluginEntriesAsync(
    fs,
    manifest,
    domainNames,
    [...state.pluginDirectories],
    io,
    homeDirectory,
    path,
  );
  const plugins = await materializePluginEntries(entries, {
    fs,
    path,
    homeDirectory,
    environment,
    readOrigin: async () => origin,
  });
  const candidate = path.join(temporaryDirectory, 'domains-' + crypto.randomUUID());
  try {
    const { skillDirectories, agentDirectories, mcpConfigPath, mcpProjection } = await collectResources(root, plugins, {
      fs,
      path,
      revision,
      environment,
      agents: state.agents,
      mcp: state.mcp,
      temporaryDirectory: candidate,
      sharedSkills: sharedSkillsFor(manifest, domainNames),
      mcpAllowlist: mcpAllowlistOf(manifest, domainNames),
      userMcpConfigPath: path.join(globalPoConfigDirectory(homeDirectory, environment, path), PO_USER_MCP_CONFIG_FILE),
    });
    return await host.publish(
      { domains: [...domainNames], skillDirectories, agentDirectories, mcpConfigPath, mcpProjection },
      revision,
    );
  } catch (error) {
    getOrThrow(await fs.remove(candidate, { recursive: true, force: true }, io));
    throw error;
  }
}
