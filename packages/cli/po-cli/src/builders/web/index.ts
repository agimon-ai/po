import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow, pathExists } from '@agimon-ai/po-core/platform';

import { cliHost, type GlobalWebBuild, type GlobalWebBuildPlugin, path, pathToFileURL } from '../../bin/hostBootstrap';
import { BUILD_RECORD } from '../../composition/syncService/layout';
import { snapshotFiles, statSignature } from '../server/packageUrl';
import { compareCodeUnits, type DeclaredWebPlugin } from './webPluginManifest';
import { scanWebPlugins } from './webPluginScan';

const WEB_PACKAGE = '@agimon-ai/po-web';
const WEB_PACKAGE_ROOT_ENV = 'PO_WEB_PACKAGE_ROOT';

/** The package roots a set of compositions activates, without blocking a live host. */
export async function compositionPackageRoots(
  compositions: readonly { packageEntries: readonly string[] }[],
  files: FileSystem = cliHost.files(),
  manifests = new Map<string, Promise<boolean>>(),
): Promise<string[]> {
  const roots = await Promise.all(
    compositions
      .flatMap((composition) => composition.packageEntries)
      .map((entry) => packageRootOf(entry, files, manifests)),
  );
  return [...new Set(roots.filter((root) => root !== undefined))];
}

export async function packageRootOf(
  entryPath: string,
  files: FileSystem = cliHost.files(),
  manifests = new Map<string, Promise<boolean>>(),
): Promise<string | undefined> {
  let directory = path.dirname(entryPath);
  for (;;) {
    let present = manifests.get(directory);
    if (!present) {
      present = pathExists(files, path.join(directory, 'package.json'), BACKGROUND_CONTEXT);
      manifests.set(directory, present);
    }
    if (await present) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function resolveWebPackageRoot(repoRoot: string, environment: Record<string, string | undefined>): string | undefined {
  const override = environment[WEB_PACKAGE_ROOT_ENV];
  if (override !== undefined && override !== '') return path.resolve(override);
  try {
    return path.dirname(
      cliHost.moduleLoader.resolve(`${WEB_PACKAGE}/package.json`, pathToFileURL(path.join(repoRoot, 'package.json'))),
    );
  } catch {
    try {
      return path.dirname(cliHost.moduleLoader.resolve(`${WEB_PACKAGE}/package.json`, new URL(import.meta.url)));
    } catch {
      return undefined;
    }
  }
}

/** The installed po-web host version the global web build would use, or `none` when it is not installed. */
export async function webHostVersion(
  poHome: string,
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
  files: FileSystem = cliHost.files(poHome),
): Promise<string> {
  const webRoot = resolveWebPackageRoot(poHome, environment);
  if (webRoot === undefined) return 'none';
  try {
    const manifest = JSON.parse(
      getOrThrow(await files.readTextFile(path.join(webRoot, 'package.json'), BACKGROUND_CONTEXT)),
    ) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : 'unversioned';
  } catch (error) {
    return `unreadable:${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Bumped whenever the build's output layout changes, so an old layout is never reused. */
const GLOBAL_BUILD_FORMAT = 'global-web-5';
export { BUILD_RECORD };
/** Po packages the host shell bundles, the Po members of the bundle's shared runtimes. */
const HOST_SHELL_PACKAGES = [
  '@agimon-ai/po-core',
  '@agimon-ai/po-web-dashboard',
  '@agimon-ai/po-web-components',
  '@agimon-ai/po-web-security',
];

/** Catalog owners baked into the shell, independent of the active optional plugins. */
export async function webShellLocaleRoots(
  poHome: string,
  environment: Record<string, string | undefined>,
  files: FileSystem,
): Promise<string[]> {
  const root = resolveWebPackageRoot(poHome, environment);
  if (root === undefined || !(await pathExists(files, path.join(root, 'package.json'), BACKGROUND_CONTEXT))) return [];
  const parent = pathToFileURL(path.join(root, 'package.json'));
  return [
    root,
    ...[...HOST_SHELL_PACKAGES, '@agimon-ai/po-identity'].flatMap((name) => {
      try {
        return [path.dirname(cliHost.moduleLoader.resolve(`${name}/package.json`, parent))];
      } catch (error) {
        if ((error as { code?: string }).code !== 'MODULE_NOT_FOUND')
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        return [];
      }
    }),
  ];
}

// The child has not seen any plugin input if its own bundler fails to load.
const BOOTSTRAP_FAILURE_EXIT = 78;
class WebBuilderUnavailable extends Error {}

const BUILD_CHILD_SCRIPT = `
const [bundleUrl, request] = process.argv.slice(1);
let started = false;
try {
  const { bundleCockpitWeb } = await import(bundleUrl);
  if (typeof bundleCockpitWeb !== 'function') throw new Error('Web bundler entry is unavailable.');
  const { hostRoot, pluginRoots, outDir } = JSON.parse(request);
  started = true;
  const result = await bundleCockpitWeb({
    hostRoot,
    pluginRoots,
    outDir,
    onNotice: (message) => process.stderr.write(message + '\\n'),
  });
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = started ? 1 : ${BOOTSTRAP_FAILURE_EXIT};
}
`;

/** One build's record: the publishable build, whose plugins carry each copy's package and slot closure. */
export type GlobalWebBuildRecord = GlobalWebBuild;

export interface GlobalWebBuildInput {
  /** Po's global home; builds land in `<home>/build/web/<key>/`. */
  poHome: string;
  files?: FileSystem;
  /** The union of every scope's package roots; roots without a poWeb block are ignored. */
  pluginRoots: readonly string[];
  environment?: Record<string, string | undefined>;
  onNotice?: (message: string) => void;
  /** Test seam over the child-process build. */
  runBuild?: (request: { hostRoot: string; pluginRoots: string[]; outDir: string }) => Promise<BuildOutput>;
  /** Test seam over package resolution. */
  resolveWebRoot?: (repoRoot: string, environment: Record<string, string | undefined>) => string | undefined;
}

interface BuildOutput {
  assetsDir: string;
  pluginsDir: string;
  plugins: GlobalWebBuildPlugin[];
  pluginStyles: Record<string, string>;
  baseStyle: string;
}

export type GlobalWebBuildResult =
  | { status: 'built' | 'cached'; build: GlobalWebBuildRecord }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; stage?: 'bootstrap' };

/**
 * The size+mtime signature of every file a plugin package hands the build: its manifest
 * plus the whole top-level folder of the client entry and of each declared export, so an
 * edited import or a rebuilt dist chunk changes the key, not only the entry file.
 */
async function packageSignature(packageDir: string, entries: readonly string[], files: FileSystem): Promise<string> {
  try {
    // Resolve the package link once. Snapshot traversal still rejects links inside the package.
    const root = getOrThrow(await files.canonicalPath(packageDir, BACKGROUND_CONTEXT));
    const selected = new Set<string>();
    for (const entry of entries) {
      const target = path.join(root, path.relative(packageDir, entry));
      for (const file of await snapshotFiles(root, target, files)) selected.add(file);
    }
    return await statSignature(root, [...selected].sort(), files);
  } catch (error) {
    // A declared export that is not built yet must not block the build; it only weakens the key.
    return `unreadable:${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The content key of a build: the format, the host package when there is one, then every
 * plugin package's file signature. A changed source or dist file or a changed plugin set
 * yields a new key; roots that declare no plugin do not take part.
 */
export async function globalBuildKey(
  format: string,
  hostRoot: string | undefined,
  plugins: readonly DeclaredWebPlugin[],
  files: FileSystem = cliHost.files(),
): Promise<string> {
  const parts: string[] = [format];
  if (hostRoot !== undefined) {
    parts.push(
      `host:${hostRoot}:${getOrThrow(await files.readTextFile(path.join(hostRoot, 'package.json'), BACKGROUND_CONTEXT))}`,
    );
    parts.push(
      `\0host-files:${await packageSignature(hostRoot, [path.join(hostRoot, 'src', 'web', 'index.html')], files)}`,
    );
    // The shell bundles these from the host's own node_modules. A checkout rebuilds them in place without touching
    // the host manifest, so their built files key the build too; a missing one only weakens the key.
    for (const name of HOST_SHELL_PACKAGES) {
      const packageDir = path.join(hostRoot, 'node_modules', ...name.split('/'));
      parts.push(`\0shell:${name}\0${await packageSignature(packageDir, [path.join(packageDir, 'dist')], files)}`);
    }
  }
  const entries = new Map<string, string[]>();
  for (const plugin of [...plugins].sort((a, b) => compareCodeUnits(a.pluginId, b.pluginId))) {
    parts.push(`\0${plugin.pluginId}:${plugin.packageDir}:${plugin.client.entry}`);
    const list = entries.get(plugin.packageDir) ?? [];
    list.push(path.join(plugin.packageDir, plugin.client.entry));
    entries.set(plugin.packageDir, list);
  }
  for (const packageDir of [...entries.keys()].sort())
    parts.push(`\0${packageDir}\0${await packageSignature(packageDir, entries.get(packageDir) ?? [], files)}`);
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join(''))),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

function bundleModuleUrl(): string {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'mjs';
  return new URL(`./bundle.${extension}`, import.meta.url).href;
}

/** Runs Vite in a child process so its module graph and caches never stay in the server heap. */
async function runBuildProcess(
  request: { hostRoot: string; pluginRoots: string[]; outDir: string },
  environment: Record<string, string | undefined>,
  onNotice: (message: string) => void,
): Promise<BuildOutput> {
  const args = [
    ...(cliHost.hostProcess.execArgv ?? []),
    '--input-type=module',
    '--eval',
    BUILD_CHILD_SCRIPT,
    bundleModuleUrl(),
    JSON.stringify(request),
  ];
  let stdout: string;
  let stderr: string;
  if (!cliHost.execPath) throw new WebBuilderUnavailable('Host executable is unavailable.');
  try {
    const result = await cliHost.runExecutable(cliHost.execPath, args, {
      cwd: request.hostRoot,
      env: environment,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const failed = error as { code?: number | string | null; stdout?: string; stderr?: string };
    const detail = `${failed.stderr || failed.stdout || ''}`.trim();
    if (failed.code === BOOTSTRAP_FAILURE_EXIT || failed.code === 'ENOENT')
      throw new WebBuilderUnavailable(detail || 'Web builder failed to start.', { cause: error });
    throw new Error(detail || `Web build exited with code ${String(failed.code ?? 1)}`, { cause: error });
  }
  for (const line of stderr.split('\n')) if (line.trim()) onNotice(line.trim());
  return JSON.parse(stdout) as BuildOutput;
}

/** A key directory's parsed build record, or undefined when the build is not there (yet). */
export async function readBuildJson<T>(
  directory: string,
  files: FileSystem = cliHost.files(directory),
): Promise<T | undefined> {
  try {
    return JSON.parse(
      getOrThrow(await files.readTextFile(path.join(directory, BUILD_RECORD), BACKGROUND_CONTEXT)),
    ) as T;
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return undefined;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

async function readBuildRecord(directory: string, files?: FileSystem): Promise<GlobalWebBuildRecord | undefined> {
  const record = await readBuildJson<Omit<GlobalWebBuildRecord, 'webDirectory' | 'pluginsDirectory'>>(directory, files);
  if (
    record === undefined ||
    !Array.isArray(record.plugins) ||
    record.plugins.some((plugin) => typeof plugin.slot !== 'string')
  )
    return undefined;
  return { ...record, webDirectory: path.join(directory, 'web'), pluginsDirectory: path.join(directory, 'plugins') };
}

function webBuildsRoot(poHome: string): string {
  return path.join(poHome, 'build', 'web');
}

/** The complete global web build of one key, or undefined when it is not there. Never builds. */
export async function readGlobalWebBuildRecord(
  poHome: string,
  key: string,
  files?: FileSystem,
): Promise<GlobalWebBuildRecord | undefined> {
  return readBuildRecord(path.join(webBuildsRoot(poHome), key), files);
}

/**
 * The key of the most recently written complete global web build, for a server that starts
 * before sync ever wrote a pointer. Temporary build folders start with a dot and are skipped.
 */
export async function newestGlobalWebBuildKey(
  poHome: string,
  files: FileSystem = cliHost.files(poHome),
): Promise<string | undefined> {
  const root = webBuildsRoot(poHome);
  const listed = await files.listDir(root, BACKGROUND_CONTEXT);
  if (!listed.ok && listed.error.code === 'not_found') return undefined;
  const records = await Promise.all(
    getOrThrow(listed)
      .filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.'))
      .map(async (entry) => {
        const info = await files.fileInfo(path.join(root, entry.name, BUILD_RECORD), BACKGROUND_CONTEXT);
        if (!info.ok && info.error.code === 'not_found') return undefined;
        return { name: entry.name, modified: getOrThrow(info).mtimeMs };
      }),
  );
  return records.filter((entry) => entry !== undefined).sort((left, right) => right.modified - left.modified)[0]?.name;
}

/**
 * Builds into a temporary sibling of `directory`, writes the build record last, and renames
 * the result into place, so a key directory is always complete. Losing the rename to another
 * process that finished the same key is fine: its bytes are identical. A key directory without
 * its record is incomplete, so it is moved aside and replaced once.
 */
async function makeSiblingTempDir(buildsRoot: string, key: string, files: FileSystem): Promise<string> {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = path.join(buildsRoot, `.${key}-${globalThis.crypto.randomUUID().slice(0, 8)}`);
    const created = await files.createDir(candidate, { recursive: false }, BACKGROUND_CONTEXT);
    if (created.ok) return candidate;
    if (created.error.code !== 'already_exists') getOrThrow(created);
  }
  throw new Error(`Could not create a temporary build directory for '${key}'.`);
}

export async function buildKeyDirectory(
  buildsRoot: string,
  key: string,
  directory: string,
  build: (temporary: string) => Promise<object>,
  files: FileSystem = cliHost.files(buildsRoot),
): Promise<void> {
  getOrThrow(await files.createDir(buildsRoot, { recursive: true }, BACKGROUND_CONTEXT));
  const temporary = await makeSiblingTempDir(buildsRoot, key, files);
  const stale = `${temporary}.stale`;
  try {
    const record = await build(temporary);
    getOrThrow(
      await files.writeFile(
        path.join(temporary, BUILD_RECORD),
        `${JSON.stringify(record, null, 2)}\n`,
        BACKGROUND_CONTEXT,
      ),
    );
    for (let attempt = 0; ; attempt += 1) {
      const moved = await files.renameFile(temporary, directory, BACKGROUND_CONTEXT);
      if (moved.ok) return;
      if ((await readBuildJson(directory, files)) !== undefined) return;
      if (attempt > 0) getOrThrow(moved);
      // Rename (not rm) so a directory another process completes meanwhile is never half-deleted.
      const movedAside = await files.renameFile(directory, stale, BACKGROUND_CONTEXT);
      if (!movedAside.ok && movedAside.error.code !== 'not_found') getOrThrow(movedAside);
    }
  } finally {
    getOrThrow(await files.remove(temporary, { recursive: true, force: true }, BACKGROUND_CONTEXT));
    getOrThrow(await files.remove(stale, { recursive: true, force: true }, BACKGROUND_CONTEXT));
  }
}

const pendingBuilds = new Map<string, Promise<unknown>>();

/** Joins a build of the same key that is already running in this process instead of starting another. */
export async function singleFlightBuild<T>(key: string, run: () => Promise<T>): Promise<T> {
  const pending = pendingBuilds.get(key);
  if (pending !== undefined) return pending as Promise<T>;
  const started = run();
  pendingBuilds.set(key, started);
  try {
    return await started;
  } finally {
    pendingBuilds.delete(key);
  }
}

/**
 * Ensures the one global web build for the given plugin roots exists and returns it.
 *
 * The output is `<home>/build/web/<key>/`, built in a temporary directory and renamed into
 * place, so a key directory is always complete; an existing key builds nothing. Each
 * plugin shares one content-hashed Tailwind stylesheet with the shell and fallback template.
 */
type ResolvedGlobalWebBuild =
  | { status: 'resolved'; webRoot: string; pluginRoots: string[]; key: string; buildsRoot: string; directory: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

/** The build key for these plugin roots and where its build lives, without building anything. */
async function resolveGlobalWebBuild(input: GlobalWebBuildInput): Promise<ResolvedGlobalWebBuild> {
  const environment = input.environment ?? cliHost.runtime.environment ?? {};
  const webRoot = (input.resolveWebRoot ?? resolveWebPackageRoot)(input.poHome, environment);
  if (
    webRoot === undefined ||
    !(await pathExists(
      input.files ?? cliHost.files(input.poHome),
      path.join(webRoot, 'package.json'),
      BACKGROUND_CONTEXT,
    ))
  )
    return { status: 'skipped', reason: `${WEB_PACKAGE} is not installed; no web composition is published` };
  const pluginRoots = [...new Set(input.pluginRoots.map((root) => path.resolve(root)))].sort();
  let key: string;
  try {
    key = await globalBuildKey(
      GLOBAL_BUILD_FORMAT,
      webRoot,
      await scanWebPlugins(webRoot, pluginRoots, input.onNotice ?? ((): void => {})),
      input.files,
    );
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
  const buildsRoot = path.join(input.poHome, 'build', 'web');
  return { status: 'resolved', webRoot, pluginRoots, key, buildsRoot, directory: path.join(buildsRoot, key) };
}

/** Whether the global build for these plugin roots exists, for a check that must not build. */
export async function readGlobalWebBuildStatus(
  input: GlobalWebBuildInput,
): Promise<
  | { status: 'current' | 'missing'; key: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string }
> {
  const resolved = await resolveGlobalWebBuild(input);
  if (resolved.status !== 'resolved') return resolved;
  return {
    status: (await readBuildRecord(resolved.directory, input.files)) === undefined ? 'missing' : 'current',
    key: resolved.key,
  };
}

export async function ensureGlobalWebBuild(input: GlobalWebBuildInput): Promise<GlobalWebBuildResult> {
  const environment = input.environment ?? cliHost.runtime.environment ?? {};
  const notice = input.onNotice ?? ((): void => {});
  const resolved = await resolveGlobalWebBuild(input);
  if (resolved.status !== 'resolved') return resolved;
  const { webRoot, pluginRoots, key, buildsRoot, directory } = resolved;
  const existing = await readBuildRecord(directory, input.files);
  if (existing !== undefined) return { status: 'cached', build: existing };
  return singleFlightBuild(key, async (): Promise<GlobalWebBuildResult> => {
    try {
      await buildKeyDirectory(
        buildsRoot,
        key,
        directory,
        async (temporary) => {
          const request = { hostRoot: webRoot, pluginRoots, outDir: temporary };
          const output = await (input.runBuild ?? ((value) => runBuildProcess(value, environment, notice)))(request);
          return {
            key,
            plugins: output.plugins,
            pluginStyles: output.pluginStyles,
            baseStyle: output.baseStyle,
          };
        },
        input.files,
      );
      const build = await readBuildRecord(directory, input.files);
      if (build === undefined) throw new Error(`The web build '${key}' was not recorded.`);
      return { status: 'built', build };
    } catch (error) {
      if (error instanceof WebBuilderUnavailable)
        return { status: 'failed', stage: 'bootstrap', reason: error.message };
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

type MountPluginRecord = { pluginId: string; packageDir: string; isHost: boolean };

/** The plugin copies a mount runs, host plugins plus its own roots', at most one per pluginId (first wins). */
function mountPluginCopies<T extends MountPluginRecord>(
  build: { plugins: readonly T[] },
  packageRoots: readonly string[],
): T[] {
  const roots = new Set(packageRoots.map((root) => path.resolve(root)));
  const seen = new Set<string>();
  return build.plugins.filter((plugin) => {
    if (!plugin.isHost && !roots.has(path.resolve(plugin.packageDir))) return false;
    if (seen.has(plugin.pluginId)) return false;
    seen.add(plugin.pluginId);
    return true;
  });
}

/** The `pluginId` values a mount runs: the host's plugins plus those of its own package roots, deduplicated. */
export function mountWebPluginIds(
  build: { plugins: readonly MountPluginRecord[] },
  packageRoots: readonly string[],
): string[] {
  return mountPluginCopies(build, packageRoots).map((plugin) => plugin.pluginId);
}

/** The slots a mount runs: one copy per pluginId, the first in build order. */
export function mountWebPluginSlots(
  build: { plugins: readonly (MountPluginRecord & { slot: string })[] },
  packageRoots: readonly string[],
): string[] {
  return mountPluginCopies(build, packageRoots).map((plugin) => plugin.slot);
}

/**
 * The package roots among `packageRoots` that declare a web plugin the build has no slot for:
 * a package that was not synced yet, or was left out of the build. Their names, else their roots.
 */
export async function unslottedWebPackages(
  build: { plugins: readonly MountPluginRecord[] },
  packageRoots: readonly string[],
  files: FileSystem = cliHost.files(),
  onNotice?: (message: string) => void,
): Promise<string[]> {
  const slotted = new Set(build.plugins.map((plugin) => path.resolve(plugin.packageDir)));
  const missing: string[] = [];
  for (const root of new Set(packageRoots.map((entry) => path.resolve(entry)))) {
    if (slotted.has(root)) continue;
    let manifest: { name?: unknown; poWeb?: unknown };
    try {
      manifest = JSON.parse(
        getOrThrow(await files.readTextFile(path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
      ) as typeof manifest;
    } catch {
      onNotice?.('Could not read web package manifest; skipping slot check.');
      continue;
    }
    if (manifest.poWeb === undefined) continue;
    missing.push(typeof manifest.name === 'string' ? manifest.name : root);
  }
  return missing;
}

/** The pluginIds with more than one installed copy among the host and these roots, each with its slots in build order. */
export function duplicatePluginCopies(
  build: { plugins: readonly (MountPluginRecord & { slot: string })[] },
  packageRoots: readonly string[],
): Map<string, string[]> {
  const roots = new Set(packageRoots.map((root) => path.resolve(root)));
  const slotsById = new Map<string, string[]>();
  for (const plugin of build.plugins) {
    if (!plugin.isHost && !roots.has(path.resolve(plugin.packageDir))) continue;
    const slot = plugin.slot;
    const slots = slotsById.get(plugin.pluginId) ?? [];
    if (!slots.includes(slot)) slots.push(slot);
    slotsById.set(plugin.pluginId, slots);
  }
  return new Map([...slotsById].filter(([, slots]) => slots.length > 1));
}
