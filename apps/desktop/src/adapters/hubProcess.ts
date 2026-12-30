import type { ChildProcess, spawn } from 'node:child_process';
import type { createServer } from 'node:net';

import type { BrokerLockOwnership } from '@agimon-ai/po-host-node';
import { DEFAULT_RESTART_POLICY, type RestartPolicy } from '@agimon-ai/po-host-node/restartPolicy';
import type { CloudAccount } from '@agimon-ai/po-identity/desktopAccount';
import { Cause, Effect, Exit, type Path } from 'effect';

import { DesktopLifecycleFailure } from '../dataTypes/desktopErrors';
import type { ComputerUseHost } from '../services/computerUseHost';

async function runPreservingError<A>(effect: Effect.Effect<A, DesktopLifecycleFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause);
  throw failure instanceof DesktopLifecycleFailure ? failure.original : failure;
}
import { headlessArguments, hubArguments, presentationEnvironment } from '../services/hubLaunch';
import type { StartupStage } from '../services/startupStamps';
import type { BrokerLocks, HubLaunchPlan, HubSupervision, RunningHub } from '../types/hub';
import { createChildSupervisor, pause } from './childSupervisor';
import { attachComputerUseHostBridge } from './computerUseHostBridge';
import { attachOrgPluginLibraryBridge } from './orgPluginLibraryBridge';

const HEALTH_TIMEOUT_MS = 10 * 60_000;
const HEALTH_POLL_MS = 150;

/** Whether this process could bind the address itself. */
export async function portIsFree(createProbe: typeof createServer, host: string, port: number): Promise<boolean> {
  return await Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const probe = createProbe();
      probe.once('error', () => resume(Effect.succeed(false)));
      probe.once('listening', () => probe.close(() => resume(Effect.succeed(true))));
      probe.listen(port, host);
    }),
  );
}

/** An unused port from the ephemeral range. */
export async function freePort(createProbe: typeof createServer, host: string): Promise<number> {
  return await runPreservingError(
    Effect.callback<number, DesktopLifecycleFailure>((resume) => {
      const probe = createProbe();
      probe.once('error', (original) => resume(Effect.fail(new DesktopLifecycleFailure({ original }))));
      probe.once('listening', () => {
        const address = probe.address();
        if (address === null || typeof address === 'string') {
          probe.close(() =>
            resume(
              Effect.fail(
                new DesktopLifecycleFailure({ original: new Error('The operating system did not report a port.') }),
              ),
            ),
          );
          return;
        }
        const { port } = address;
        probe.close(() => resume(Effect.succeed(port)));
      });
      probe.listen(0, host);
    }),
  );
}

/** Polls until the check passes; rejects with the signal's reason, or when the startup deadline passes. */
async function waitForHealth(
  check: (signal: AbortSignal) => Promise<boolean>,
  label: string,
  signal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    // No answer yet means the process is still binding or composing its runtime: poll again.
    const ready = await check(AbortSignal.any([signal, AbortSignal.timeout(1_000)])).catch(() => false);
    signal.throwIfAborted();
    if (ready) return;
    await pause(HEALTH_POLL_MS, signal);
  }
  throw new Error(`The ${label} process did not become healthy within ${String(HEALTH_TIMEOUT_MS)}ms.`);
}

/** Uses Electron's background helper as Node so child sessions never become Dock apps. */
export async function nodeRuntimeExecutable(
  paths: Pick<Path.Path, 'resolve' | 'basename' | 'dirname'>,
  mainExecutable: string,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean | Promise<boolean>,
): Promise<string> {
  if (platform !== 'darwin') return mainExecutable;
  const name = paths.basename(mainExecutable);
  const helper = paths.resolve(
    paths.dirname(mainExecutable),
    '..',
    'Frameworks',
    `${name} Helper.app`,
    'Contents',
    'MacOS',
    `${name} Helper`,
  );
  return (await exists(helper)) ? helper : mainExecutable;
}

/** Starts the headless server and the presentation proxy, then keeps each running on its own. */
export async function startHub(
  plan: HubLaunchPlan,
  host: { spawn: typeof spawn; attachElectronBridge(child: ChildProcess): void },
  onNotice: (message: string) => void = () => {},
  computerUseHost?: ComputerUseHost,
  desktopToken?: string,
  restartPolicy: RestartPolicy = DEFAULT_RESTART_POLICY,
  clientMetadata?: () => string | undefined,
  cloudAccount?: () => CloudAccount | undefined,
  startupSignal?: AbortSignal,
  brokerLocks?: BrokerLocks,
  onStartupStage?: (stage: StartupStage) => void,
  supervision: HubSupervision = {},
): Promise<RunningHub> {
  const url = `http://${plan.host}:${String(plan.port)}`;
  const headlessOrigin = `http://${plan.host}:${String(plan.headlessPort)}`;
  const { executable, orgLibraryDir } = plan;
  startupSignal?.throwIfAborted();
  // Ends with a failed startup, an aborted one (Quit), or stop(). Nothing is awaited or restarted after that.
  const lifetime = new AbortController();
  startupSignal?.addEventListener('abort', () => lifetime.abort(startupSignal.reason), { once: true });
  let brokerLock: BrokerLockOwnership | undefined =
    cloudAccount && brokerLocks ? await brokerLocks.acquire(orgLibraryDir) : undefined;
  let computerUseBridge: ReturnType<typeof attachComputerUseHostBridge> | undefined;

  const request = (address: string, signal: AbortSignal, method: 'GET' | 'HEAD' = 'GET'): Promise<Response> => {
    const metadata = clientMetadata?.();
    return fetch(address, {
      method,
      signal,
      redirect: method === 'HEAD' ? 'manual' : 'error',
      headers: metadata ? { 'x-po-client-metadata': metadata } : {},
    });
  };
  const isHealthy = async (origin: string, signal: AbortSignal): Promise<boolean> => {
    const response = await request(`${origin}/api/health`, signal);
    await response.body?.cancel();
    return response.ok;
  };
  // The presentation forwards /api/health to the headless server, so a restarting or hung headless server would make
  // it look dead. Any answer for the page it serves itself proves it is alive.
  const presentationAnswers = async (signal: AbortSignal): Promise<boolean> => {
    await request(`${url}/`, signal, 'HEAD');
    return true;
  };
  const pipeOutput = (child: ChildProcess): void => {
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => onNotice(chunk.trimEnd()));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => onNotice(chunk.trimEnd()));
  };
  const shared = {
    ...supervision,
    signal: lifetime.signal,
    restartPolicy,
    onNotice,
    onStartupFailure: (error: Error) => lifetime.abort(error),
  };

  // The plan fixes the ports and token file, so every respawn is reachable at the same address.
  const headless = createChildSupervisor({
    ...shared,
    name: 'headless',
    label: 'headless server',
    url: headlessOrigin,
    spawn: () => {
      const environment = {
        ...plan.environment,
        PO_SERVER_SUPERVISED: '1',
      };
      return host.spawn(executable, headlessArguments(plan, environment), {
        cwd: plan.cwd,
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc', computerUseHost ? 'pipe' : 'ignore'],
      });
    },
    attach: (child) => {
      pipeOutput(child);
      host.attachElectronBridge(child);
      if (cloudAccount && brokerLock) attachOrgPluginLibraryBridge(child, cloudAccount, brokerLock);
      if (computerUseHost !== undefined) {
        computerUseBridge = attachComputerUseHostBridge(child, computerUseHost, onNotice, desktopToken);
      }
    },
    onDown: () => {
      void computerUseBridge?.close();
      computerUseBridge = undefined;
    },
    waitUntilReady: (signal) =>
      waitForHealth((attempt) => isHealthy(headlessOrigin, attempt), 'headless server', signal),
    isAlive: (signal) => isHealthy(headlessOrigin, signal),
  });
  const presentation = createChildSupervisor({
    ...shared,
    name: 'presentation',
    label: 'web presentation',
    url,
    spawn: () =>
      host.spawn(executable, hubArguments(plan), {
        cwd: plan.cwd,
        env: presentationEnvironment(plan),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    attach: (child) => {
      pipeOutput(child);
      child.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        const message = value as Record<string, unknown>;
        if (message.type === 'po:desktop-launch:ready' && message.version === 1 && child.connected) {
          child.send({
            type: 'po:desktop-launch:authorize',
            version: 1,
            headlessOrigin,
            cloudKey: plan.cloudKey,
          });
        }
      });
    },
    // The first launch also proves the proxy reaches the headless server. A restart must not wait for that server.
    waitUntilReady: (signal, restarted) =>
      waitForHealth(restarted ? presentationAnswers : (attempt) => isHealthy(url, attempt), 'web presentation', signal),
    isAlive: presentationAnswers,
  });

  const stopChildren = async (): Promise<void> => {
    try {
      await computerUseBridge?.close();
    } finally {
      await presentation.stop();
      await headless.stop();
      if (brokerLock) {
        await brokerLocks?.release(orgLibraryDir, brokerLock);
        brokerLock = undefined;
      }
    }
  };
  try {
    lifetime.signal.throwIfAborted();
    await headless.start();
    onStartupStage?.('headless-health-ready');
    await presentation.start();
    onStartupStage?.('presentation-health-ready');
    lifetime.signal.throwIfAborted();
  } catch (error) {
    lifetime.abort(error);
    await stopChildren();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }

  headless.supervise();
  presentation.supervise();
  onNotice(`headless server serving at ${headlessOrigin}`);
  onNotice(`web presentation serving at ${url}`);
  return {
    url,
    owned: true,
    accountChanged: () => {
      const child = headless.child();
      if (child?.connected) child.send({ type: 'po:org-library:changed', version: 1 });
    },
    recheck: () => {
      headless.recheck();
      presentation.recheck();
    },
    stop: async () => {
      lifetime.abort();
      await stopChildren();
    },
  };
}
