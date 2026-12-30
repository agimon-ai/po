import { BACKGROUND_CONTEXT, getOrThrow, readTextIfExists, withAbortSignal } from '@agimon-ai/po-core/platform';
import { Effect, Schedule, Exit } from 'effect';

import { SandboxError } from '../../dataTypes/sandboxErrors';
import { descendants, inspectProcess, verifyPortOwner } from '../processIdentity';
import type { ProcessIdentityDeps } from '../processIdentity/type';
import { isSandboxCliVersion } from '../sandboxImage';
import { AvailabilityPass, hostCall, runSandbox, WorkspaceChanges } from '../sandboxLifecycle';
import {
  canAdopt,
  deleteProcessRecord,
  readProcessRecord,
  STATE_DIRECTORY,
  statePath,
  teardown,
  writeProcessRecord,
} from '../sandboxProcessState';
import type { SandboxProcessRecord, SandboxProcessStateDeps } from '../sandboxProcessState/type';
import {
  clearStaleLocks,
  copySeedFilesToSandbox,
  prepareSandboxHome,
  prepareShelf,
  SEED_FILES,
  tokenFile,
  workspacesForProvider,
  writeToken,
} from '../sandboxStorage';
import type { SandboxStorageDeps, SandboxWorkspaceRecord } from '../sandboxStorage/type';
import { assertSandboxPaths } from '../systemPolicy';
import { bwrapArgs, seatbeltProfile } from '../systemProfile';
import type { SystemProfileInput } from '../systemProfile/type';
import { sandboxDirectory, workspaceKey } from '../workspacePlan';
import type {
  SandboxLaunch,
  SandboxProviderIdentity,
  SystemSandboxAvailability,
  SystemSandboxOptions,
  SystemSandboxStatus,
} from './type';

export const SYSTEM_PROVIDER_ID = 'system';
export const RECHECK_MS = 30_000;
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
const HTTP_OK = 200;
const HUB_ID_LENGTH = 16;
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const BWRAP = 'bwrap';
const SANDBOX_SUBDIRECTORIES = ['home', 'tmp'];
const BASE_PATH = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

export const RUNTIME_REQUIRED =
  'The system sandbox needs Po installed from npm (not a source checkout or the desktop app).';
export const CLI_VERSION_REQUIRED = 'The system sandbox requires an exact public Po CLI version from the host.';
export const WINDOWS_UNAVAILABLE = 'The system sandbox is not available on Windows. Use the container sandbox.';
const APPARMOR_HINT =
  'On Ubuntu 23.10 and later, AppArmor blocks unprivileged user namespaces: allow them for bwrap (see help-how-to-sandbox).';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Per-workspace OS-native sandboxes: Seatbelt on macOS, bwrap on Linux. Each runs the hub's own installed
 * `po-server --contained` as a detached process that outlives a hub reload; the next hub adopts it only after proving
 * it is the same process, from the same profile and runtime, listening itself on its port. Nothing ever falls back to
 * running a workspace unsandboxed. `UnkernelSandboxes` reuses this lifecycle with its own launch.
 */
export class SystemSandboxes {
  private readonly pass: AvailabilityPass;
  private readonly changes = new WorkspaceChanges();
  private state: SystemSandboxAvailability = { state: 'checking' };
  private readonly statuses = new Map<string, SystemSandboxStatus>();
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();
  private hub: { readonly id: string; readonly poHome: string } | undefined;

  constructor(
    protected readonly options: SystemSandboxOptions,
    protected readonly provider: SandboxProviderIdentity = { id: SYSTEM_PROVIDER_ID, label: 'System sandbox' },
  ) {
    this.pass = new AvailabilityPass(options.invocation, this.lifetime.signal, this.startAll(), (error) => {
      this.setState({ state: 'unavailable', reason: message(error) });
      this.options.onNotice(`${this.provider.label}: ${message(error)}`);
    });
  }

  get ready(): Promise<void> {
    return this.pass.ready;
  }

  availability(): SystemSandboxAvailability {
    return this.state;
  }

  status(workspaceId: string): SystemSandboxStatus | undefined {
    return this.statuses.get(workspaceId);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(workspace: SandboxWorkspaceRecord): Promise<void> {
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
            this.setStatus(workspace.id, { state: 'starting' });
            yield* this.#ensure(workspace);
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
        return yield* hostCall(() => prepareSandboxHome(this.storage, poHome, key, []));
      }),
    );
  }

  /** The loopback origin and token, only while the sandbox's own processes still hold the port. */
  endpoint(workspaceId: string): Promise<{ origin: string; token: string } | undefined> {
    return runSandbox(
      this.options.invocation,
      this.lifetime.signal,
      Effect.gen({ self: this }, function* () {
        yield* this.pass.wait;
        const status = this.statuses.get(workspaceId);
        if (status?.state !== 'running') return undefined;
        const owned = yield* hostCall(() => descendants(this.identity, status.pid));
        if (!(yield* hostCall(() => verifyPortOwner(this.identity, status.port, owned)))) {
          if (this.statuses.get(workspaceId) === status)
            this.setStatus(workspaceId, { state: 'failed', reason: 'Another process took over the sandbox port.' });
          return undefined;
        }
        if (this.statuses.get(workspaceId) !== status) return undefined;
        return { origin: `http://127.0.0.1:${String(status.port)}`, token: status.token };
      }),
    );
  }

  /** Stops the workspace's sandbox completely, then clears its locks. Rejects if any of its processes survive. */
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
        const { poHome } = yield* hostCall(() => this.#owner());
        const key = yield* hostCall(() => workspaceKey(workspaceId));
        const file = statePath(this.options.path, poHome, this.provider.id, key);
        const record = yield* hostCall(() => readProcessRecord(this.#processDeps, file));
        if (record !== undefined)
          yield* teardown(this.#processDeps, file, record, sandboxDirectory(this.options.path, poHome, key));
        this.setStatus(workspaceId, undefined);
      }),
    );
  }

  /** Stops every sandbox this provider recorded, for a clean user stop only. */
  stopAll(): Promise<void> {
    return runSandbox(
      this.options.invocation,
      this.lifetime.signal,
      Effect.gen({ self: this }, function* () {
        yield* this.pass.wait;
        const { poHome } = yield* hostCall(() => this.#owner());
        const directory = this.options.path.join(poHome, STATE_DIRECTORY, this.provider.id);
        const listed = yield* hostCall(() => this.options.fs.listDir(directory, this.context));
        const ids = new Set(this.statuses.keys());
        if (listed.ok)
          for (const entry of listed.value) {
            if (entry.kind !== 'file') continue;
            const record = yield* hostCall(() =>
              readProcessRecord(this.#processDeps, this.options.path.join(directory, entry.name)),
            );
            if (record !== undefined) ids.add(record.workspaceId);
          }
        yield* Effect.forEach(ids, (id) => this.stopWorkspace(id), { concurrency: 2, discard: true });
      }),
    );
  }

  /** Ends background work. Running sandboxes keep running for the next hub to adopt. */
  dispose(): void {
    this.lifetime.abort(new SandboxError({ message: `The ${this.provider.label} service was disposed.` }));
  }

  /** Why the system sandbox cannot run here, or undefined when it can. */
  protected unavailableReason(): Effect.Effect<string | undefined, SandboxError> {
    return Effect.gen({ self: this }, function* () {
      const { distribution, host } = this.options;
      const platform = host.platform();
      if (platform !== 'darwin' && platform !== 'linux') return WINDOWS_UNAVAILABLE;
      if (distribution?.runtime === undefined) return RUNTIME_REQUIRED;
      if (!isSandboxCliVersion(distribution.version)) return CLI_VERSION_REQUIRED;
      const { serverEntry, installRoot } = distribution.runtime;
      const install = yield* hostCall(() =>
        host.verifySelfContainedInstall(this.options.path, serverEntry, installRoot),
      );
      if (!install.ok) return install.reason;
      const command =
        platform === 'darwin'
          ? [SANDBOX_EXEC, '-p', '(version 1)(allow default)', '/usr/bin/true']
          : [BWRAP, '--ro-bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', 'true'];
      const probe = yield* hostCall((signal) => this.options.run(command, signal)).pipe(
        Effect.catch((error) => Effect.succeed({ exitCode: 1, stderr: error.message })),
      );
      if (probe.exitCode === 0) return undefined;
      const detail = probe.stderr.trim().split('\n')[0] ?? '';
      return platform === 'darwin'
        ? `Seatbelt (sandbox-exec) is not usable here${detail ? `: ${detail}` : '.'}`
        : `bwrap could not create a sandbox${detail ? `: ${detail}` : '.'} Install bubblewrap. ${APPARMOR_HINT}`;
    });
  }

  private startAll() {
    return Effect.gen({ self: this }, function* () {
      const reason = yield* this.unavailableReason();
      if (this.lifetime.signal.aborted) return;
      if (reason !== undefined) {
        this.setState({ state: 'unavailable', reason });
        if (!this.permanentReasons().includes(reason)) this.pass.schedule(this.options.recheckMs ?? RECHECK_MS);
        return;
      }
      this.setState({ state: 'available' });
      const raw = yield* hostCall(() => readTextIfExists(this.options.fs, this.options.workspacesFile, this.context));
      const workspaces = raw === undefined ? [] : workspacesForProvider(this.options.path, raw, this.provider.id);
      for (const workspace of workspaces) this.setStatus(workspace.id, { state: 'starting' });
      yield* Effect.forEach(workspaces, (workspace) => this.changes.serialize(workspace.id, this.#ensure(workspace)), {
        concurrency: 2,
        discard: true,
      });
    });
  }

  #ensure(workspace: SandboxWorkspaceRecord) {
    const boot = this.startOrAdopt(workspace);
    return boot.pipe(
      Effect.match({
        onSuccess: (value) => this.setStatus(workspace.id, value),
        onFailure: (error) => {
          this.setStatus(workspace.id, { state: 'failed', reason: message(error) });
          this.options.onNotice(`${this.provider.label} for ${workspace.id}: ${message(error)}`);
        },
      }),
    );
  }

  private startOrAdopt(workspace: SandboxWorkspaceRecord): Effect.Effect<SystemSandboxStatus, Error> {
    return Effect.scoped(
      Effect.gen({ self: this }, function* () {
        const { fs, distribution, host } = this.options;
        const runtime = distribution?.runtime;
        if (distribution === undefined || runtime === undefined)
          return yield* Effect.fail(new SandboxError({ message: RUNTIME_REQUIRED }));
        const { id: hubId, poHome } = yield* hostCall(() => this.#owner());
        const environment = this.options.environment;
        const home = environment.HOME;
        if (!home)
          return yield* Effect.fail(
            new SandboxError({ message: 'The system sandbox needs an explicit outer host HOME.' }),
          );
        const { shelf, agentDirectory } = yield* hostCall(() => prepareShelf(this.storage, environment));
        const homeDirectory = yield* hostCall(async () => getOrThrow(await fs.canonicalPath(home, this.context)));
        const root = yield* hostCall(async () => getOrThrow(await fs.canonicalPath(workspace.root, this.context)));
        const nodePath = yield* hostCall(async () =>
          getOrThrow(await fs.canonicalPath(runtime.nodePath, this.context)),
        );
        const installRoot = yield* hostCall(async () =>
          getOrThrow(await fs.canonicalPath(runtime.installRoot, this.context)),
        );
        const key = yield* hostCall(() => workspaceKey(workspace.id));
        const sandbox = yield* hostCall(() => prepareSandboxHome(this.storage, poHome, key, SANDBOX_SUBDIRECTORIES));
        const tokenPath = tokenFile(this.options.path, poHome, key);
        const platform = host.platform();
        const file = statePath(this.options.path, poHome, this.provider.id, key);
        const extraWritable = this.extraWritable(poHome, workspace.id);
        const profileFor = (seedFiles: readonly string[], socketDir: string | undefined): SystemProfileInput => ({
          root,
          sandboxDir: sandbox,
          shelf,
          ...(socketDir === undefined ? {} : { socketDir }),
          tokenFile: tokenPath,
          nodePath,
          installRoot,
          hubPort: runtime.hubPort,
          homeDirectory,
          poHome,
          agentDir: agentDirectory,
          seedFiles,
          ...(extraWritable.length === 0 ? {} : { extraWritable }),
        });
        const profileSha256 = (input: SystemProfileInput) =>
          this.options.sha256(JSON.stringify({ platform, provider: this.provider.id, ...input, socketDir: undefined }));

        const previous = yield* hostCall(() => readProcessRecord(this.#processDeps, file));
        if (previous !== undefined) {
          const token = (yield* hostCall(() => readTextIfExists(fs, tokenPath, this.context)))?.trim();
          if (
            token !== undefined &&
            token !== '' &&
            (yield* canAdopt(this.#processDeps, previous, {
              profileSha256: yield* hostCall(async () =>
                profileSha256(profileFor(await this.#presentSeeds(sandbox), previous.socketDir)),
              ),
              runtimeVersion: distribution.version,
              token,
            }))
          )
            return { state: 'running' as const, port: previous.port, token, pid: previous.pid };
          // Not provably ours, or from another profile or runtime: stop it (a reused pid is never signalled).
          yield* teardown(this.#processDeps, file, previous, sandbox);
        }

        const cleanupFailure = (error: Error) =>
          Effect.sync(() => this.options.onNotice(this.provider.label + ' cleanup: ' + message(error)));
        let launched = false;
        const socketDir =
          platform === 'darwin'
            ? yield* Effect.acquireRelease(
                hostCall(() => host.createShortSocketDir()),
                (dir) =>
                  launched
                    ? Effect.void
                    : hostCall(() => host.removeShortSocketDir(dir)).pipe(Effect.catch(cleanupFailure)),
              )
            : undefined;
        yield* Effect.try({
          try: () =>
            assertSandboxPaths(this.options.path, root, {
              poHome,
              agentDir: agentDirectory,
              homeDirectory,
              shelf,
              ...(socketDir === undefined ? {} : { socketDir }),
            }),
          catch: (cause) =>
            cause instanceof SandboxError
              ? cause
              : new SandboxError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
        });
        yield* hostCall(() => clearStaleLocks(this.storage, sandbox));
        const seedFiles = yield* hostCall(() => copySeedFilesToSandbox(this.storage, poHome, sandbox));
        const token = yield* hostCall(() => writeToken(this.storage, tokenPath, this.options.createToken()));
        const port = yield* hostCall(() => this.options.allocatePort());
        const instanceMarker = `${hubId}-${this.options.createToken().slice(0, HUB_ID_LENGTH)}`;
        const tmp = socketDir ?? this.options.path.join(sandbox, 'tmp');
        const env: Record<string, string> = {
          HOME: this.options.path.join(sandbox, 'home'),
          TMPDIR: tmp,
          TMUX_TMPDIR: tmp,
          PO_HOME: sandbox,
          PO_HOST_ARTIFACTS_DIR: shelf,
          PO_SANDBOX_INSTANCE: instanceMarker,
          PO_SANDBOX_NO_LOGSINK: '1',
          PATH: [this.options.path.dirname(nodePath), ...BASE_PATH].join(':'),
        };
        const input = profileFor(seedFiles, socketDir);
        const logFile = this.options.path.join(sandbox, `${this.provider.id}-sandbox.log`);
        const recordOf = async (pid: number): Promise<SandboxProcessRecord | undefined> => {
          const info = await inspectProcess(this.identity, pid);
          return info === undefined
            ? undefined
            : {
                version: 1,
                provider: this.provider.id,
                workspaceId: workspace.id,
                hubId,
                instanceMarker,
                pid,
                startTime: info.startTime,
                commandSha256: await this.options.sha256(info.command),
                port,
                ...(socketDir === undefined ? {} : { socketDir }),
                profileSha256: await profileSha256(input),
                runtimeVersion: distribution.version,
              };
        };
        // Ownership moves from the startup scope to the persisted record only after a verified health check.
        const { pid } = yield* Effect.acquireRelease(
          this.launch({ workspaceId: workspace.id, port, tokenPath, env, input, logFile, runtime }),
          (child, exit) => {
            if (Exit.isSuccess(exit)) return Effect.void;
            const deps = { ...this.#processDeps, storage: { ...this.storage, context: BACKGROUND_CONTEXT } };
            return Effect.gen(function* () {
              const record = yield* hostCall(() => recordOf(child.pid));
              if (record !== undefined) return yield* teardown(deps, file, record, sandbox);
              yield* hostCall(() => deleteProcessRecord(deps, file));
              if (socketDir !== undefined) yield* hostCall(() => host.removeShortSocketDir(socketDir));
            }).pipe(Effect.catch(cleanupFailure));
          },
        );
        launched = true;
        yield* this.#waitHealthy(pid, port, logFile);
        const record = yield* hostCall(() => recordOf(pid));
        if (record === undefined)
          return yield* Effect.fail(
            new SandboxError({ message: 'The ' + this.provider.label + ' exited right after it started.' }),
          );
        yield* Effect.uninterruptible(hostCall(() => writeProcessRecord(this.#processDeps, file, record)));
        return { state: 'running' as const, port, token, pid };
      }),
    );
  }

  /** Starts the contained server for one workspace, detached, under the platform's native profile. */
  protected launch(launch: SandboxLaunch) {
    const serverArgs = [
      launch.runtime.serverEntry,
      '--contained',
      '--workspace-id',
      launch.workspaceId,
      '--host',
      '127.0.0.1',
      '--web',
      String(launch.port),
      '--auth-token-file',
      launch.tokenPath,
      '--no-session',
    ];
    return hostCall(() => this.spawnConfined(launch, launch.input.nodePath, serverArgs));
  }

  /** Spawns `command` detached inside Seatbelt (macOS) or bwrap (Linux) built from the launch's profile input. */
  protected spawnConfined(launch: SandboxLaunch, command: string, args: readonly string[]): Promise<{ pid: number }> {
    const { input, env, logFile } = launch;
    return this.options.host.platform() === 'darwin'
      ? this.options.host.spawnDetached(
          SANDBOX_EXEC,
          ['-p', seatbeltProfile(this.options.path, input), command, ...args],
          {
            cwd: input.root,
            env,
            logFile,
          },
        )
      : this.options.host.spawnDetached(BWRAP, bwrapArgs(this.options.path, input, { command, args, env }), {
          cwd: input.root,
          env: {},
          logFile,
        });
  }

  /** Provider-owned directories the confined process may also write. */
  protected extraWritable(_poHome: string, _workspaceId: string): string[] {
    return [];
  }

  /** Reasons a recheck cannot fix. */
  protected permanentReasons(): readonly string[] {
    return [WINDOWS_UNAVAILABLE, RUNTIME_REQUIRED, CLI_VERSION_REQUIRED];
  }

  /** Waits for the server's health answer from its own listener; never sends the token before that. */
  #waitHealthy(pid: number, port: number, logFile: string) {
    return Effect.gen({ self: this }, function* () {
      const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS);
      const check = Effect.gen({ self: this }, function* () {
        if (Date.now() >= deadline) return false;
        if (this.lifetime.signal.aborted)
          return yield* Effect.fail(new SandboxError({ message: `The ${this.provider.label} service was disposed.` }));
        if (!this.options.host.signalPid(pid, 0)) {
          const log = (yield* hostCall(() => readTextIfExists(this.options.fs, logFile, this.context))) ?? '';
          const last = log.trim().split('\n').slice(-3).join(' ').trim();
          return yield* Effect.fail(
            new SandboxError({
              message: `The ${this.provider.label} exited before it was ready${last ? `: ${last}` : '.'}`,
            }),
          );
        }
        if ((yield* hostCall((signal) => this.options.probe(port, '/api/health', undefined, signal))) === HTTP_OK) {
          const owned = yield* hostCall(() => descendants(this.identity, pid));
          if (yield* hostCall(() => verifyPortOwner(this.identity, port, owned))) return true;
          return yield* Effect.fail(
            new SandboxError({ message: 'Another process answers on the sandbox port; the token was not sent.' }),
          );
        }
        return false;
      });
      const healthy = yield* check.pipe(
        Effect.repeat({ schedule: Schedule.spaced(POLL_MS), while: (ready) => !ready && Date.now() < deadline }),
      );
      if (healthy) return;
      return yield* Effect.fail(
        new SandboxError({ message: `The ${this.provider.label} did not become ready in time.` }),
      );
    });
  }

  async #presentSeeds(sandbox: string): Promise<string[]> {
    const present: string[] = [];
    for (const name of SEED_FILES) {
      const info = await this.options.fs.fileInfo(this.options.path.join(sandbox, name), this.context);
      if (info.ok && info.value.kind === 'file') present.push(name);
    }
    return present;
  }

  async #owner(): Promise<{ readonly id: string; readonly poHome: string }> {
    if (this.hub !== undefined) return this.hub;
    const poHome = getOrThrow(await this.options.fs.canonicalPath(this.options.poHome, this.context));
    this.hub = { id: (await this.options.sha256(poHome)).slice(0, HUB_ID_LENGTH), poHome };
    return this.hub;
  }

  private setState(state: SystemSandboxAvailability): void {
    const same =
      state.state === this.state.state &&
      (state.state !== 'unavailable' || (this.state.state === 'unavailable' && state.reason === this.state.reason));
    if (same) return;
    this.state = state;
    this.changed();
  }

  private setStatus(workspaceId: string, status: SystemSandboxStatus | undefined): void {
    if (status === undefined) this.statuses.delete(workspaceId);
    else this.statuses.set(workspaceId, status);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.options.onNotice(`${this.provider.label} status listener failed: ${message(error)}`);
      }
    }
  }

  protected get context() {
    return withAbortSignal(this.lifetime.signal, BACKGROUND_CONTEXT);
  }

  protected get storage(): SandboxStorageDeps {
    return {
      path: this.options.path,
      fs: this.options.fs,
      context: this.context,
      setMode: (file, mode) => this.options.setMode(file, mode),
    };
  }

  private get identity(): ProcessIdentityDeps {
    const { host, fs } = this.options;
    return {
      run: (argv) => this.options.run(argv),
      readText: (filePath) => readTextIfExists(fs, filePath, BACKGROUND_CONTEXT).catch(() => undefined),
      platform: host.platform(),
      hubPid: host.hubPid(),
    };
  }

  get #processDeps(): SandboxProcessStateDeps {
    const { host } = this.options;
    return {
      storage: this.storage,
      identity: this.identity,
      signalProcessGroup: (pid, signal) => host.signalProcessGroup(pid, signal),
      signalPid: (pid, signal) => host.signalPid(pid, signal),
      verifyOwnedSocketDir: (dir) => host.verifyOwnedSocketDir(dir),
      removeShortSocketDir: (dir) => host.removeShortSocketDir(dir),
      probe: (port, probePath, token) => this.options.probe(port, probePath, token, this.lifetime.signal),
      sha256: (text) => this.options.sha256(text),
    };
  }
}
