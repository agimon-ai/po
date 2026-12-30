import { getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect, type Path } from 'effect';

import { hostCall } from '../sandboxLifecycle';
import { PRIVATE_DIRECTORY, PRIVATE_FILE } from '../sandboxStorage';
import { SystemSandboxes } from '../systemSandbox';
import type { SandboxLaunch } from '../systemSandbox/type';
import { MAX_MEMORY_MIB } from '../unkernelGuest';
import type { UnkernelRunnerConfig } from '../unkernelGuest/type';
import { workspaceKey } from '../workspacePlan';
import type { UnkernelSandboxOptions } from './type';

export const UNKERNEL_PROVIDER_ID = 'unkernel';
const RUNNER_CONFIG = 'unkernel-runner.json';
/** ponytail: fixed guest size; make it a setting when someone needs a bigger guest. */
const CPUS = 2;
export const RUNNER_OUTSIDE_INSTALL =
  'The unkernel runner is not inside the Po install, so the sandbox could not read it.';
export const UNKERNEL_WINDOWS_UNAVAILABLE =
  'The unkernel sandbox is not available on Windows. Use the container sandbox.';

/** Where the unkernel distro and compiled kernel cache live, shared by every workspace of this hub. */
export function unkernelCacheDirectory(path: Path.Path, poHome: string): string {
  return path.join(poHome, 'sandbox-runtimes', UNKERNEL_PROVIDER_ID, 'cache');
}

/** The per-workspace data disks, which keep the guest's installed CLI across boots. */
export function unkernelDiskDirectory(path: Path.Path, poHome: string): string {
  return path.join(poHome, 'sandbox-disks', UNKERNEL_PROVIDER_ID);
}

/**
 * Per-workspace unkernel guests. The system sandbox lifecycle (state, adoption, health, teardown) runs a detached
 * runner under the same Seatbelt or bwrap profile; the runner boots a Debian guest that installs and runs the exact
 * public CLI, mounts only the workspace, its sandbox home and the shelf, and reaches the internet but never the host.
 */
export class UnkernelSandboxes extends SystemSandboxes {
  readonly #unkernel: UnkernelSandboxOptions;

  constructor(options: UnkernelSandboxOptions) {
    super(options, { id: UNKERNEL_PROVIDER_ID, label: 'Unkernel sandbox' });
    this.#unkernel = options;
  }

  protected override unavailableReason() {
    const availability = super.unavailableReason();
    return Effect.gen({ self: this }, function* () {
      const platform = this.options.host.platform();
      if (platform !== 'darwin' && platform !== 'linux') return UNKERNEL_WINDOWS_UNAVAILABLE;
      const base = yield* availability;
      if (base !== undefined) return base;
      const runtime = this.options.distribution?.runtime;
      if (runtime === undefined) return undefined;
      const result = yield* Effect.result(hostCall(() => this.#unkernel.runnerEntry()));
      if (result._tag === 'Failure') return 'The unkernel runner is missing: ' + result.failure.message;
      const entry = result.success;
      const installRoot = yield* hostCall(async () =>
        getOrThrow(await this.options.fs.canonicalPath(runtime.installRoot, this.context)),
      );
      if (!entry.startsWith(`${installRoot}${this.options.path.sep}`)) return RUNNER_OUTSIDE_INSTALL;
      // Same Node and module resolution as the real runner: proves the optional peer loads and JSPI works.
      const check = yield* hostCall((signal) => this.options.run([runtime.nodePath, entry, '--check'], signal)).pipe(
        Effect.catch((error) => Effect.succeed({ exitCode: 1, stdout: '', stderr: error.message })),
      );
      if (check.exitCode === 0) return undefined;
      const detail = `${check.stdout}\n${check.stderr}`.trim().split('\n').at(-1) ?? '';
      return detail === '' ? 'The unkernel runner check failed.' : detail;
    });
  }

  protected override launch(launch: SandboxLaunch) {
    return Effect.gen({ self: this }, function* () {
      const { poHome, sandboxDir, root, shelf, nodePath } = launch.input;
      const cacheDir = unkernelCacheDirectory(this.options.path, poHome);
      for (const directory of [cacheDir, unkernelDiskDirectory(this.options.path, poHome)]) {
        yield* hostCall(async () =>
          getOrThrow(await this.options.fs.createDir(directory, { recursive: true }, this.context)),
        );
        yield* hostCall(() => this.options.setMode(directory, PRIVATE_DIRECTORY));
      }
      const config: UnkernelRunnerConfig = {
        workspaceId: launch.workspaceId,
        root,
        sandboxDir,
        shelf,
        port: launch.port,
        poVersion: this.options.distribution?.version ?? '',
        dataDisk: this.options.path.join(
          unkernelDiskDirectory(this.options.path, poHome),
          `${yield* hostCall(() => workspaceKey(launch.workspaceId))}.img`,
        ),
        memoryMiB: MAX_MEMORY_MIB,
        cpus: CPUS,
        cacheDir,
      };
      const configPath = this.options.path.join(sandboxDir, RUNNER_CONFIG);
      yield* hostCall(async () =>
        getOrThrow(await this.options.fs.writeFile(configPath, JSON.stringify(config), this.context)),
      );
      yield* hostCall(() => this.options.setMode(configPath, PRIVATE_FILE));
      const entry = yield* hostCall(() => this.#unkernel.runnerEntry());
      return yield* hostCall(() =>
        this.spawnConfined({ ...launch, env: { ...launch.env, UNKERNEL_CACHE_DIR: cacheDir } }, nodePath, [
          entry,
          configPath,
          launch.tokenPath,
        ]),
      );
    });
  }

  protected override permanentReasons(): readonly string[] {
    return [...super.permanentReasons(), UNKERNEL_WINDOWS_UNAVAILABLE];
  }

  protected override extraWritable(poHome: string): string[] {
    return [unkernelCacheDirectory(this.options.path, poHome), unkernelDiskDirectory(this.options.path, poHome)];
  }
}
