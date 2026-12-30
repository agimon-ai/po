import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import {
  PO_FS_CONTRACT,
  PO_IPC_WORKERS_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ComputerUseExtensionDependencies } from '../../types/extension';
import { SessionScriptRunner, type ComputerScriptRunnerHost } from '../computerScriptRunner';
import { DefaultComputerUseExtensionService } from '../extensionService';
import { createComputerUseSessionClient } from '../sessionApiClient';

export const COMPUTER_USE_SCRIPT_PATHS_ENV = 'PO_COMPUTER_USE_SCRIPT_PATHS';
export function createComputerUseDependencies(
  overrides: Partial<ComputerUseExtensionDependencies> = {},
  options: {
    environment?: Readonly<Record<string, string | undefined>>;
    homeDirectory?: string;
    cwd?: string;
    path?: Path.Path;
    host?: ComputerScriptRunnerHost;
    scope?: Pick<PoServerScopeService, 'resolve'>;
  } = {},
): ComputerUseExtensionDependencies {
  const environment = options.environment ?? {};
  const client = overrides.client ?? createComputerUseSessionClient();
  const hostPath = options.host?.path ?? options.path;
  const allowedScriptPaths = (environment[COMPUTER_USE_SCRIPT_PATHS_ENV] ?? '')
    .split(hostPath?.sep === '\\' ? ';' : ':')
    .filter((entry) => entry.length > 0);
  const scriptHost: ComputerScriptRunnerHost | undefined =
    options.host ??
    (hostPath
      ? {
          path: hostPath,
          workers: options.scope?.resolve(PO_IPC_WORKERS_CONTRACT),
          fs: options.scope?.resolve(PO_FS_CONTRACT),
          moduleLoader: options.scope?.resolve(PO_MODULE_LOADER_CONTRACT),
        }
      : undefined);
  return {
    service: overrides.service ?? new DefaultComputerUseExtensionService(client),
    enabled:
      overrides.enabled ??
      (async () => options.scope?.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().settings.computerUse?.enabled === true),
    ...(client === undefined ? {} : { client }),
    ...(overrides.scriptRunner !== undefined
      ? { scriptRunner: overrides.scriptRunner }
      : client === undefined
        ? {}
        : {
            scriptRunner: new SessionScriptRunner(
              {
                client,
                allowedScriptPaths,
              },
              environment,
              scriptHost,
            ),
          }),
  };
}
