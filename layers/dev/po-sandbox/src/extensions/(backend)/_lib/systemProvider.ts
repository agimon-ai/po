import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, withAbortSignal, type Shell } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import { Effect, Exit, type Path } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { freeLoopbackPort } from '../../../services/loopbackPort';
import type { CommandResult } from '../../../services/processIdentity/type';
import { sha256 } from '../../../services/sandboxDigest';
import { createSandboxProcessHost } from '../../../services/sandboxProcessHost';
import { SYSTEM_PROVIDER_ID, SystemSandboxes } from '../../../services/systemSandbox';
import type { SystemSandboxOptions } from '../../../services/systemSandbox/type';
import { followPlatform } from './followPlatform';

const PROVIDER_PRIORITY = 10;
const SERVER_DIRECTORY = 'server';
const WORKSPACES_FILE = 'workspaces.json';
const TOKEN_BYTES = 32;
const PROBE_TIMEOUT_MS = 2_000;

function definedEnvironment(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** Runs argv through `po/shell` with the hub's admitted environment, collecting its output. */
function shellRunner(shell: Shell, environment: Readonly<Record<string, string | undefined>>) {
  const env = definedEnvironment(environment);
  return async (argv: readonly string[], signal?: AbortSignal): Promise<CommandResult> => {
    let stdout = '';
    let stderr = '';
    const result = await shell.exec(
      [...argv],
      {
        env,
        inheritEnv: false,
        onOutput: (text, _context, { stream }) => {
          if (stream === 'stdout') stdout += text;
          else stderr += text;
        },
      },
      signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
    );
    if (!result.ok) throw result.error;
    return { exitCode: result.value.exitCode, stdout, stderr };
  };
}

function createProbe(invocation: PoInvocation['Service']) {
  return async (port: number, probePath: string, token?: string, signal?: AbortSignal): Promise<number | undefined> => {
    const combined = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
      : AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const request =
      token === undefined
        ? HttpClientRequest.get(`http://127.0.0.1:${String(port)}${probePath}`)
        : HttpClientRequest.get(`http://127.0.0.1:${String(port)}${probePath}`, {
            headers: { 'x-po-token': token },
          });
    const exit = await invocation.runExit(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(request);
        return response.status;
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
      { signal: combined },
    );
    return Exit.isSuccess(exit) ? exit.value : undefined;
  };
}

interface LiveSystem {
  current: SystemSandboxes | undefined;
  readonly listeners: Set<() => void>;
  changed(): void;
}

/** How a process-sandbox provider registers: its identity and the lifecycle it builds from shared options. */
export interface ProcessProvider {
  readonly id: string;
  readonly label: string;
  readonly priority: number;
  create(options: SystemSandboxOptions): SystemSandboxes;
}

function followSystemSandboxes(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  live: LiveSystem,
  provider: ProcessProvider,
  invocation: PoInvocation['Service'],
  path: Path.Path,
) {
  return followPlatform(scope, (fs, shell) => {
    const environment = apiContext.environment ?? {};
    const homeDirectory = apiContext.homeDirectory;
    if (homeDirectory === undefined) throw new Error(`The ${provider.label} sandbox needs the configured server home.`);
    const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
    const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
    const moduleLoader = scope.resolve(PO_MODULE_LOADER_CONTRACT);
    if (hostRuntime === undefined || hostProcess === undefined || moduleLoader === undefined) {
      throw new Error(`The ${provider.label} sandbox requires host runtime, process, and module loader services.`);
    }
    const sandboxes = provider.create({
      fs,
      host: createSandboxProcessHost({ hostRuntime, hostProcess, moduleLoader }),
      run: shellRunner(shell, environment),
      environment: { ...environment, HOME: environment.HOME ?? homeDirectory },
      poHome: poHomeDirectory(homeDirectory, environment, path),
      workspacesFile: path.join(piAgentDirectory(environment, homeDirectory, path), SERVER_DIRECTORY, WORKSPACES_FILE),
      ...(apiContext.distribution === undefined ? {} : { distribution: apiContext.distribution }),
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
        if (hostProcess.setFileMode === undefined) {
          return Promise.reject(new Error('Host process file mode service is not available on this runtime.'));
        }
        return hostProcess.setFileMode(filePath, mode);
      },
      probe: createProbe(invocation),
      invocation,
      path,
      sha256,
      onNotice: (message) => apiContext.onNotice(message),
    });
    live.current = sandboxes;
    const stopListening = sandboxes.onChange(() => live.changed());
    live.changed();
    // Sandboxes keep running for the next hub to adopt; only the clean-stop hook stops them.
    return () => {
      stopListening();
      if (live.current === sandboxes) live.current = undefined;
      sandboxes.dispose();
      live.changed();
    };
  });
}

/** Registers the `system` provider: Seatbelt on macOS, bwrap on Linux, honestly unavailable elsewhere. */
export function registerSystemProvider(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  register: (provider: PoWorkspaceSandboxProvider) => () => void,
  invocation: PoInvocation['Service'],
  path: Path.Path,
): () => void {
  return registerProcessProvider(
    scope,
    apiContext,
    register,
    {
      id: SYSTEM_PROVIDER_ID,
      label: 'System',
      priority: PROVIDER_PRIORITY,
      create: (options) => new SystemSandboxes(options),
    },
    invocation,
    path,
  );
}

/** Registers a provider whose sandboxes are detached host processes under the system profile. */
export function registerProcessProvider(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  register: (provider: PoWorkspaceSandboxProvider) => () => void,
  provider: ProcessProvider,
  invocation: PoInvocation['Service'],
  path: Path.Path,
): () => void {
  const live: LiveSystem = {
    current: undefined,
    listeners: new Set(),
    changed() {
      for (const listener of live.listeners) listener();
    },
  };
  const notRunning = `The ${provider.label} sandbox is not running.`;
  const unregister = register({
    id: provider.id,
    label: provider.label,
    priority: provider.priority,
    onCleanStop: async () => {
      await live.current?.stopAll();
    },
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
    start: async (workspace) => {
      const sandboxes = live.current;
      if (sandboxes === undefined) throw new Error(notRunning);
      await sandboxes.start(workspace);
    },
    stop: async (workspaceId) => {
      await live.current?.stop(workspaceId);
    },
    sessionHome: async (workspaceId) => {
      const sandboxes = live.current;
      if (sandboxes === undefined) throw new Error(notRunning);
      return sandboxes.sessionHome(workspaceId);
    },
    // Re-verifies on every dial that the sandbox's own processes still hold the port before the token leaves.
    endpoint: async (workspaceId) => live.current?.endpoint(workspaceId),
  });
  const stop = followSystemSandboxes(scope, apiContext, live, provider, invocation, path);
  return () => {
    stop();
    unregister();
  };
}
