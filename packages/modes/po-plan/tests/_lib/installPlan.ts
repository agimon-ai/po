import {
  createHostConfigService,
  createWorkspaceConfigService,
  PO_HOST_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
} from '@agimon-ai/po-config';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import { serverPlugin } from '../../generated/server';

export interface InstalledPlan {
  readonly scope: PoServerScope;
  readonly registered: PoApi[];
  readonly disposed: { count: number };
  /** Uninstalls po-plan, releasing everything its generation registered. */
  uninstall(): Promise<void>;
  /** Uninstalls po-plan and closes the scope. */
  close(): Promise<void>;
}

/**
 * Installs the generated po-plan plugin into a fresh scope with saved config providers, as a hub-less host does: the
 * scope serves a node platform rooted at `cwd`, so `po/fs` is always bound.
 */
export async function installPlan(options: {
  level: PoServerHostService['scope'];
  parent?: PoServerScope;
  cwd?: string;
  homeDirectory?: string;
  environment?: Readonly<Record<string, string>>;
  agent?: PoHeadlessHostService;
  telemetry?: Parameters<PoServerScope['serve']>[0]['platform']['telemetry'];
  bind?: (scope: PoServerScope) => Promise<unknown>;
}): Promise<InstalledPlan> {
  const hostScope = options.parent ?? (await PoServerScope.open('host'));
  const workspaceScope =
    options.parent ?? (options.level === 'host' ? undefined : await PoServerScope.open('workspace', hostScope));
  const scope =
    options.level === 'session' ? await PoServerScope.open('session', workspaceScope) : (workspaceScope ?? hostScope);
  const platform = createNodePlatform();
  const homeDirectory = options.homeDirectory ?? options.environment?.HOME;
  if (homeDirectory) {
    const config = {
      homeDirectory,
      environment: options.environment ?? {},
      path: platform.path,
      fs: platform.env(options.cwd ?? homeDirectory),
    };
    await hostScope.bind(PO_HOST_CONFIG_CONTRACT, createHostConfigService(config));
    if (workspaceScope && options.cwd)
      await workspaceScope.bind(
        PO_WORKSPACE_CONFIG_CONTRACT,
        createWorkspaceConfigService({ ...config, workspaceRoot: options.cwd }),
      );
  }
  const registered: PoApi[] = [];
  const disposed = { count: 0 };
  const host = {
    scope: options.level,
    context: {
      locality: 'local',
      environment: options.environment ?? {},
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
    },
    registerApi(candidate: PoApi) {
      registered.push(candidate);
      return {
        mounted: true,
        dispose: () => {
          disposed.count += 1;
          registered.splice(registered.indexOf(candidate), 1);
        },
      };
    },
    registerChannel: () => ({ dispose: () => undefined }),
    registerMethod: () => ({ dispose: () => undefined }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  await scope.serve({ platform: { ...platform, telemetry: options.telemetry }, host });
  if (options.agent) await scope.bind(PoHeadlessHost, options.agent);
  await options.bind?.(scope);
  await scope.install([serverPlugin], {
    onPackageFailed: (failure) => {
      throw new Error(`po-plan did not install: ${failure.reason}`);
    },
  });
  const uninstall = async () => {
    await scope.uninstall([serverPlugin.name]);
  };
  return {
    scope,
    registered,
    disposed,
    uninstall,
    close: async () => {
      await uninstall();
      await (options.parent ? scope : hostScope).dispose();
    },
  };
}
