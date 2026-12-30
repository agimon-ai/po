import {
  AsyncContext,
  ExecutionEnvFactory,
  HostCrypto,
  HostNetwork,
  HostProcess,
  HostRuntime,
  HostTelemetry,
  HostTerminal,
  ModuleLoader,
  Protocol,
  RuntimeMetrics,
  Sqlite,
  VaultKeyFiles,
  WorkerThreads,
} from '@agimon-ai/po-contract';
import { SessionStorage } from '@agimon-ai/po-persist';
import { WebSecurityCrypto } from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Option, Path } from 'effect';

import type { PoPlatform } from '../../schemas/platform';

/** The plain `PoPlatform` a host Layer describes; `protocol` is absent when the host binds no transport. */
export const makePlatform: Effect.Effect<
  PoPlatform,
  never,
  Sqlite | HostRuntime | ExecutionEnvFactory | SessionStorage
> = Effect.gen(function* () {
  const runtime = yield* HostRuntime;
  const path = yield* Effect.serviceOption(Path.Path);
  const hostProcess = yield* Effect.serviceOption(HostProcess);
  const asyncContext = yield* Effect.serviceOption(AsyncContext);
  const hostCrypto = yield* Effect.serviceOption(HostCrypto);
  const webSecurityCrypto = yield* Effect.serviceOption(WebSecurityCrypto);
  const hostNetwork = yield* Effect.serviceOption(HostNetwork);
  const workerThreads = yield* Effect.serviceOption(WorkerThreads);
  const moduleLoader = yield* Effect.serviceOption(ModuleLoader);
  const runtimeMetrics = yield* Effect.serviceOption(RuntimeMetrics);
  const hostTerminal = yield* Effect.serviceOption(HostTerminal);
  const vaultKeyFiles = yield* Effect.serviceOption(VaultKeyFiles);
  const environments = yield* ExecutionEnvFactory;
  const sqlite = yield* Sqlite;
  const sessions = yield* SessionStorage;
  const protocol = yield* Effect.serviceOption(Protocol);
  const telemetry = yield* Effect.serviceOption(HostTelemetry);
  if (runtime.homeDirectory === undefined)
    return yield* Effect.die(new Error(`Host runtime "${runtime.kind}" binds no home directory`));
  return {
    abiVersion: 1,
    hostRuntime: runtime,
    ...(Option.isSome(path) ? { path: path.value } : {}),
    ...(Option.isSome(hostProcess) ? { hostProcess: hostProcess.value } : {}),
    ...(Option.isSome(asyncContext) ? { asyncContext: asyncContext.value } : {}),
    ...(Option.isSome(hostCrypto) ? { hostCrypto: hostCrypto.value } : {}),
    ...(Option.isSome(webSecurityCrypto) ? { webSecurityCrypto: webSecurityCrypto.value } : {}),
    ...(Option.isSome(hostNetwork) ? { hostNetwork: hostNetwork.value } : {}),
    ...(Option.isSome(workerThreads) ? { workerThreads: workerThreads.value } : {}),
    ...(Option.isSome(moduleLoader) ? { moduleLoader: moduleLoader.value } : {}),
    ...(Option.isSome(runtimeMetrics) ? { runtimeMetrics: runtimeMetrics.value } : {}),
    ...(Option.isSome(hostTerminal) ? { hostTerminal: hostTerminal.value } : {}),
    homeDirectory: runtime.homeDirectory,
    ...(runtime.temporaryDirectory === undefined ? {} : { temporaryDirectory: runtime.temporaryDirectory }),
    ...(runtime.sessionDirectories === undefined ? {} : { sessionDirectories: runtime.sessionDirectories }),
    ...(runtime.localFiles === undefined ? {} : { localFiles: runtime.localFiles }),
    ...(runtime.guardedFiles === undefined ? {} : { guardedFiles: runtime.guardedFiles }),
    ...(runtime.privateDocuments === undefined ? {} : { privateDocuments: runtime.privateDocuments }),
    ...(Option.isSome(vaultKeyFiles) ? { vaultKeyFiles: vaultKeyFiles.value } : {}),
    ...(runtime.attachmentFiles === undefined ? {} : { attachmentFiles: runtime.attachmentFiles }),
    ...(runtime.spawnProcess === undefined ? {} : { spawnProcess: runtime.spawnProcess }),
    ...(runtime.spawnExtendedProcess === undefined ? {} : { spawnExtendedProcess: runtime.spawnExtendedProcess }),
    ...(runtime.ipcWorkers === undefined ? {} : { ipcWorkers: runtime.ipcWorkers }),
    ...(runtime.packageResource === undefined ? {} : { packageResource: runtime.packageResource }),
    env: (cwd) => environments.create({ cwd }),
    sqlite,
    sessions,
    ...(Option.isSome(protocol) ? { protocol: protocol.value } : {}),
    ...(Option.isSome(telemetry) ? { telemetry: telemetry.value } : {}),
  } satisfies PoPlatform;
});
