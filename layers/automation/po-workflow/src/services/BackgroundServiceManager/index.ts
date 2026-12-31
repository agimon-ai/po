import { getOrThrow, pathExists, writeFileAtomic } from '@agimon-ai/po-core/platform';
/**
 * BackgroundServiceManager
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */
import { Schema as S } from 'effect';
import { Cause, Deferred, Effect, Exit, Layer, Option, Schedule, Semaphore } from 'effect';

import { workflowBoundaryFailure, type WorkflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { errnoCode } from '../../dataTypes/workflowPlatform';
import { ServiceProcessesSchema, type ServiceDef } from '../../schemas/workflowEngine';
import type { Logger, RunningService } from '../workflowEngine/type';
import { dirname, join, resolve, path as hostPath } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { BackgroundServices, WorkflowRuntimeEnv } from '../workflowLayers';
import { createUnmountedWorkflowInvocation, workflowShellOutputEffect } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { escapeShellArg } from '../workflowShell';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const BLUE = '\x1b[34m';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_ENVIRONMENT = 'development';
const SERVICES_FILENAME = 'services.json';
const READY_POLL_INTERVAL = '1 second';
const DEFAULT_READY_TIMEOUT_SECONDS = 30;
const READY_CHECK_TIMEOUT_MS = 5000;

/** ps provides both parts of the identity, so a reused PID is never signalled. */
function serviceIdentity(
  runtime: WorkflowRuntimeContext,
  pid: number,
): { startedAt: string; command: string } | undefined {
  try {
    runtime.workflowHost.signal(pid, 0);
  } catch (error) {
    if (errnoCode(error) === 'ESRCH') return undefined;
    throw error;
  }
  const output = runtime.workflowHost.inspectProcesses('identity', pid).trim();
  if (!output) return undefined;
  const match = /^(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/s.exec(output);
  if (!match) throw new WorkflowExecutionError({ message: `Cannot identify background service process ${pid}` });
  return { startedAt: match[1]!.replace(/\s+/g, ' '), command: match[2]! };
}

/** Fence all persisted groups before a recovered run can start any new work. */
export async function killRunServices(runtime: WorkflowRuntimeContext, runDir: string): Promise<void> {
  const path = join(runDir, SERVICES_FILENAME);
  if (!(await pathExists(runtime.fs, path, runtime.ioContext))) return;
  const services = S.decodeUnknownSync(ServiceProcessesSchema)(
    JSON.parse(getOrThrow(await runtime.fs.readTextFile(path, runtime.ioContext))),
  );
  for (const service of services) {
    const identity = serviceIdentity(runtime, service.pid);
    if (!identity || identity.startedAt !== service.startedAt || identity.command !== service.command) continue;
    if (service.pgid !== service.pid)
      throw new WorkflowExecutionError({ message: `Invalid background service group for ${service.name}` });
    try {
      runtime.workflowHost.signal(-service.pgid, 'SIGKILL');
    } catch (error) {
      if (errnoCode(error) !== 'ESRCH') throw error;
    }
  }
}

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];

async function resolveWorkspaceRoot(runtime: WorkflowRuntimeContext, startPath: string): Promise<string> {
  let currentDir = resolve(runtime.cwd, startPath);

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      if (await pathExists(runtime.fs, join(currentDir, marker), runtime.ioContext)) {
        return currentDir;
      }
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return startPath;
    }

    currentDir = parentDir;
  }
}

export class BackgroundServiceManager {
  private runningServices: RunningService[] = [];
  private readonly invocation: WorkflowInvocation;
  private readonly stopSemaphore = Semaphore.makeUnsafe(1);
  private stopping?: Promise<void>;
  private stopDeferred?: Deferred.Deferred<void, WorkflowBoundaryFailure>;

  constructor(
    private runtime: WorkflowRuntimeContext,
    private logger: Logger,
    invocation?: WorkflowInvocation,
  ) {
    this.invocation = invocation ?? runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  private resolveWorkingDirectory(service: ServiceDef, workflowDir: string): string {
    return resolve(this.runtime.cwd, workflowDir, service['working-directory'] ?? '');
  }

  getRunningServices(): RunningService[] {
    return this.runningServices;
  }

  async startService(
    service: ServiceDef,
    baseEnv: Record<string, string>,
    workflowDir: string,
    dryRun: boolean,
  ): Promise<RunningService | null> {
    const command = service.run;

    if (dryRun) {
      this.logger.info(`    ${BLUE}dry ${RESET}  ${service.name}`);
      this.logger.info(`          ${DIM}$ ${command}${RESET}`);
      return null;
    }

    this.logger.info(`    ${BLUE}start${RESET} ${service.name}`);
    this.logger.info(`          ${DIM}$ ${command}${RESET}`);

    const serviceEnv: Record<string, string> = { ...this.runtime.baseEnvironment, ...baseEnv } as Record<
      string,
      string
    >;
    if (service.env) {
      for (const [key, val] of Object.entries(service.env)) {
        serviceEnv[key] = String(val);
      }
    }

    const workDir = this.resolveWorkingDirectory(service, workflowDir);
    const repositoryPath = await resolveWorkspaceRoot(this.runtime, workDir);
    const environment = serviceEnv.NODE_ENV ?? this.runtime.baseEnvironment.NODE_ENV ?? DEFAULT_ENVIRONMENT;
    const host = service.host ?? DEFAULT_HOST;
    const { registries } = this.runtime.workflowHost;
    if (!registries) throw new WorkflowExecutionError({ message: 'Host registries unavailable' });
    const resourceKey = JSON.stringify([repositoryPath, environment, service['service-type'] ?? 'tool', service.name]);
    const range = service['port-range'];
    let portClaim: Awaited<ReturnType<typeof registries.claimPort>> | undefined;
    if (service.port !== undefined || range) {
      const candidates = new Set<number>();
      if (service.port !== undefined) candidates.add(service.port);
      if (range) for (let port = range.min; port <= range.max; port++) candidates.add(port);
      for (const port of candidates) {
        try {
          portClaim = await registries.claimPort({ resourceKey, port, durable: true });
          break;
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'PO_REGISTRY_CONFLICT')) throw error;
        }
      }
      if (!portClaim)
        throw new WorkflowExecutionError({ message: 'Failed to reserve port for background service ' + service.name });
      const reservedPort = portClaim.port;
      serviceEnv.PORT ??= String(reservedPort);
      serviceEnv.SERVICE_PORT ??= String(reservedPort);
      serviceEnv.HOST ??= host;
      serviceEnv.SERVICE_HOST ??= host;
    }

    const runDir = baseEnv.WORKFLOW_RUN_DIR;
    // Keep the group leader in its shell instead of exec-ing the last command.
    // Its ps identity must stay stable from persistence through recovery.
    const hostedCommand = runDir ? `(\n${command}\n)\nwait` : command;
    let child: ReturnType<WorkflowRuntimeContext['workflowHost']['spawn']>;
    try {
      child = this.runtime.workflowHost.spawn(hostedCommand, [], {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: workDir,
        env: { ...serviceEnv, FORCE_COLOR: '1' },
        shell: this.runtime.workflowHost.shellPath,
        detached: true,
      });
    } catch (error) {
      if (portClaim) await registries.releasePort(portClaim);
      throw error;
    }

    if (child.pid === undefined) {
      if (portClaim) await registries.releasePort(portClaim);

      throw new WorkflowExecutionError({ message: `Failed to spawn background service ${service.name}` });
    }

    if (runDir) {
      try {
        const identity = serviceIdentity(this.runtime, child.pid);
        if (identity) {
          const path = join(runDir, SERVICES_FILENAME);
          const saved = (await pathExists(this.runtime.fs, path, this.runtime.ioContext))
            ? S.decodeUnknownSync(ServiceProcessesSchema)(
                JSON.parse(getOrThrow(await this.runtime.fs.readTextFile(path, this.runtime.ioContext))),
              )
            : [];
          saved.push({ name: service.name, pid: child.pid, pgid: child.pid, ...identity });
          await writeFileAtomic(
            this.runtime.fs,
            path,
            `${JSON.stringify(saved, null, 2)}\n`,
            this.runtime.ioContext,
            hostPath,
          );
        }
      } catch (error) {
        // A service that cannot be fenced after restart must not be left running.
        try {
          this.runtime.workflowHost.signal(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        if (portClaim) await registries.releasePort(portClaim);
        throw error;
      }
    }

    const prefix = `${BLUE}[${service.name}]${RESET}`;
    child.stdout?.on('data', (data: Uint8Array | string) => {
      for (const line of (typeof data === 'string'
        ? data
        : new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(data)
      ).split('\n')) {
        if (line.trim()) this.logger.info(`${prefix} ${line}`);
      }
    });
    child.stderr?.on('data', (data: Uint8Array | string) => {
      for (const line of (typeof data === 'string'
        ? data
        : new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(data)
      ).split('\n')) {
        if (line.trim()) this.logger.error(`${prefix} ${line}`);
      }
    });

    child.on('error', (err) => {
      this.logger.error(`${prefix} Process error: ${err.message}`);
    });

    let lease: Awaited<ReturnType<typeof registries.registerProcess>>;
    try {
      lease = await registries.registerProcess({
        resourceKey,
        pid: child.pid,
        durable: true,
        portClaim,
        commandSummary: service.name,
        metadata: { workingDirectory: workDir, readyCheck: service['ready-check'] },
      });
    } catch (error) {
      try {
        this.runtime.workflowHost.signal(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      if (portClaim) await registries.releasePort(portClaim);
      throw new WorkflowExecutionError({
        message:
          error instanceof Error ? error.message : 'Failed to register process for background service ' + service.name,
      });
    }
    const release = async () => {
      await registries.signalProcess(lease, 'SIGTERM', true);
      await registries.releaseProcess(lease);
      if (portClaim) await registries.releasePort(portClaim);
    };
    const runningSvc: RunningService = { name: service.name, process: child, env: serviceEnv, release };
    this.runningServices.push(runningSvc);
    return runningSvc;
  }

  /** Effect-native readiness polling backed by Schedule.spaced and Effect.timeoutOption. */
  waitForServiceReadyEffect(
    service: ServiceDef,
    workflowDir: string,
    baseEnv: Record<string, string>,
    shouldAbort?: () => boolean,
  ): Effect.Effect<boolean> {
    const { runtime, logger, runningServices } = this;
    const resolveWorkingDirectory = this.resolveWorkingDirectory.bind(this);
    return Effect.gen(function* () {
      if (!service['ready-check'] || typeof service['ready-check'] !== 'string') return true;

      const timeoutSeconds = service['ready-timeout'] || DEFAULT_READY_TIMEOUT_SECONDS;
      const timeoutMs = timeoutSeconds * 1000;
      const checkCmd = service['ready-check'];
      const workDir = resolveWorkingDirectory(service, workflowDir);
      const runningService = runningServices.find((entry) => entry.name === service.name);
      const readyEnv = runningService?.env ?? ({ ...runtime.baseEnvironment, ...baseEnv } as Record<string, string>);
      const command = `${escapeShellArg(runtime.workflowHost.shellPath)} -c ${escapeShellArg(checkCmd)}`;

      logger.info(`    ${DIM}wait${RESET}  Waiting for ${service.name} to be ready...`);

      type PollOutcome = 'ready' | 'aborted';

      const checkOnce: Effect.Effect<PollOutcome, 'not_ready'> = Effect.gen(function* () {
        if (shouldAbort?.()) return 'aborted' as const;
        const result = yield* workflowShellOutputEffect(runtime, command, {
          cwd: workDir,
          environment: readyEnv,
          timeoutMs: READY_CHECK_TIMEOUT_MS,
        }).pipe(Effect.exit);
        if (Exit.isSuccess(result)) {
          logger.info(`    ${GREEN}ready${RESET} ${service.name}`);
          return 'ready' as const;
        }
        if (Cause.hasInterruptsOnly(result.cause)) {
          return yield* Effect.interrupt;
        }
        if (shouldAbort?.()) return 'aborted' as const;
        return yield* Effect.fail('not_ready' as const);
      });

      const polled = yield* checkOnce.pipe(
        Effect.retry(Schedule.spaced(READY_POLL_INTERVAL)),
        Effect.timeoutOption(timeoutMs),
        Effect.orElseSucceed(() => Option.none<PollOutcome>()),
      );

      if (Option.isSome(polled)) {
        return polled.value === 'ready';
      }

      if (shouldAbort?.()) {
        return false;
      }

      logger.error(`    ${RED}timeout${RESET} ${service.name} not ready after ${timeoutSeconds}s`);
      return false;
    });
  }

  async waitForServiceReady(
    service: ServiceDef,
    workflowDir: string,
    baseEnv: Record<string, string>,
    shouldAbort?: () => boolean,
  ): Promise<boolean> {
    return runWorkflowBoundary(
      this.invocation,
      'background_service_ready',
      this.waitForServiceReadyEffect(service, workflowDir, baseEnv, shouldAbort),
    );
  }

  /** Effect-native deduplicated stop using Deferred and a binary Semaphore. */
  readonly stopAllEffect: Effect.Effect<void, WorkflowBoundaryFailure> = Effect.suspend(() => {
    if (this.stopDeferred) {
      return Deferred.await(this.stopDeferred);
    }
    const deferred = Deferred.makeUnsafe<void, WorkflowBoundaryFailure>();
    this.stopDeferred = deferred;
    return this.stopSemaphore
      .withPermit(
        Effect.tryPromise({
          try: () => this.stopRunningServices(),
          catch: workflowBoundaryFailure,
        }),
      )
      .pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            this.stopDeferred = undefined;
            this.stopping = undefined;
            Deferred.doneUnsafe(deferred, exit);
          }),
        ),
      );
  });

  stopAll(): Promise<void> {
    this.stopping ??= runWorkflowBoundary(this.invocation, 'background_service_stop', this.stopAllEffect);
    return this.stopping;
  }

  private async stopRunningServices(): Promise<void> {
    if (this.runningServices.length === 0) return;

    this.logger.info(`\n  ${BLUE}${BOLD}pre${RESET} ${BOLD}Stopping services${RESET}`);
    this.logger.info(`  ${'─'.repeat(50)}`);

    for (const svc of this.runningServices) {
      if (!svc.process.killed && svc.process.pid) {
        this.logger.info(`    ${DIM}stop${RESET}  ${svc.name} (pid ${svc.process.pid})`);
      }

      if (svc.release) {
        try {
          await svc.release();
          continue;
        } catch (error) {
          this.logger.warn(
            `    ${RED}warn${RESET}  Failed registry cleanup for ${svc.name}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      if (!svc.process.killed && svc.process.pid) {
        try {
          this.runtime.workflowHost.signal(-svc.process.pid, 'SIGTERM');
        } catch {
          svc.process.kill('SIGTERM');
        }
      }
    }

    this.runningServices = [];
  }
}

export const BackgroundServicesLayer = (logger: Logger, invocation?: WorkflowInvocation) =>
  Layer.effect(
    BackgroundServices,
    Effect.gen(function* () {
      return new BackgroundServiceManager(yield* WorkflowRuntimeEnv, logger, invocation);
    }),
  );
