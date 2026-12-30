import {
  globalPoConfigPath,
  type HostConfigService,
  parsePoConfig,
  PO_HOST_CONFIG_CONTRACT,
} from '@agimon-ai/po-config';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem, type Shell } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_SERVICE_CONTRACTS,
  PO_HOST_SERVICES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
  type PoHostContributionActivation,
  type PoPackageResource,
} from '@agimon-ai/po-core/serverPlugin';
import { type ScopedPoDbNamespace, usePoDb } from '@agimon-ai/po-db';
import { Context, Effect, Layer, Path } from 'effect';
import { Digest } from 'effect/crypto';

import {
  HELPER_NATIVE_DIRECTORY,
  HELPER_SOURCE_DIRECTORY,
  IOS_DEVICE_SET_DIRECTORY,
  IOS_DIRECTORY,
  IOS_PACKAGE,
} from '../../../constants/ios';
import { IosError } from '../../../dataTypes/iosErrors';
import { IOS_POOL_CONTRACT, IOS_SETTINGS_CONTRACT } from '../../../schemas/contracts';
import { createDeviceCtl } from '../../../services/devicectl';
import { createDevicePool, resolvePoolConfig } from '../../../services/devicePool';
import { createDeviceRunner } from '../../../services/deviceRunner';
import { createHelperBuild } from '../../../services/helperBuild';
import { createIosFiles } from '../../../services/iosFiles';
import type { IosFiles } from '../../../services/iosFiles/type';
import { createIosRecorder } from '../../../services/iosRecorder';
import { createPoolStore } from '../../../services/poolStore';
import type { PoolStore } from '../../../services/poolStore/type';
import { createShellRunner, createSimctl, simctlEnvironment } from '../../../services/simctl';
import type { RunCommand } from '../../../services/simctl/type';
import { createSimHelper } from '../../../services/simHelper';
import * as nativeHost from '../../../services/simulatorHost';
import type { IosSettingsRoot, IosSettingsRuntime } from '../../../types/iosSettings';

/** The admitted global iOS settings, read once per activation; a broken file means defaults. */
async function readIosSettings(
  source: HostConfigService | undefined,
  onNotice: (message: string) => void,
): Promise<IosSettingsRuntime['applied'] & { helperPath?: string }> {
  if (!source) return { pool: resolvePoolConfig(undefined), availability: {} };
  try {
    const { settings, text, path } = await source.read({ lenient: true });
    // The host returns admitted settings but not diagnostics. Inspect the same text without logging YAML errors.
    if (settings.ios === undefined && text !== undefined) {
      const { diagnostics } = parsePoConfig(text, path, { lenient: true });
      if (diagnostics.some(({ kind, path }) => kind === 'invalid-value' && (path === '<root>' || path === 'ios'))) {
        onNotice('iOS pool: ignoring ios settings because the configuration is invalid.');
      }
    }
    const ios = settings.ios;
    return {
      pool: resolvePoolConfig(ios?.pool),
      ...(ios?.helperPath ? { helperPath: ios.helperPath } : {}),
      ...(ios?.device?.developmentTeam ? { developmentTeam: ios.device.developmentTeam } : {}),
      availability: ios?.device?.availability ?? {},
    };
  } catch (error) {
    const reason = error instanceof Error && error.message === 'invalid YAML' ? 'invalid YAML' : 'read failed';
    onNotice(`iOS pool: ignoring ios settings in ${source.path}: ${reason}`);
    return { pool: resolvePoolConfig(undefined), availability: {} };
  }
}

/** The resident accessibility helper, built on first use from the package's Swift sources, and that build. */
function createHelper(options: {
  invocation: IosPoolServices['invocation'];
  run: RunCommand;
  files: IosFiles;
  path: Path.Path;
  digest: typeof Digest.Digest.Service;
  native: typeof nativeHost;
  hostRuntime?: { readonly spawnExtendedProcess?: nativeHost.HostExtendedProcessSpawner };
  developerDir: () => Promise<string>;
  packageResource: PoPackageResource;
  store: PoolStore;
  poHome: string;
  deviceSet: string;
  environment: Readonly<Record<string, string | undefined>>;
  helperPath?: string;
  serverId: string;
  onNotice: (message: string) => void;
}) {
  const { run, path, digest, files } = options;
  const build = createHelperBuild({
    invocation: options.invocation,
    run,
    digest,
    files,
    store: options.store,
    sourceDirectory: options.packageResource.path(import.meta.url, HELPER_SOURCE_DIRECTORY) ?? HELPER_SOURCE_DIRECTORY,
    cacheRoot: path.join(options.poHome, IOS_DIRECTORY, HELPER_NATIVE_DIRECTORY),
    ...(options.helperPath === undefined ? {} : { configuredPath: options.helperPath }),
    owner: options.serverId,
    onProgress: options.onNotice,
  });
  const helper = createSimHelper({
    invocation: options.invocation,
    spawn: (binary) =>
      options.native.spawnLineProcess(
        binary,
        simctlEnvironment(options.environment),
        options.hostRuntime?.spawnExtendedProcess,
        (message, error) => options.onNotice(`${message}: ${String(error)}`),
      ),
    binary: (rebuild) => build.binary(rebuild),
    deviceSet: options.deviceSet,
    onNotice: options.onNotice,
    developerDir: options.developerDir,
  });
  return { build, helper };
}

const RUNNER_SOURCE_DIRECTORY = 'native/device-runner';
const IosNativeHost = Context.Service<typeof nativeHost>('@agimon-ai/po-ios/IosNativeHost');

/** The host services one pool activation needs, read from the root that offered it. */
interface IosPoolServices {
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  readonly path: Path.Path;
  readonly digest: typeof Digest.Digest.Service;
  readonly native: typeof nativeHost;
  readonly hostRuntime?: { readonly spawnExtendedProcess?: nativeHost.HostExtendedProcessSpawner };
  readonly hostProcess?: nativeHost.HostProcessProbeSource;
  readonly hostNetwork?: { readonly connectSocket?: nativeHost.HostSocketConnector };
  readonly connection: ScopedPoDbNamespace;
  readonly fs: FileSystem;
  readonly shell: Shell;
  readonly packageResource: PoPackageResource;
}

/** One elected global activation owns the shared pool, including workspace-selected installations. */
export async function activatePool(activation: PoHostContributionActivation, services: IosPoolServices) {
  const { signal } = activation;
  signal.throwIfAborted();
  const { context } = activation.host;
  const { homeDirectory, environment = {} } = context;
  if (homeDirectory === undefined) return;
  const { connection, fs, path, native, digest } = services;
  const files = createIosFiles(fs);
  const poHome = poHomeDirectory(homeDirectory, environment, path);
  const deviceSet = path.join(poHome, IOS_DIRECTORY, IOS_DEVICE_SET_DIRECTORY);
  let disposing: Promise<void> | undefined;
  const onNotice = (message: string) => {
    // Teardown runs after the host activation context is fenced; skip revoked notices so cleanup finishes.
    if (disposing || signal.aborted) return;
    context.onNotice(message);
  };
  const cleanups: Array<() => Promise<void>> = [];
  const dispose = () => (disposing ??= runCleanups(cleanups.reverse(), 'iOS pool teardown failed.'));
  try {
    await files.createDir(deviceSet);
    const run = createShellRunner(services.invocation, services.shell, environment);
    const store = createPoolStore(connection);
    const source = activation.scope.resolve(PO_HOST_CONFIG_CONTRACT);
    const configFile = source?.path ?? globalPoConfigPath(homeDirectory, environment, path);
    const settings = await readIosSettings(source, onNotice);
    signal.throwIfAborted();
    let lookup: Promise<string> | undefined;
    const developerDir = () => {
      if (lookup) return lookup;
      const pending = run(['xcode-select', '-p']).then((result) => {
        const directory = result.stdout.trim();
        if (result.exitCode !== 0 || !directory)
          throw new IosError({ code: 'IOS_NO_XCODE', reason: 'Could not locate the Xcode developer directory.' });
        return directory;
      });
      lookup = pending;
      void pending.catch(() => {
        if (lookup === pending) lookup = undefined;
      });
      return pending;
    };
    const runtime: IosSettingsRuntime = {
      configFile,
      applied: {
        pool: settings.pool,
        ...(settings.developmentTeam ? { developmentTeam: settings.developmentTeam } : {}),
        availability: settings.availability,
      },
    };
    const serverId = crypto.randomUUID();
    const devicectl = createDeviceCtl({
      invocation: services.invocation,
      run,
      scratchDirectory: path.join(poHome, IOS_DIRECTORY),
      readText: files.readText,
      remove: async (filePath) => {
        await files.remove(filePath).catch(() => undefined);
      },
    });
    const deviceRunner = createDeviceRunner({
      invocation: services.invocation,
      run,
      sourceDirectory:
        services.packageResource.path(import.meta.url, RUNNER_SOURCE_DIRECTORY) ?? RUNNER_SOURCE_DIRECTORY,
      cacheRoot: path.join(poHome, IOS_DIRECTORY, 'device-runner'),
      ...(settings.developmentTeam === undefined ? {} : { developmentTeam: settings.developmentTeam }),
      files: {
        createDir: files.createDir,
        list: async (directory) => (await files.listDir(directory)).map((entry) => entry.name),
      },
      developerDir,
      connect: native.createSocketConnector(
        services.invocation,
        services.hostNetwork?.connectSocket,
        (message, error) => onNotice(`${message}: ${error instanceof Error ? error.message : String(error)}`),
      ),
      uninstall: (udid, bundleId) => devicectl.uninstall(udid, bundleId),
      readStatus: async (resultBundlePath) => {
        const walk = async (directory: string, depth: number): Promise<string> => {
          const entries = await fs.listDir(directory, BACKGROUND_CONTEXT);
          if (!entries.ok) return '';
          let text = '';
          for (const entry of entries.value.slice(0, 32)) {
            if (entry.kind === 'directory' && depth > 0) text += await walk(entry.path, depth - 1);
            if (entry.kind === 'file' && entry.name === 'StandardOutputAndStandardError.txt') {
              const info = await fs.fileInfo(entry.path, BACKGROUND_CONTEXT);
              if (!info.ok || info.value.size > 4 * 1024 * 1024) continue;
              const read = await fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
              if (read.ok) text += read.value.slice(0, 64 * 1024);
            }
          }
          return text.slice(0, 64 * 1024);
        };
        return walk(path.join(resultBundlePath, 'Staging', '1_Test', 'Diagnostics'), 3);
      },
    });
    const helper = createHelper({
      invocation: services.invocation,
      run,
      files,
      path,
      digest,
      native,
      ...(services.hostRuntime === undefined ? {} : { hostRuntime: services.hostRuntime }),
      developerDir,
      packageResource: services.packageResource,
      store,
      poHome,
      deviceSet,
      environment,
      ...(settings.helperPath === undefined ? {} : { helperPath: settings.helperPath }),
      serverId,
      onNotice,
    });
    const pool = createDevicePool({
      invocation: services.invocation,
      store,
      simctl: createSimctl(services.invocation, run, deviceSet),
      probe: native.createProcessProbe(services.hostProcess, run),
      config: settings.pool,
      availability: runtime.applied.availability,
      serverId,
      helper: helper.helper,
      devicectl,
      deviceRunner,
      recorder: createIosRecorder({
        invocation: services.invocation,
        spawn: (argv) =>
          native.spawnRecorder(argv, simctlEnvironment(environment), services.hostRuntime?.spawnExtendedProcess),
        deviceSet,
        helperBinary: () => helper.build.binary(),
        deviceName: async (udid) => {
          const device = (await devicectl.listDevices()).find((candidate) => candidate.udid === udid);
          if (device === undefined)
            throw new IosError({ code: 'IOS_LEASE_LOST', reason: `${udid} is no longer connected.` });
          return device.name;
        },
      }),
      onNotice,
    });
    cleanups.push(() => pool.dispose());
    signal.throwIfAborted();
    await pool.start();
    signal.throwIfAborted();
    cleanups.push(await activation.provide(IOS_POOL_CONTRACT, pool));
    signal.throwIfAborted();
    cleanups.push(await activation.provide(IOS_SETTINGS_CONTRACT, runtime));
    signal.throwIfAborted();
    return dispose;
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'iOS pool activation and teardown failed.');
    }
    throw error;
  }
}

/**
 * Every non-session installation offers its pool to the host's global ownership registry; the elected
 * activation binds `IOS_POOL_CONTRACT` and `IOS_SETTINGS_CONTRACT`. The root value reads them per call.
 */
export function createIosGlobalRoot(level: 'host' | 'workspace') {
  return Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const shared: Omit<IosPoolServices, 'connection'> = {
      invocation: yield* PoInvocation,
      native: yield* IosNativeHost,
      hostRuntime: scope.resolve(PO_HOST_SERVICE_CONTRACTS[0]),
      hostProcess: scope.resolve(PO_HOST_PROCESS_CONTRACT),
      hostNetwork: scope.resolve(PO_HOST_NETWORK_CONTRACT),
      path: yield* Path.Path,
      digest: yield* Digest.Digest,
      fs: yield* PO_FS_CONTRACT,
      shell: yield* PO_SHELL_CONTRACT,
      packageResource: yield* PO_PACKAGE_RESOURCE_CONTRACT,
    };
    if (host.scope === level) {
      // Each po/db generation offers its own pool; withdrawal retracts the offer, so the activation's teardown
      // unbinds IOS_POOL_CONTRACT and IOS_SETTINGS_CONTRACT and disposes that pool.
      const stop = usePoDb(scope, {
        onBind: (connection) => {
          const services: IosPoolServices = { ...shared, connection };
          // The registry may bind after this package mounts; follow re-offers whenever it appears or changes.
          return scope.follow(PO_HOST_SERVICES_CONTRACT, (registry) =>
            registry.register(host, {
              packageName: IOS_PACKAGE,
              activate: (activation) => activatePool(activation, services),
            }),
          );
        },
        onUnavailable: (message, error) =>
          host.context.onNotice(
            `The iOS pool is waiting: ${message}${error instanceof Error ? `: ${error.message}` : ''}`,
          ),
      });
      yield* Effect.addFinalizer(() => Effect.sync(stop));
    }
    const root: IosSettingsRoot = {
      resolveIosServices: () => ({
        pool: scope.resolve(IOS_POOL_CONTRACT),
        runtime: scope.resolve(IOS_SETTINGS_CONTRACT),
      }),
    };
    return root;
  }).pipe(Effect.provide(Layer.succeed(IosNativeHost, nativeHost)));
}
