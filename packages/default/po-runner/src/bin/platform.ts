import { createNodePlatform } from '@agimon-ai/po-host-node';

import type { RunnerHostPlatform } from '../services/runnerPlatform';

/** Node host bindings for standalone CLI and supervisor binaries. */
export function createNodeRunnerPlatform(cwd?: string): RunnerHostPlatform {
  const nodePlatform = createNodePlatform();
  return {
    path: nodePlatform.path,
    fs: nodePlatform.env(cwd ?? nodePlatform.hostProcess.cwd()),
    hostRuntime: nodePlatform.hostRuntime,
    hostProcess: nodePlatform.hostProcess,
    ...(nodePlatform.hostNetwork === undefined ? {} : { hostNetwork: nodePlatform.hostNetwork }),
    ...(nodePlatform.moduleLoader === undefined ? {} : { moduleLoader: nodePlatform.moduleLoader }),
    ...(nodePlatform.hostTerminal === undefined ? {} : { hostTerminal: nodePlatform.hostTerminal }),
  } satisfies RunnerHostPlatform;
}
