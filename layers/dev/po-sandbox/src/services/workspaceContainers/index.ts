import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readTextIfExists,
  removePath,
  withAbortSignal,
} from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Deferred, Effect, Exit, Semaphore, type Path } from 'effect';

import { WORKSPACE_CONTAINERS_SERVICE } from '../../constants/sandbox';
import { SandboxError } from '../../dataTypes/sandboxErrors';
import { type RunningBroker, startBroker } from '../brokerHost';
import { containerDomains, containerPresets } from '../containerConfig';
import type { ContainerConfig } from '../containerConfig/type';
import { firstLine } from '../containerEngine';
import { sha256 } from '../sandboxDigest';
import { isSandboxCliVersion, sandboxDockerfile } from '../sandboxImage';
import { sandboxImageTag } from '../sandboxImageTag';
import { AvailabilityPass, hostCall, runSandbox, WorkspaceChanges } from '../sandboxLifecycle';
import {
  clearStaleLocks,
  prepareSandboxHome,
  prepareShelf,
  SANDBOX_CONFIG_DIRECTORY,
  SEED_FILES,
  tokenFile,
  workspacesForProvider,
  writeToken,
} from '../sandboxStorage';
import type { SandboxStorageDeps } from '../sandboxStorage/type';
import {
  CONTAINER_HOST_ARTIFACTS_PATH,
  HOST_ARTIFACTS_ENV,
  containerName,
  OWNER_LABEL,
  PORT_LABEL,
  VOLUME_SUBDIRECTORIES,
  WORKSPACE_LABEL,
  workspaceKey,
  type WorkspaceKey,
  volumePrimePlan,
  workspacePlan,
} from '../workspacePlan';
import type { WorkspacePlanWorkspace, WorkspaceSeedFile } from '../workspacePlan/type';
import type {
  WorkspaceContainer,
  WorkspaceContainersApi,
  WorkspaceContainersAvailability,
  WorkspaceContainersOptions,
  WorkspaceContainerStatus,
} from './type';

/** The provider id a workspace record names to run in a container. */
export const CONTAINER_PROVIDER_ID = 'container';
export const CLI_VERSION_REQUIRED = 'Workspace containers require an exact public Po CLI version from the host.';
const PACKAGE_MANIFEST = 'package.json';
const HUB_ID_LENGTH = 16;
const RUNNING = 'running';
const DOCKERFILE = 'Dockerfile';
/** How often an unavailable engine is checked again, until it is available. */
export const RECHECK_MS = 30_000;
/**
 * Container boots one host runs at once, across its workspaces.
 * ponytail: a fixed guess, not measured; make it configurable if many-workspace hosts start too slowly.
 */
export const SANDBOX_BOOT_CONCURRENCY = 2;

/** A gate that runs at most `permits` jobs at once, admitting waiters in arrival order. */
export function bootLimit(permits: number): <T>(work: () => Promise<T>) => Promise<T> {
  const gate = Semaphore.makeUnsafe(permits);
  return (work) =>
    runAtBoundary(
      gate.withPermits(1)(
        Effect.tryPromise({
          try: work,
          catch: (cause) => new Cause.UnknownError(cause),
        }),
      ),
    );
}

interface ListedContainer {
  readonly id: string;
  readonly running: boolean;
  readonly port: number | undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(prefix: string, result: { stdout: string; stderr: string }): Error {
  const detail = firstLine(result.stderr) || firstLine(result.stdout);
  return new SandboxError({ message: detail ? `${prefix}: ${detail}` : `${prefix}.` });
}

/** Records naming the container provider; anything malformed is skipped, as the host registry skips it. */
export function containerWorkspaces(path: Path.Path, raw: string): WorkspacePlanWorkspace[] {
  return workspacesForProvider(path, raw, CONTAINER_PROVIDER_ID);
}

/** The `name` of a package.json, or undefined when it has none or cannot be parsed. */
function manifestName(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { name?: unknown };
    return typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : undefined;
  } catch {
    // Not a package folder Po can name: the caller leaves the path out and says so.
    return undefined;
  }
}

/** Only concurrent callers share an attempt. Recheck mutable engine state on each subsequent switch. */
function shareAttempt<A, E>(operation: Effect.Effect<A, E>, retainSuccess = false) {
  let pending: Deferred.Deferred<A, E> | undefined;
  return Effect.suspend(() => {
    if (pending) return Deferred.await(pending);
    const flight = Deferred.makeUnsafe<A, E>();
    pending = flight;
    return operation.pipe(
      Effect.onExit((exit) => {
        if (!retainSuccess || Exit.isFailure(exit)) pending = undefined;
        return Deferred.done(flight, exit);
      }),
    );
  });
}

/**
 * Per-workspace containers for the hub. At hub start it checks the engine, then in the background adopts every
 * container this hub already runs for a sandboxed workspace (by its `po.owner` and `po.workspace` labels) and
 * starts the rest. An unavailable engine is checked again every 30 s and before switch-on. Containers outlive
 * the hub process: a reload or idle restart takes compatible containers back instead of interrupting their
 * turns. Incompatible containers are replaced only once the new image is ready.
 *
 * The host never touches `P` while a container for that workspace runs; stale locks are cleared only once no
 * container for the workspace is running.
 */
export class WorkspaceContainers implements WorkspaceContainersApi {
  private readonly pass: AvailabilityPass;
  private readonly changes = new WorkspaceChanges();
  readonly #image = shareAttempt(this.prepareImage());
  readonly #engineCheck = shareAttempt(hostCall(() => this.checkEngine(this.signal)));
  // The host identity is fixed for this binding. Never retain a failed uname/id probe.
  readonly #user = shareAttempt(
    hostCall(() => this.options.containerUser(this.signal)),
    true,
  );
  private state: WorkspaceContainersAvailability = { state: 'checking' };
  private readonly statuses = new Map<string, WorkspaceContainerStatus>();
  private readonly brokers = new Map<string, RunningBroker>();
  private readonly lifetime = new AbortController();
  private readonly context = withAbortSignal(this.lifetime.signal, BACKGROUND_CONTEXT);
  readonly #storage: SandboxStorageDeps;
  private readonly listeners = new Set<() => void>();
  private hub: { readonly id: string; readonly poHome: string } | undefined;

  constructor(
    private readonly options: WorkspaceContainersOptions,
    private readonly checkEngine: (
      signal: AbortSignal,
    ) => Promise<{ available: true } | { available: false; reason: string }>,
  ) {
    this.#storage = {
      path: options.path,
      fs: options.fs,
      context: this.context,
      setMode: (file, mode) => options.setMode(file, mode),
    };
    this.pass = new AvailabilityPass(options.invocation, this.lifetime.signal, this.startAll(), (error) => {
      this.setState({ state: 'unavailable', reason: message(error) });
      this.options.onNotice(`Workspace containers: ${message(error)}`);
    });
  }

  /** The latest pass: the hub-start one, or a re-check of an unavailable engine. */
  get ready(): Promise<void> {
    return this.pass.ready;
  }

  availability(): WorkspaceContainersAvailability {
    return this.state;
  }

  status(workspaceId: string): WorkspaceContainerStatus | undefined {
    return this.statuses.get(workspaceId);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(workspace: WorkspacePlanWorkspace): Promise<void> {
    return runSandbox(
      this.options.invocation,
      this.lifetime.signal,
      Effect.gen({ self: this }, function* () {
        // Never hold the workspace permit across a pass: the pass itself may need to boot this id.
        yield* this.pass.wait;
        if (this.state.state === 'unavailable') yield* hostCall(() => this.pass.run());
        return yield* this.changes.serialize(
          workspace.id,
          Effect.gen({ self: this }, function* () {
            if (this.state.state === 'unavailable')
              return yield* Effect.fail(new SandboxError({ message: this.state.reason }));
            const check = this.#engineCheck;
            const engine = yield* check;
            if (!engine.available) {
              this.setState({ state: 'unavailable', reason: engine.reason });
              this.pass.schedule(this.options.recheckMs ?? RECHECK_MS);
              return yield* Effect.fail(new SandboxError({ message: engine.reason }));
            }
            this.setStatus(workspace.id, { state: 'starting' });
            const image = yield* this.#image.pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  this.setStatus(workspace.id, { state: 'failed', reason: message(error) });
                }),
              ),
            );
            yield* this.#ensure(workspace, image);
            const status = this.statuses.get(workspace.id);
            if (status?.state !== 'running')
              return yield* Effect.fail(
                new SandboxError({ message: status?.state === 'failed' ? status.reason : 'Not started.' }),
              );
          }),
        );
      }),
    );
  }

  sessionHome(workspaceId: string): Promise<string> {
    return runSandbox(
      this.options.invocation,
      this.lifetime.signal,
      Effect.gen({ self: this }, function* () {
        const { poHome } = yield* hostCall(() => this.#owner());
        const key = yield* hostCall(() => workspaceKey(workspaceId));
        return yield* hostCall(() => prepareSandboxHome(this.#storage, poHome, key, []));
      }),
    );
  }

  /**
   * An engine that cannot be reached runs no container of ours, so the workspace counts as stopped: switching it off
   * must not strand its sessions exactly when containers are unusable.
   */
  stop(workspaceId: string): Promise<void> {
    return runSandbox(
      this.options.invocation,
      this.lifetime.signal,
      Effect.andThen(this.pass.wait, this.stopWorkspace(workspaceId)),
    );
  }

  private stopWorkspace(workspaceId: string) {
    return this.changes.serialize(
      workspaceId,
      Effect.gen({ self: this }, function* () {
        const { id: owner } = yield* hostCall(() => this.#owner());
        const stopped = yield* Effect.result(
          Effect.gen({ self: this }, function* () {
            const listed = yield* hostCall(() => this.#find(owner, workspaceId));
            if (listed?.running) {
              const result = yield* hostCall(() => this.options.engine.run(['stop', listed.id], this.signal));
              if (result.exitCode !== 0)
                return yield* Effect.fail(failure('Stopping the container for ' + workspaceId + ' failed', result));
            }
          }),
        );
        if (stopped._tag === 'Failure') {
          const check = this.#engineCheck;
          const engine = yield* check;
          if (engine.available) return yield* Effect.fail(stopped.failure);
          this.options.onNotice('Workspace container for ' + workspaceId + ' counts as stopped: ' + engine.reason);
        }
        const broker = this.brokers.get(workspaceId);
        if (broker) {
          this.brokers.delete(workspaceId);
          yield* hostCall(() => broker.stop().catch(() => undefined));
        }
        this.setStatus(workspaceId, undefined);
      }),
    );
  }

  stopAll(): Promise<void> {
    return runSandbox(
      this.options.invocation,
      this.signal,
      Effect.gen({ self: this }, function* () {
        yield* this.pass.wait;
        yield* Effect.forEach([...this.statuses.keys()], (id) => this.stopWorkspace(id), {
          concurrency: SANDBOX_BOOT_CONCURRENCY,
          discard: true,
        });
      }),
    );
  }

  /** Ends background work. Running containers keep running, for the next hub start to adopt. */
  dispose(): void {
    this.lifetime.abort(new SandboxError({ message: 'The workspace container service was disposed.' }));
    for (const broker of this.brokers.values()) {
      void broker.stop().catch(() => undefined);
    }
    this.brokers.clear();
  }

  private setState(state: WorkspaceContainersAvailability): void {
    const same =
      state.state === this.state.state &&
      (state.state !== 'unavailable' || (this.state.state === 'unavailable' && state.reason === this.state.reason));
    if (same) return;
    this.state = state;
    this.changed();
  }

  private setStatus(workspaceId: string, status: WorkspaceContainerStatus | undefined): void {
    if (status === undefined) this.statuses.delete(workspaceId);
    else this.statuses.set(workspaceId, status);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.options.onNotice(`Workspace container status listener failed: ${message(error)}`);
      }
    }
  }

  private get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  private startAll() {
    return Effect.gen({ self: this }, function* () {
      const check = this.#engineCheck;
      const engine = yield* check;
      if (this.signal.aborted) return;
      if (!engine.available) {
        this.setState({ state: 'unavailable', reason: engine.reason });
        this.pass.schedule(this.options.recheckMs ?? RECHECK_MS);
        return;
      }
      const version = this.options.distribution?.version;
      if (version === undefined || !isSandboxCliVersion(version)) {
        this.setState({ state: 'unavailable', reason: CLI_VERSION_REQUIRED });
        return;
      }
      this.setState({ state: 'available' });
      const raw = yield* hostCall(() => readTextIfExists(this.options.fs, this.options.workspacesFile, this.context));
      const workspaces = raw === undefined ? [] : containerWorkspaces(this.options.path, raw);
      if (workspaces.length === 0) return;
      for (const workspace of workspaces) this.setStatus(workspace.id, { state: 'starting' });
      const image = yield* this.#image.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            for (const workspace of workspaces)
              this.setStatus(workspace.id, { state: 'failed', reason: message(error) });
          }),
        ),
      );
      yield* Effect.forEach(
        workspaces,
        (workspace) => this.changes.serialize(workspace.id, this.#ensure(workspace, image)),
        {
          concurrency: SANDBOX_BOOT_CONCURRENCY,
          discard: true,
        },
      );
    });
  }

  #ensure(workspace: WorkspacePlanWorkspace, image: string) {
    const { bootGate } = this.options;
    const boot = bootGate
      ? hostCall(() =>
          bootGate(() => runSandbox(this.options.invocation, this.signal, this.startOrAdopt(workspace, image))),
        )
      : this.startOrAdopt(workspace, image);
    return boot.pipe(
      Effect.match({
        onSuccess: (value) => this.setStatus(workspace.id, { state: 'running', container: value }),
        onFailure: (error) => {
          this.setStatus(workspace.id, { state: 'failed', reason: message(error) });
          this.options.onNotice(`Workspace container for ${workspace.id}: ${message(error)}`);
        },
      }),
    );
  }

  /**
   * The real path of the Po home, which every host path below derives from (workspace roots are real paths too,
   * so the plan's deny list compares like with like), and a stable hub id: a digest of that path, so two Po homes
   * never adopt each other's containers.
   */
  async #owner(): Promise<{ readonly id: string; readonly poHome: string }> {
    if (this.hub !== undefined) return this.hub;
    const poHome = getOrThrow(await this.options.fs.canonicalPath(this.options.poHome, this.context));
    this.hub = { id: (await sha256(poHome)).slice(0, HUB_ID_LENGTH), poHome };
    return this.hub;
  }

  private prepareImage() {
    return Effect.gen({ self: this }, function* () {
      const { engine, fs, distribution } = this.options;
      if (distribution === undefined) return yield* Effect.fail(new SandboxError({ message: CLI_VERSION_REQUIRED }));
      const dockerfile = sandboxDockerfile(distribution.version);
      const tag = yield* hostCall(() => sandboxImageTag(dockerfile));
      const inspect = hostCall(() => engine.run(['image', 'inspect', '--format', '{{.Id}}', tag], this.signal));
      const cached = yield* inspect;
      if (cached.exitCode === 0 && cached.stdout.trim() !== '') return cached.stdout.trim();
      this.options.onNotice('Building the workspace container image ' + tag + '. The first build takes a few minutes.');
      yield* Effect.acquireUseRelease(
        hostCall(async () => getOrThrow(await fs.createTempDir('po-sandbox-image-', BACKGROUND_CONTEXT))),
        (buildContext) =>
          Effect.gen({ self: this }, function* () {
            yield* hostCall(async () =>
              getOrThrow(
                await fs.writeFile(this.options.path.join(buildContext, DOCKERFILE), dockerfile, this.context),
              ),
            );
            const result = yield* Effect.uninterruptible(
              hostCall(() => engine.run(['build', '-t', tag, buildContext], this.signal)),
            );
            if (result.exitCode !== 0)
              return yield* Effect.fail(failure('Building the workspace container image failed', result));
          }),
        (buildContext) => hostCall(() => removePath(fs, buildContext, BACKGROUND_CONTEXT)),
      );
      const built = yield* inspect;
      const image = built.stdout.trim();
      if (built.exitCode !== 0 || image === '')
        return yield* Effect.fail(failure('Inspecting the built workspace container image failed', built));
      return image;
    });
  }

  async #find(owner: string, workspaceId: string): Promise<ListedContainer | undefined> {
    const result = await this.options.engine.run(
      [
        'ps',
        '-a',
        // Full ids, as `run` prints them, so an adopted container keeps the id it started with.
        '--no-trunc',
        '--filter',
        `label=${OWNER_LABEL}=${owner}`,
        '--filter',
        `label=${WORKSPACE_LABEL}=${workspaceId}`,
        '--format',
        `{{.ID}}\t{{.State}}\t{{.Label "${PORT_LABEL}"}}`,
      ],
      this.signal,
    );
    if (result.exitCode !== 0) throw failure('Listing workspace containers failed', result);
    const listed = result.stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [id = '', state = '', port = ''] = line.trim().split('\t');
        const parsed = Number(port);
        return { id, running: state === RUNNING, port: Number.isInteger(parsed) && parsed > 0 ? parsed : undefined };
      });
    return listed.find((container) => container.running) ?? listed[0];
  }

  private startOrAdopt(workspace: WorkspacePlanWorkspace, image: string): Effect.Effect<WorkspaceContainer, Error> {
    return Effect.gen({ self: this }, function* () {
      this.signal.throwIfAborted();
      const { engine, fs } = this.options;
      const { id: owner, poHome } = this.hub ?? (yield* hostCall(() => this.#owner()));
      const { shelf: hostArtifactsDirectory, agentDirectory } = yield* hostCall(() =>
        prepareShelf(this.#storage, this.options.environment),
      );
      const key = yield* hostCall(() => workspaceKey(workspace.id));
      const tokenFilePath = tokenFile(this.options.path, poHome, key);
      const listed = yield* hostCall(() => this.#find(owner, workspace.id));
      const name = containerName(key);
      if (listed?.running && listed.port !== undefined) {
        const token = yield* hostCall(() => readTextIfExists(fs, tokenFilePath, this.context));
        if (
          token !== undefined &&
          token.trim() !== '' &&
          (yield* hostCall(() => this.#isCompatible(listed.id, image, hostArtifactsDirectory)))
        )
          return {
            workspaceId: workspace.id,
            containerId: listed.id,
            name,
            port: listed.port,
            token: token.trim(),
            adopted: true,
          };
      }
      // A stopped, incompatible or unreachable container: replace it. Named volumes keep their data.
      if (listed !== undefined) {
        const removed = yield* hostCall(() => engine.run(['rm', '-f', listed.id], this.signal));
        if (removed.exitCode !== 0)
          return yield* Effect.fail(failure(`Removing the old container for ${workspace.id} failed`, removed));
      }
      // No container for this workspace runs now, so nothing holds the locks under P.
      // Mount points made here belong to the host user, not to the engine.
      const sandbox = yield* hostCall(async () => {
        const home = await prepareSandboxHome(this.#storage, poHome, key, VOLUME_SUBDIRECTORIES);
        await clearStaleLocks(this.#storage, home);
        return home;
      });
      const resolveUser = this.#user;
      const user = yield* resolveUser;
      // A new named volume copies its mount point from the image; the image's world-writable seed folders make the
      // runtime and git volumes writable for the container user, as `/po-home` is.
      const primed = yield* hostCall(() => engine.run(volumePrimePlan(key, image, user), this.signal));
      if (primed.exitCode !== 0)
        return yield* Effect.fail(failure(`Preparing the volumes for ${workspace.id} failed`, primed));
      const { token, seedFiles } = yield* hostCall(async () => {
        const token = await writeToken(this.#storage, tokenFilePath, this.options.createToken());
        const seedFiles = await this.#seedFiles(poHome, workspace.id, key);
        if (seedFiles.length > 0) await this.#placeSeedMountPoints(sandbox, seedFiles);
        return { token, seedFiles };
      });
      const allocatedPort = yield* hostCall(() => this.options.allocatePort());
      let broker: RunningBroker | undefined;
      if (this.options.credentialBroker?.enabled) {
        const customStartBroker = this.options.credentialBroker.startBroker;
        const timingSafeEqual = this.options.timingSafeEqual;
        const platform = this.options.platform;
        const createHttpProxyServer = this.options.createHttpProxyServer;
        const brokerOptions = {
          path: this.options.path,
          fs: this.options.fs,
          setMode: (filePath: string, mode: number) => this.options.setMode(filePath, mode),
          environment: this.options.environment,
          forceLoopback: this.options.credentialBroker?.forceLoopback,
          onDenied: (reason: string) =>
            this.options.onNotice(`Credential broker denied request for ${workspace.id}: ${reason}`),
        };
        if (customStartBroker) {
          broker = yield* hostCall(() =>
            customStartBroker({
              ...brokerOptions,
              ...(timingSafeEqual === undefined ? {} : { timingSafeEqual }),
              ...(platform === undefined ? {} : { platform }),
              ...(createHttpProxyServer === undefined ? {} : { createHttpProxyServer }),
            }),
          );
        } else if (timingSafeEqual === undefined) {
          return yield* Effect.fail(
            new SandboxError({
              message: `Credential broker for workspace ${workspace.id} requires HostCrypto.timingSafeEqual.`,
            }),
          );
        } else if (platform === undefined) {
          return yield* Effect.fail(
            new SandboxError({
              message: `Credential broker for workspace ${workspace.id} requires HostProcess.platform.`,
            }),
          );
        } else if (createHttpProxyServer === undefined) {
          return yield* Effect.fail(
            new SandboxError({
              message: `Credential broker for workspace ${workspace.id} requires HostNetwork.createHttpProxyServer.`,
            }),
          );
        } else {
          broker = yield* hostCall(() =>
            startBroker({ ...brokerOptions, timingSafeEqual, platform, createHttpProxyServer }),
          );
        }
        if (!broker && this.options.credentialBroker.required) {
          return yield* Effect.fail(
            new SandboxError({
              message: `Credential broker is required for workspace ${workspace.id} but no brokerable credentials were available.`,
            }),
          );
        }
      }
      const stopStartedBroker = async () => {
        if (broker) await broker.stop().catch(() => undefined);
      };
      const argsResult = yield* Effect.result(
        Effect.try({
          try: () =>
            workspacePlan(
              this.options.path,
              { ...workspace, key },
              {
                hubId: owner,
                image,
                port: allocatedPort,
                poHome,
                sandboxDirectory: sandbox,
                agentDirectory,
                hostArtifactsDirectory,
                seedFiles,
                tokenFile: tokenFilePath,
                user,
                broker,
                environment: broker ? this.options.environment : undefined,
              },
            ),
          catch: (cause) =>
            cause instanceof SandboxError
              ? cause
              : new SandboxError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
        }),
      );
      if (argsResult._tag === 'Failure') {
        yield* hostCall(stopStartedBroker);
        return yield* Effect.fail(argsResult.failure);
      }
      const args = argsResult.success;
      const started = yield* hostCall(() => engine.run(args, this.signal));
      if (started.exitCode !== 0) {
        yield* hostCall(stopStartedBroker);
        return yield* Effect.fail(failure(`Starting the container for ${workspace.id} failed`, started));
      }
      if (broker) {
        const previous = this.brokers.get(workspace.id);
        if (previous) yield* hostCall(() => previous.stop().catch(() => undefined));
        this.brokers.set(workspace.id, broker);
      }
      const port = Number(args[args.indexOf('--web') + 1]);
      return {
        workspaceId: workspace.id,
        containerId: started.stdout.trim(),
        name,
        port,
        token,
        adopted: false,
        brokeredProviders: broker?.providers,
      };
    });
  }

  /** Inspect the actual contract before adoption; old containers are replaced without removing volumes. */
  async #isCompatible(containerId: string, image: string, source: string): Promise<boolean> {
    const inspected = await this.options.engine.run(['inspect', containerId], this.signal);
    if (inspected.exitCode !== 0) throw failure('Inspecting the workspace container failed', inspected);
    try {
      const records = JSON.parse(inspected.stdout) as {
        Image?: string;
        Mounts?: { Type?: string; Source?: string; Destination?: string; RW?: boolean }[];
        Config?: { Env?: string[] };
      }[];
      const record = records[0];
      return (
        record?.Image?.replace(/^sha256:/u, '') === image.replace(/^sha256:/u, '') &&
        record.Mounts?.some(
          (mount) =>
            mount.Type === 'bind' &&
            mount.Source?.replace(/^\/host_mnt(?=\/)/u, '') === source &&
            mount.Destination === CONTAINER_HOST_ARTIFACTS_PATH &&
            mount.RW === true,
        ) === true &&
        record.Config?.Env?.includes(`${HOST_ARTIFACTS_ENV}=${CONTAINER_HOST_ARTIFACTS_PATH}`) === true
      );
    } catch {
      // An unreadable contract is not safe to adopt. The replacement path preserves named volumes.
      return false;
    }
  }

  /**
   * The host seed files that exist. A `presets.yaml` or `domains.yaml` naming host-local paths is mounted from a
   * container copy instead (see `containerPresets` and `containerDomains`), with a notice naming what it left out.
   */
  async #seedFiles(poHome: string, workspaceId: string, key: WorkspaceKey): Promise<WorkspaceSeedFile[]> {
    const { fs, distribution } = this.options;
    const present: WorkspaceSeedFile[] = [];
    const catalog = new Set(distribution?.catalogPackages);
    const packageName = async (specifier: string): Promise<string | undefined> => {
      const raw = await readTextIfExists(
        fs,
        this.options.path.join(this.options.path.resolve(poHome, specifier), PACKAGE_MANIFEST),
        this.context,
      );
      const name = raw === undefined ? undefined : manifestName(raw);
      return name !== undefined && catalog.has(name) ? name : undefined;
    };
    for (const name of SEED_FILES) {
      const hostPath = this.options.path.join(poHome, name);
      const info = await fs.fileInfo(hostPath, this.context);
      if (!info.ok || info.value.kind !== 'file') continue;
      if (name === 'config.yaml') {
        present.push({ name, hostPath });
        continue;
      }
      const text = await readTextIfExists(fs, hostPath, this.context);
      let config: ContainerConfig;
      try {
        config =
          text === undefined
            ? { text: '', dropped: [] }
            : name === 'presets.yaml'
              ? await containerPresets(this.options.path, text, packageName)
              : containerDomains(text);
      } catch (error) {
        // Unreadable here is unreadable in the container too: it reports the file itself.
        this.options.onNotice(
          `Workspace ${workspaceId}: ${name} could not be prepared for its container: ${message(error)}`,
        );
        present.push({ name, hostPath });
        continue;
      }
      if (text === undefined || config.text === text) {
        present.push({ name, hostPath });
        continue;
      }
      const directory = this.options.path.join(poHome, SANDBOX_CONFIG_DIRECTORY, key);
      getOrThrow(await fs.createDir(directory, { recursive: true }, this.context));
      const copy = this.options.path.join(directory, name);
      getOrThrow(await fs.writeFile(copy, config.text, this.context));
      present.push({ name, hostPath: copy });
      if (config.dropped.length > 0)
        this.options.onNotice(
          `Workspace ${workspaceId}: its container leaves out host-local entries of ${name} not listed in the CLI catalogue: ${config.dropped.join(', ')}.`,
        );
    }
    return present;
  }

  /**
   * Empty files at the seed files' mount targets inside `P`: Docker Desktop cannot create a file mount point inside
   * the `P` bind mount. An existing entry is left alone, and no content is ever copied.
   */
  async #placeSeedMountPoints(sandbox: string, seedFiles: readonly WorkspaceSeedFile[]): Promise<void> {
    const { fs } = this.options;
    for (const seed of seedFiles) {
      const target = this.options.path.join(sandbox, seed.name);
      if ((await fs.fileInfo(target, this.context)).ok) continue;
      getOrThrow(await fs.writeFile(target, '', this.context));
    }
  }
}

/** The lifecycle as the host `po/workspace-containers` service (`WORKSPACE_CONTAINERS_CONTRACT`). */
export class WorkspaceContainersService implements WorkspaceContainersApi {
  constructor(private readonly containers: WorkspaceContainers) {}

  get ready(): Promise<void> {
    return this.containers.ready;
  }

  availability(): WorkspaceContainersAvailability {
    return this.containers.availability();
  }

  status(workspaceId: string): WorkspaceContainerStatus | undefined {
    return this.containers.status(workspaceId);
  }

  onChange(listener: () => void): () => void {
    return this.containers.onChange(listener);
  }

  start(workspace: WorkspacePlanWorkspace): Promise<void> {
    return this.containers.start(workspace);
  }

  sessionHome(workspaceId: string): Promise<string> {
    return this.containers.sessionHome(workspaceId);
  }

  stop(workspaceId: string): Promise<void> {
    return this.containers.stop(workspaceId);
  }

  stopAll(): Promise<void> {
    return this.containers.stopAll();
  }
}

/** Host-scope contract: the running container lifecycle, bound while the host provider root is live. */
export const WORKSPACE_CONTAINERS_CONTRACT = defineServiceContract<WorkspaceContainersService>()(
  WORKSPACE_CONTAINERS_SERVICE,
  {
    scope: 'host',
    description: 'The per-workspace sandbox container lifecycle: availability, status, start, stop and session homes.',
  },
);
