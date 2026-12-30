import { createStandardFileSystem, type StandardDirent } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { Hex } from 'effect/encoding';

import { type CliBuildChildProcess, cliHost } from '../../bin/hostBootstrap';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

/**
 * Builds the packages sync roots name by local path, so the web, native and MCP builds read
 * current output. Each package builds at most once per sync, in dependency order within the
 * local set, using the bundled UPM. Install never runs.
 */

const LOCAL_SOURCE_DIRECTORY = 'src';
const PACKAGE_MANIFEST = 'package.json';
const NODE_MODULES = 'node_modules';
const LOCAL_BUILDS_SEGMENTS = ['build', 'local-builds.json'] as const;
const BUILD_SCRIPT = 'build';
/** Where every checkout package puts its build. */
const BUILD_DIRECTORY = 'dist';
const STDERR_TAIL_LINES = 20;
/** Bytes of stderr kept per build while it runs; older output is dropped as it arrives. */
const STDERR_TAIL_BYTES = 64 * 1024;
/**
 * A local build that runs longer than this is stopped and reported as failed. Sync holds its
 * lock while a build runs, so a hung build must not hold it forever.
 */
export const LOCAL_BUILD_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a build's stderr may stay open after it exits, held by a process it left running. */
const STDERR_CLOSE_GRACE_MS = 1000;
const MILLISECONDS_PER_SECOND = 1000;
const NO_SUCH_PROCESS = 'ESRCH';
/** Variables a Po session or another harness exports; a package build must not see them. */
const HARNESS_PREFIXES = ['PO_', 'PI_', 'CLAUDE_', 'CODEX_'];
const HARNESS_VARIABLES = new Set(['CLAUDECODE', 'MCP_UI_VIEWER', 'npm_config_user_agent']);
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

export interface LocalPackage {
  /** The selector as a root's configuration names it. */
  selector: string;
  directory: string;
}

export type LocalBuildOutcome =
  | { status: 'built' | 'cached' }
  | { status: 'failed'; reason: string; stderr?: string[] };

export interface LocalBuildInput {
  globalRoot: string;
  environment: Record<string, string | undefined>;
  directories: readonly string[];
  /** Receives each command line as it starts. */
  onCommand: (command: string) => void;
  onNotice: (message: string, packageName: string) => void;
  /** Overrides `LOCAL_BUILD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

interface Manifest {
  name?: string;
  main?: unknown;
  module?: unknown;
  exports?: unknown;
  scripts?: Record<string, unknown>;
  [field: string]: unknown;
}

async function sourceFiles(directory: string): Promise<string[]> {
  let entries: StandardDirent[];
  try {
    entries = (await getFs().readdir(directory, { withFileTypes: true })) as StandardDirent[];
  } catch {
    // A package without a source folder has only its manifest to stamp.
    return [];
  }
  const files = await Promise.all(
    entries.map(async (entry) => {
      const full = cliHost.path.join(directory, entry.name);
      if (entry.isDirectory()) return entry.name === NODE_MODULES ? [] : sourceFiles(full);
      return entry.isFile() ? [full] : [];
    }),
  );
  return files.flat();
}

/**
 * The build stamp of a local package: an mtime and size signature over its `package.json`
 * and every file under `src/`.
 * ponytail: it misses edits to dependencies outside the package; a content hash is the upgrade.
 */
export async function localBuildStamp(packageDirectory: string): Promise<string> {
  const files = [
    cliHost.path.join(packageDirectory, PACKAGE_MANIFEST),
    ...(await sourceFiles(cliHost.path.join(packageDirectory, LOCAL_SOURCE_DIRECTORY))),
  ];
  const parts: string[] = [];
  for (const file of files.sort()) {
    const relative = cliHost.path.relative(packageDirectory, file);
    try {
      const stat = await getFs().stat(file);
      parts.push(`${relative}\0${String(stat.size)}\0${String(stat.mtimeMs)}\n`);
    } catch {
      // Recorded as missing, so the stamp moves when the file appears.
      parts.push(`${relative}\0missing\n`);
    }
  }
  const digest = cliHost.hostCrypto.sha256Sync?.(textEncoder.encode(parts.join('')));
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
}

export function localBuildsPath(globalRoot: string): string {
  return cliHost.path.join(globalRoot, ...LOCAL_BUILDS_SEGMENTS);
}

export async function readLocalBuildStamps(globalRoot: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse((await getFs().readFile(localBuildsPath(globalRoot), 'utf8')) as string) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
  } catch {
    // Missing or unreadable: every package builds once.
    return {};
  }
}

async function readManifest(directory: string): Promise<Manifest | undefined> {
  try {
    return JSON.parse(
      (await getFs().readFile(cliHost.path.join(directory, PACKAGE_MANIFEST), 'utf8')) as string,
    ) as Manifest;
  } catch {
    return undefined;
  }
}

/** Strip harness state, then restore only validated environment pins for nested Po commands. */
export function buildEnvironment(environment: Record<string, string | undefined>): Record<string, string | undefined> {
  const selectedEnvironment = cliHost.drivers.getValidatedRuntimeEnvironment(environment);
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(
        ([name]) => !HARNESS_VARIABLES.has(name) && !HARNESS_PREFIXES.some((prefix) => name.startsWith(prefix)),
      ),
    ),
    ...selectedEnvironment?.env,
  };
}

function entryPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(entryPaths);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(entryPaths);
  return [];
}

/** Whether every file `main`, `module` and `exports` name exists; false when they name none. */
async function builtEntriesPresent(directory: string, manifest: Manifest): Promise<boolean> {
  const entries = [manifest.main, manifest.module, manifest.exports]
    .flatMap(entryPaths)
    .filter((entry) => !entry.includes('*'));
  const present = await Promise.all(
    entries.map((entry) =>
      getFs()
        .access(cliHost.path.resolve(directory, entry))
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  return entries.length > 0 && present.every(Boolean);
}

/**
 * Whether the package's own build finished after its last source change, whoever ran it. The oldest
 * built entry decides, so a build that stopped halfway does not count.
 */
async function builtSinceSourceChanged(directory: string, manifest: Manifest): Promise<boolean> {
  if (!(await builtEntriesPresent(directory, manifest))) return false;
  const output = cliHost.path.join(directory, BUILD_DIRECTORY) + cliHost.path.sep;
  const entries = [manifest.main, manifest.module, manifest.exports]
    .flatMap(entryPaths)
    .filter((entry) => !entry.includes('*'))
    .map((entry) => cliHost.path.resolve(directory, entry))
    .filter((entry) => entry.startsWith(output));
  if (entries.length === 0) return false;
  const modified = async (files: readonly string[]): Promise<number[]> =>
    Promise.all(files.map(async (file) => (await getFs().stat(file)).mtimeMs));
  const [built, changed] = await Promise.all([
    modified(entries),
    sourceFiles(cliHost.path.join(directory, LOCAL_SOURCE_DIRECTORY)).then(modified),
  ]);
  const oldestBuild = built.reduce((oldest, time) => Math.min(oldest, time), Number.POSITIVE_INFINITY);
  return changed.every((time) => time <= oldestBuild);
}

/** The directories ordered so each local package builds after the local packages it depends on. */
function dependencyOrder(directories: readonly string[], manifests: Map<string, Manifest | undefined>): string[] {
  const byName = new Map<string, string>();
  for (const directory of directories) {
    const name = manifests.get(directory)?.name;
    if (name !== undefined) byName.set(name, directory);
  }
  const ordered: string[] = [];
  const visiting = new Set<string>();
  const visit = (directory: string): void => {
    if (ordered.includes(directory) || visiting.has(directory)) return;
    visiting.add(directory);
    const manifest = manifests.get(directory);
    for (const field of DEPENDENCY_FIELDS) {
      const dependencies = manifest?.[field];
      if (typeof dependencies !== 'object' || dependencies === null) continue;
      for (const name of Object.keys(dependencies)) {
        const dependency = byName.get(name);
        if (dependency !== undefined) visit(dependency);
      }
    }
    visiting.delete(directory);
    ordered.push(directory);
  };
  for (const directory of directories) visit(directory);
  return ordered;
}

function stderrTail(stderr: string): string[] {
  return stderr.trimEnd().split('\n').filter(Boolean).slice(-STDERR_TAIL_LINES);
}

interface BuildRun {
  status: number | null;
  signal: string | null;
  error?: Error;
  timedOut: boolean;
  /** It exited while a process it started still held stderr open; that process was stopped. */
  leftRunning: boolean;
  /** The last `STDERR_TAIL_BYTES` of stderr. */
  stderr: string;
}

/** Signals that end this process; a build in its own process group would not receive them. */
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const separateProcessGroups = (): boolean => cliHost.hostProcess.platform !== 'win32';

/**
 * Kills the build and everything it started. The build leads its own process group, so the
 * package manager's tsc or vite children die with it.
 * ponytail: Windows has no process groups here, so only the package manager is killed there;
 * `taskkill /T /F` is the upgrade if Windows builds must stop their children too.
 */
function killBuild(child: CliBuildChildProcess): void {
  if (!separateProcessGroups() || child.pid === undefined || !cliHost.hostProcess.kill) {
    child.kill('SIGKILL');
    return;
  }
  try {
    cliHost.hostProcess.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    // ESRCH: every process of the group has exited already, which is the goal. Anything else
    // (EPERM) falls back to the package manager alone rather than crash inside a timer.
    if ((error as { code?: string }).code !== NO_SUCH_PROCESS) child.kill('SIGKILL');
  }
}

/**
 * Runs one build script without buffering its output: stdout is discarded and only the stderr
 * tail is kept. A build still running after `timeoutMs` is killed with every process it started
 * and reported as timed out. A build that exits while something it started still holds stderr
 * open has that process group killed when the grace ends, so nothing writes after it returns.
 */
function runBuildScript(
  binary: string,
  directory: string,
  environment: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<BuildRun> {
  return cliHost.run(
    Effect.callback<BuildRun>((resume) => {
      let tail: Uint8Array = new Uint8Array(0);
      let timedOut = false;
      let leftRunning = false;
      let settled = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      // Its own process group, so a kill reaches its children. Still awaited: never unref'd.
      const useProcessGroups = separateProcessGroups();
      const child = cliHost.processControl.spawnDetachedStderr(binary, cliHost.drivers.packages.runtimeUpmBuildArgs(), {
        cwd: directory,
        env: environment,
        detached: useProcessGroups,
      });
      // A detached build no longer gets the terminal's Ctrl+C, so this process passes it on.
      const signalCleanups = new Map<(typeof FORWARDED_SIGNALS)[number], () => void>();
      const unregisterSignals = (): void => {
        for (const off of signalCleanups.values()) off();
        signalCleanups.clear();
      };
      if (useProcessGroups && cliHost.hostProcess.onSignal) {
        for (const signal of FORWARDED_SIGNALS) {
          const off = cliHost.hostProcess.onSignal(signal, () => {
            killBuild(child);
            if (cliHost.processControl.signalListenerCount(signal) > 1) return;
            // Only this handler was listening: end as the signal would have without it.
            off();
            signalCleanups.delete(signal);
            cliHost.hostProcess.kill?.(cliHost.hostProcess.pid, signal);
          });
          signalCleanups.set(signal, off);
        }
      }
      const finish = (result: Pick<BuildRun, 'status' | 'signal' | 'error'>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        unregisterSignals();
        child.stderr?.destroy();
        resume(Effect.succeed({ ...result, timedOut, leftRunning, stderr: textDecoder.decode(tail) }));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killBuild(child);
      }, timeoutMs);
      child.stderr?.on('data', (chunk: Uint8Array) => {
        const combined = new Uint8Array(tail.length + chunk.length);
        combined.set(tail, 0);
        combined.set(chunk, tail.length);
        tail = combined.length > STDERR_TAIL_BYTES ? combined.subarray(combined.length - STDERR_TAIL_BYTES) : combined;
      });
      child.on('error', (error) => finish({ status: null, signal: null, error }));
      child.on('close', (status, signal) => finish({ status, signal }));
      // A process the build left running can hold stderr open, so 'close' may never come.
      child.on('exit', (status, signal) => {
        grace = setTimeout(
          () => {
            if (!timedOut) leftRunning = true;
            killBuild(child);
            finish({ status, signal });
          },
          timedOut ? 0 : STDERR_CLOSE_GRACE_MS,
        );
      });
      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        unregisterSignals();
        killBuild(child);
        child.stderr?.destroy();
      });
    }),
  );
}

/**
 * Builds every local package that changed since its last successful build, and returns each
 * directory's outcome. A failure never stops the others.
 */
export async function buildLocalPackages(input: LocalBuildInput): Promise<Map<string, LocalBuildOutcome>> {
  const { globalRoot, environment, onCommand, onNotice } = input;
  const timeoutMs = input.timeoutMs ?? LOCAL_BUILD_TIMEOUT_MS;
  const directories = [...new Set(input.directories)];
  const manifests = new Map(
    await Promise.all(directories.map(async (directory) => [directory, await readManifest(directory)] as const)),
  );
  const stamps = await readLocalBuildStamps(globalRoot);
  const outcomes = new Map<string, LocalBuildOutcome>();
  const childEnvironment = buildEnvironment(environment);
  const recordStamp = async (directory: string): Promise<void> => {
    stamps[directory] = await localBuildStamp(directory);
    await writeFileAtomic(
      cliHost.files(globalRoot),
      localBuildsPath(globalRoot),
      `${JSON.stringify(stamps, null, 2)}\n`,
      BACKGROUND_CONTEXT,
      cliHost.path,
    );
  };
  for (const directory of dependencyOrder(directories, manifests)) {
    const manifest = manifests.get(directory);
    if (manifest === undefined) {
      outcomes.set(directory, { status: 'failed', reason: `'${directory}' has no readable package.json` });
      continue;
    }
    const stamp = await localBuildStamp(directory);
    // ponytail: an unchanged stamp skips the build even when a dependency outside the
    // package changed; a content hash over the dependency closure is the upgrade.
    if (stamps[directory] === stamp) {
      outcomes.set(directory, { status: 'cached' });
      continue;
    }
    if (typeof manifest.scripts?.[BUILD_SCRIPT] !== 'string') {
      outcomes.set(
        directory,
        (await builtEntriesPresent(directory, manifest))
          ? { status: 'cached' }
          : { status: 'failed', reason: 'it has no build script and no built entries' },
      );
      continue;
    }
    // A named home isolates stamps, not the working directory of an arbitrary build script.
    // Never let a checkout package rebuild the distribution serving another environment.
    if (childEnvironment.PO_CHECKOUT_PACKAGES) {
      const pinned: Record<string, string> = JSON.parse(childEnvironment.PO_CHECKOUT_PACKAGES);
      const source = await getFs().realpath(directory);
      // A private checkout must be a direct child of .po/<same environment>/build.
      // Both source and checkout are canonical; never infer isolation from the working directory.
      const checkout = childEnvironment.PO_CHECKOUT_ROOT;
      const name = childEnvironment.PO_ENVIRONMENT;
      const build = checkout && cliHost.path.dirname(checkout);
      const privateCheckout =
        checkout &&
        name &&
        build &&
        build === cliHost.path.resolve(build, '../../..', '.po', name, 'build') &&
        globalRoot === cliHost.path.join(checkout, '.po', name);
      if (!privateCheckout && Object.values(pinned).includes(source)) {
        // The developer builds the checkout, so a current build is as good as one sync ran itself.
        if (await builtSinceSourceChanged(directory, manifest)) {
          await recordStamp(directory);
          outcomes.set(directory, { status: 'cached' });
        } else
          outcomes.set(directory, {
            status: 'failed',
            reason:
              'its build is missing or older than its source; run pnpm build in the checkout (sync never rebuilds a shared checkout package)',
          });
        continue;
      }
    }
    const binary = cliHost.execPath;
    if (!binary) {
      outcomes.set(directory, { status: 'failed', reason: 'Host executable is unavailable.' });
      continue;
    }
    onCommand(`upm run ${BUILD_SCRIPT} (in ${directory})`);
    const packageName = manifest.name ?? directory;
    onNotice(`building ${packageName}`, packageName);
    const result = await runBuildScript(binary, directory, childEnvironment, timeoutMs);
    if (result.status === 0 && !result.timedOut && !result.leftRunning) {
      // The stamp after the build, as the sync pointer records it: a build that writes into
      // src/ or package.json must not look changed to the next sync.
      await recordStamp(directory);
      outcomes.set(directory, { status: 'built' });
      continue;
    }
    const exit = result.timedOut
      ? `timed out after ${String(timeoutMs / MILLISECONDS_PER_SECOND)} s`
      : result.status === 0 && result.leftRunning
        ? 'it exited but left processes running, which were stopped'
        : (result.error?.message ?? `exit ${String(result.status ?? result.signal)}`);
    outcomes.set(directory, {
      status: 'failed',
      reason: `upm run ${BUILD_SCRIPT} failed (${exit})`,
      stderr: stderrTail(result.stderr),
    });
  }
  return outcomes;
}
