import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import { Cause, Effect, Exit, type Path } from 'effect';

import { checkContainerEngine, containerUser, createShellContainerEngine } from '../../../services/containerEngine';
import type { ContainerEngine } from '../../../services/containerEngine/type';
import { freeLoopbackPort } from '../../../services/loopbackPort';
import {
  bootLimit,
  CONTAINER_PROVIDER_ID,
  SANDBOX_BOOT_CONCURRENCY,
  WorkspaceContainers,
  WORKSPACE_CONTAINERS_CONTRACT,
  WorkspaceContainersService,
} from '../../../services/workspaceContainers';
import { followPlatform } from './followPlatform';

const PROVIDER_LABEL = 'Container';
const PROVIDER_PRIORITY = 30;
const SERVER_DIRECTORY = 'server';
const WORKSPACES_FILE = 'workspaces.json';
const TOKEN_BYTES = 32;
const LOOPBACK_HOST = '127.0.0.1';

/** The running lifecycle, set while its plugin is live, so the provider's clean-stop hook can reach it. */
interface LiveContainers {
  current: WorkspaceContainers | undefined;
  /** The provider's status listeners; they outlive one lifecycle and hear every change of the current one. */
  readonly listeners: Set<() => void>;
  /** Bounds concurrent container boots across every lifecycle this provider runs. */
  readonly bootGate: <T>(work: () => Promise<T>) => Promise<T>;
  changed(): void;
}

/** Runs the lifecycle once `po/fs` and `po/shell` are bound and publishes `po/workspace-containers`. */
function followWorkspaceContainers(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  live: LiveContainers,
  invocation: PoInvocation['Service'],
  path: Path.Path,
) {
  const pendingWithdrawals = new Set<Promise<void>>();
  const trackPending = (promise: Promise<void>) => {
    pendingWithdrawals.add(promise);
    void promise.finally(() => {
      pendingWithdrawals.delete(promise);
    });
  };
  const stop = followPlatform(scope, (fs, shell) => {
    const environment = apiContext.environment ?? {};
    const homeDirectory = apiContext.homeDirectory;
    if (homeDirectory === undefined) throw new Error('Workspace containers need the configured server home.');
    const poHome = poHomeDirectory(homeDirectory, environment, path);
    const shellEngine = createShellContainerEngine(shell, environment);
    let disposed = false;
    let reportedTelemetryFailure = false;
    const reportTelemetryFailure = () => {
      if (reportedTelemetryFailure) return false;
      reportedTelemetryFailure = true;
      try {
        apiContext.onNotice('Workspace container telemetry could not be recorded.');
        return true;
      } catch {
        // Best-effort diagnostics cannot create a detached rejection either.
        return false;
      }
    };
    const engine: ContainerEngine = {
      run(args, signal) {
        const result = shellEngine.run(args, signal);
        const outcome = result.then(
          ({ exitCode }) => (signal?.aborted ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed'),
          () => (signal?.aborted ? 'cancelled' : 'failed'),
        );
        // The shell owns cancellation and settlement. The host only observes a bounded outcome, not command data.
        const observation = Effect.promise(() => outcome).pipe(
          Effect.flatMap((value) => Effect.annotateCurrentSpan('outcome', value)),
          Effect.withSpan('po_sandbox.container_engine', {}, { captureStackTrace: false }),
        );
        if (!disposed) {
          void Promise.resolve()
            .then(() => {
              if (disposed) return undefined;
              return invocation.runExit(observation, signal ? { signal } : {});
            })
            .then(
              (exit) => {
                if (disposed || exit === undefined) return;
                if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) reportTelemetryFailure();
              },
              () => {
                if (!disposed) reportTelemetryFailure();
              },
            );
        }
        return result;
      },
    };
    const containers = new WorkspaceContainers(
      {
        invocation,
        path,
        engine,
        fs,
        poHome,
        environment: { ...environment, HOME: environment.HOME ?? homeDirectory },
        workspacesFile: path.join(
          piAgentDirectory(environment, homeDirectory, path),
          SERVER_DIRECTORY,
          WORKSPACES_FILE,
        ),
        ...(apiContext.distribution === undefined ? {} : { distribution: apiContext.distribution }),
        containerUser: (signal) => containerUser(shell, environment, signal),
        ...(scope.resolve(PO_HOST_PROCESS_CONTRACT)?.platform === undefined
          ? {}
          : { platform: scope.resolve(PO_HOST_PROCESS_CONTRACT)?.platform }),
        timingSafeEqual: (left, right) => {
          const hostCrypto = scope.resolve(PO_HOST_CRYPTO_CONTRACT);
          return hostCrypto?.timingSafeEqual?.(left, right) === true;
        },
        createHttpProxyServer: (handle) => {
          const network = scope.resolve(PO_HOST_NETWORK_CONTRACT);
          if (network?.createHttpProxyServer === undefined) {
            throw new Error('Host network HTTP proxy server is not available on this runtime.');
          }
          return network.createHttpProxyServer(handle);
        },
        allocatePort: () => {
          const network = scope.resolve(PO_HOST_NETWORK_CONTRACT);
          if (network === undefined) throw new Error('Host network service is not available on this runtime.');
          return freeLoopbackPort(network);
        },
        createToken: () => {
          const bytes = new Uint8Array(TOKEN_BYTES);
          crypto.getRandomValues(bytes);
          return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        },
        setMode: (filePath, mode) => {
          const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
          if (hostProcess?.setFileMode === undefined) {
            return Promise.reject(new Error('Host process file mode service is not available on this runtime.'));
          }
          return hostProcess.setFileMode(filePath, mode);
        },
        onNotice: (message) => apiContext.onNotice(message),
        bootGate: live.bootGate,
      },
      (signal) => checkContainerEngine(engine, signal),
    );
    let releaseStarted = false;
    let provideFailed = false;
    const reportWithdrawError = (error: unknown) => {
      apiContext.onNotice(
        `Workspace containers: withdraw failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const withdraw = scope.provide(WORKSPACE_CONTAINERS_CONTRACT, new WorkspaceContainersService(containers));
    const provided = withdraw
      .then(
        (release) => {
          if (disposed && !releaseStarted) {
            releaseStarted = true;
            return release();
          }
          return undefined;
        },
        (error: unknown) => {
          if (!provideFailed) {
            provideFailed = true;
            reportWithdrawError(error);
          }
          return undefined;
        },
      )
      .catch((error: unknown) => {
        reportWithdrawError(error);
      });
    trackPending(provided);
    live.current = containers;
    const stopListening = containers.onChange(() => live.changed());
    live.changed();
    // Ends background work only: containers keep running for the next hub start to adopt. Only the provider's
    // clean-stop hook, which the server runs before this, stops them.
    return () => {
      disposed = true;
      stopListening();
      if (live.current === containers) live.current = undefined;
      containers.dispose();
      live.changed();
      const withdrawal = withdraw
        .then((release) => {
          if (releaseStarted) return undefined;
          releaseStarted = true;
          return release();
        })
        .catch((error: unknown) => {
          if (!provideFailed) {
            provideFailed = true;
            reportWithdrawError(error);
          }
        });
      trackPending(Promise.all([provided, withdrawal]).then(() => undefined));
    };
  });
  return {
    stop,
    waitForWithdrawals: async () => {
      while (pendingWithdrawals.size > 0) {
        await Promise.allSettled(pendingWithdrawals);
      }
    },
  };
}

/** Registers the `container` provider and runs the container lifecycle beside it. Returns the teardown. */
export function registerContainerProvider(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  register: (provider: PoWorkspaceSandboxProvider) => () => void,
  invocation: PoInvocation['Service'],
  path: Path.Path,
): () => Promise<void> {
  const live: LiveContainers = {
    current: undefined,
    listeners: new Set(),
    bootGate: bootLimit(SANDBOX_BOOT_CONCURRENCY),
    changed() {
      for (const listener of live.listeners) listener();
    },
  };
  const provider: PoWorkspaceSandboxProvider = {
    id: CONTAINER_PROVIDER_ID,
    label: PROVIDER_LABEL,
    priority: PROVIDER_PRIORITY,
    // A clean user stop only (plan correction 9): a reload, an idle restart or a crash leaves them to be adopted.
    onCleanStop: async () => {
      await live.current?.stopAll();
    },
    // Undefined while the lifecycle is not up or still checks the engine and CLI version.
    availability: () => {
      const availability = live.current?.availability();
      if (availability === undefined || availability.state === 'checking') return undefined;
      return availability.state === 'available'
        ? { available: true }
        : { available: false, reason: availability.reason };
    },
    status: (workspaceId) => {
      const status = live.current?.status(workspaceId);
      return status?.state === 'running' ? { state: 'running' } : status;
    },
    onStatusChange: (listener) => {
      live.listeners.add(listener);
      return () => live.listeners.delete(listener);
    },
    // Switching a workspace on or off after hub start; the host hands its sessions over through `P`.
    start: async (workspace) => {
      const containers = live.current;
      if (containers === undefined) throw new Error('Workspace containers are not running.');
      await containers.start(workspace);
    },
    stop: async (workspaceId) => {
      await live.current?.stop(workspaceId);
    },
    sessionHome: async (workspaceId) => {
      const containers = live.current;
      if (containers === undefined) throw new Error('Workspace containers are not running.');
      return containers.sessionHome(workspaceId);
    },
    // The host dials the container's own listener on its loopback port with the token it wrote at start.
    endpoint: async (workspaceId) => {
      const containers = live.current;
      if (containers === undefined) return undefined;
      await containers.ready;
      const status = containers.status(workspaceId);
      return status?.state === 'running'
        ? { origin: `http://${LOOPBACK_HOST}:${String(status.container.port)}`, token: status.container.token }
        : undefined;
    },
  };
  const unregister = register(provider);
  const { stop, waitForWithdrawals } = followWorkspaceContainers(scope, apiContext, live, invocation, path);
  return async () => {
    stop();
    unregister();
    await waitForWithdrawals();
  };
}
