import { applyDomains as stageDomains } from '@agimon-ai/po-domain/apply';
import { applyMcpAllowlist as filterMcp, persistMcpConfig as persistConfig } from '@agimon-ai/po-domain/mcp';
import {
  collectResources as collect,
  type HarnessResourceOptions as DomainOptions,
} from '@agimon-ai/po-domain/resources';

import { cliHost, path } from '../bin/hostBootstrap';

// Keep the CLI's published staging calls host-bound while po-domain remains host-independent.
export type HarnessResourceOptions = Omit<DomainOptions, 'path'>;

export function collectResources(
  repoRoot: string,
  plugins: Parameters<typeof collect>[1],
  options: HarnessResourceOptions,
): ReturnType<typeof collect> {
  return collect(repoRoot, plugins, { ...options, fs: cliHost.files(repoRoot), path });
}

export function applyDomains(
  domainNames: string[],
  state: Parameters<typeof stageDomains>[1],
  hostConfig?: Parameters<typeof stageDomains>[2],
): ReturnType<typeof stageDomains> {
  return stageDomains(domainNames, state, hostConfig, path, {
    fs: cliHost.files(state.temporaryDirectory ?? state.root ?? cliHost.hostProcess.cwd()),
    environment: cliHost.runtime.environment as Record<string, string | undefined>,
    homeDirectory: cliHost.runtime.homeDirectory,
    pid: cliHost.hostProcess.pid,
    temporaryDirectory: cliHost.runtime.temporaryDirectory,
  });
}

export function applyMcpAllowlist(
  config: Parameters<typeof filterMcp>[0],
  allowlist: Parameters<typeof filterMcp>[1],
  repoRoot: string,
  temporaryDirectory: string,
): ReturnType<typeof filterMcp> {
  return filterMcp(config, allowlist, repoRoot, temporaryDirectory, path, cliHost.files(repoRoot));
}

export function persistMcpConfig(sourceConfigPath: string, temporaryDirectory: string, targetDirectory: string) {
  return persistConfig(sourceConfigPath, temporaryDirectory, targetDirectory, path, cliHost.files(targetDirectory));
}
