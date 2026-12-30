import { createNodePlatform } from '@agimon-ai/po-host-node';

import type { RunnerHostPlatform } from '../../src/services/runnerPlatform';

/** Node host bindings for unit and integration tests. */
export function createTestRunnerPlatform(cwd?: string): RunnerHostPlatform {
  const nodePlatform = createNodePlatform();
  const fs = nodePlatform.env(cwd ?? nodePlatform.hostProcess.cwd());
  return {
    path: nodePlatform.path,
    fs,
    fileWatch: {
      async watch(targets, onChange, context) {
        const result = await fs.watch(targets, onChange, context);
        if (!result.ok) return result;
        const release = async () => {
          await result.value.stop(context);
        };
        return { ok: true, value: { mode: result.value.mode, stop: release, release, [Symbol.asyncDispose]: release } };
      },
      async releaseAll() {},
    },
    hostRuntime: nodePlatform.hostRuntime,
    hostProcess: nodePlatform.hostProcess,
    ...(nodePlatform.hostNetwork === undefined ? {} : { hostNetwork: nodePlatform.hostNetwork }),
    ...(nodePlatform.moduleLoader === undefined ? {} : { moduleLoader: nodePlatform.moduleLoader }),
    ...(nodePlatform.hostTerminal === undefined ? {} : { hostTerminal: nodePlatform.hostTerminal }),
  } satisfies RunnerHostPlatform;
}
