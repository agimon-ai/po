import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FILE_WATCH_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, Path } from 'effect';

import type { RunnerHostPlatform } from '../../services/runnerPlatform';
import { createRunnerResourcePool, type RunnerResourcePool } from '../../services/runnerResourcePool';

interface RunnerHostRoot {
  readonly pool: RunnerResourcePool;
  readonly platform?: Omit<RunnerHostPlatform, 'fs'>;
}

const openRunnerHostRoot = Effect.gen(function* () {
  const pool = createRunnerResourcePool();
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const hostRuntime = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_RUNTIME_CONTRACT));
  const hostProcess = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_PROCESS_CONTRACT));
  const hostNetwork = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_NETWORK_CONTRACT));
  const hostRegistries = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_REGISTRIES_CONTRACT));
  const moduleLoader = Option.getOrUndefined(yield* Effect.serviceOption(PO_MODULE_LOADER_CONTRACT));
  const hostTerminal = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_TERMINAL_CONTRACT));
  const fileWatch = Option.getOrUndefined(yield* Effect.serviceOption(PO_FILE_WATCH_CONTRACT));
  const platform =
    path !== undefined && hostRuntime !== undefined && hostProcess !== undefined
      ? ({
          path,
          ...(fileWatch === undefined ? {} : { fileWatch }),
          hostRuntime,
          hostProcess,
          ...(hostNetwork === undefined ? {} : { hostNetwork }),
          ...(hostRegistries === undefined ? {} : { hostRegistries }),
          ...(moduleLoader === undefined ? {} : { moduleLoader }),
          ...(hostTerminal === undefined ? {} : { hostTerminal }),
        } satisfies Omit<RunnerHostPlatform, 'fs'>)
      : undefined;
  return {
    pool,
    ...(platform === undefined ? {} : { platform }),
  } satisfies RunnerHostRoot;
});

/**
 * The hub's store for this build: every session leases the runner host and lifeline observer for its
 * registry from here, and the last session to close disposes them.
 */
export default defineRoot(openRunnerHostRoot, {
  id: '@agimon-ai/po-runner/host',
  exclusive: true,
  inject: [PO_HOST_RUNTIME_CONTRACT, PO_HOST_PROCESS_CONTRACT, PO_FILE_WATCH_CONTRACT],
  optionalHostCapabilities: [
    PO_HOST_NETWORK_CONTRACT,
    PO_HOST_REGISTRIES_CONTRACT,
    PO_MODULE_LOADER_CONTRACT,
    PO_HOST_TERMINAL_CONTRACT,
  ],
});
