import {
  findPluginManifestPathAsync,
  type GitPluginSource,
  isRemotePluginSource,
  type NpmPluginSource,
  type PluginEntry,
  type PluginManifestMetadata,
  type PluginSkillDiscovery,
} from '@agimon-ai/po-config/domains';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem, type PoPlatform } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit, type Path } from 'effect';

import { parseManifest, type PluginContent } from './content';
const INSTALL_MARKER = '.po-plugin.json';
const INSTALL_MARKER_VERSION = 1;
const VERIFIED_ARCHIVE = '.po-plugin.tgz';
const OUTPUT_LIMIT = 64 * 1024;
/** The staging project that declares the one npm plugin being installed. */
const STAGING_PACKAGE_NAME = 'po-plugin-staging';
const LATEST_TAG = 'latest';

type PoExtendedProcessSpawner = NonNullable<PoPlatform['spawnExtendedProcess']>;
type Invocation = Context.Service.Shape<typeof PoInvocation>;

interface CommandOptions {
  cwd?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  invocation?: Invocation;
}

interface InstallMarker {
  version: number;
  source: GitPluginSource | NpmPluginSource;
}

interface InspectedPluginManifest {
  skillDiscovery: PluginSkillDiscovery;
  manifest: PluginManifestMetadata;
}

export interface PluginSourceMaterializers {
  git: (source: GitPluginSource, workspace: string) => Promise<string>;
  npm: (source: NpmPluginSource, workspace: string) => Promise<string>;
}

export interface PluginMaterializerOptions {
  content?: PluginContent;
  materializers?: Partial<PluginSourceMaterializers>;
  fs: FileSystem;
  path: Path.Path;
  spawnExtendedProcess?: PoExtendedProcessSpawner;
  readOrigin?: () => Promise<string | null>;
  homeDirectory?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  invocation?: Invocation;
}

function appendOutput(current: string, chunk: Uint8Array): string {
  const next = current + new TextDecoder('utf-8', { ignoreBOM: true }).decode(chunk);
  return next.length <= OUTPUT_LIMIT ? next : next.slice(-OUTPUT_LIMIT);
}

async function runCommand(
  spawnExtendedProcess: PoExtendedProcessSpawner,
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<string> {
  const program = Effect.callback<string, Error>((resume) => {
    const child = spawnExtendedProcess(command, args, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: options.environment ?? {},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const onStdout = (chunk: Uint8Array) => {
      stdout = appendOutput(stdout, chunk);
    };
    const onStderr = (chunk: Uint8Array) => {
      stderr = appendOutput(stderr, chunk);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(new Cause.UnknownError(error, `Failed to run ${command}: ${error.message}`)));
    };
    const onClose = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resume(Effect.succeed(stdout.trim()));
        return;
      }
      const outcome = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
      const details = stderr.trim() || stdout.trim();
      resume(
        Effect.fail(
          new Cause.UnknownError(
            { code, signal },
            `${command} ${args.join(' ')} failed with ${outcome}${details ? `\n${details}` : ''}`,
          ),
        ),
      );
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onClose);
    return Effect.sync(() => {
      settled = true;
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    });
  });
  if (!options.invocation) {
    throw new Error('Git plugin materialization requires an admitted PoInvocation.');
  }
  const runOptions = options.signal ? { signal: options.signal } : undefined;
  const exit = await options.invocation.runExit(program, runOptions);
  options.signal?.throwIfAborted();
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

function assertContained(path: Path.Path, root: string, candidate: string, label: string): void {
  const relative = path.relative(root, candidate);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return;
  throw new Error(`${label} resolves outside ${root}`);
}

async function createUniqueDirectory(
  fileSystem: FileSystem,
  path: Path.Path,
  parent: string,
  prefix: string,
): Promise<string> {
  for (;;) {
    const candidate = path.join(parent, `${prefix}${crypto.randomUUID()}`);
    const created = await fileSystem.createDir(candidate, { recursive: false, mode: 0o700 }, io);
    if (created.ok) return candidate;
    if (created.error.code === 'already_exists') continue;
    getOrThrow(created);
  }
}

async function writeExclusiveFile(
  fileSystem: FileSystem,
  targetPath: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  if (!fileSystem.writeFileWithOptions) {
    throw new Error('FileSystem does not support exclusive writes');
  }
  getOrThrow(await fileSystem.writeFileWithOptions(targetPath, content, { flag: 'wx', mode }, io));
}

async function materializeGitSource(
  spawnExtendedProcess: PoExtendedProcessSpawner,
  path: Path.Path,
  source: GitPluginSource,
  workspace: string,
  admittedEnvironment: Readonly<Record<string, string | undefined>> = {},
  runtime: Pick<CommandOptions, 'signal' | 'invocation'> = {},
): Promise<string> {
  const checkout = path.join(workspace, 'checkout');
  const pluginRoot = source.path ? path.resolve(checkout, source.path) : checkout;
  if (source.path) assertContained(path, checkout, pluginRoot, 'Git plugin path');
  const cloneArgs = ['clone', '--filter=blob:none'];
  if (source.path) cloneArgs.push('--sparse', '--no-checkout');
  cloneArgs.push(source.url, checkout);
  const environment = { ...admittedEnvironment, GIT_TERMINAL_PROMPT: '0' };
  const commandOptions: CommandOptions = {
    environment,
    ...(runtime.signal ? { signal: runtime.signal } : {}),
    ...(runtime.invocation ? { invocation: runtime.invocation } : {}),
  };
  await runCommand(spawnExtendedProcess, 'git', cloneArgs, commandOptions);

  if (source.path) {
    await runCommand(spawnExtendedProcess, 'git', ['sparse-checkout', 'set', '--no-cone', '--', source.path], {
      cwd: checkout,
      ...commandOptions,
    });
  }
  if (source.sha) {
    await runCommand(spawnExtendedProcess, 'git', ['checkout', source.sha], { cwd: checkout, ...commandOptions });
    const checkedOutSha = await runCommand(spawnExtendedProcess, 'git', ['rev-parse', 'HEAD'], {
      cwd: checkout,
      ...commandOptions,
    });
    if (checkedOutSha.toLowerCase() !== source.sha.toLowerCase()) {
      throw new Error(`Checked out Git SHA ${checkedOutSha} does not match requested SHA ${source.sha}`);
    }
  } else if (source.ref) {
    await runCommand(spawnExtendedProcess, 'git', ['checkout', source.ref], { cwd: checkout, ...commandOptions });
  } else if (source.path) {
    await runCommand(spawnExtendedProcess, 'git', ['checkout'], { cwd: checkout, ...commandOptions });
  }

  return pluginRoot;
}

/**
 * Installs an npm plugin into the staging workspace with upm: a one-dependency
 * project, never a spawned package manager. upm runs no lifecycle scripts, and
 * its store is Po's shared `<po home>/store`.
 */
async function materializeNpmSource(
  fileSystem: FileSystem,
  source: NpmPluginSource,
  workspace: string,
  options: PluginMaterializerOptions,
): Promise<string> {
  const { path } = options;
  if (source.integrity) {
    if (!source.registry || !source.version) throw new Error('Pinned npm plugins require a registry and exact version');
    const { fetchVerifiedPluginArchive } = await import('@agimon-ai/po-core/verifiedArchive');
    const { bytes, files } = await fetchVerifiedPluginArchive({
      registry: source.registry,
      name: source.package,
      version: source.version,
      integrity: source.integrity,
      fetch: options.fetch ?? fetch,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (files.has(INSTALL_MARKER) || files.has(VERIFIED_ARCHIVE))
      throw new Error('Plugin contains reserved cache metadata');
    const root = path.join(workspace, 'verified');
    getOrThrow(await fileSystem.createDir(root, { recursive: true, mode: 0o700 }, io));
    for (const [name, contents] of files) {
      const file = path.join(root, name);
      getOrThrow(await fileSystem.createDir(path.dirname(file), { recursive: true }, io));
      await writeExclusiveFile(fileSystem, file, contents, 0o600);
    }
    await writeExclusiveFile(fileSystem, path.join(root, VERIFIED_ARCHIVE), bytes, 0o600);
    return root;
  }
  const prefix = path.join(workspace, 'npm');
  getOrThrow(await fileSystem.createDir(prefix, { recursive: true }, io));
  getOrThrow(
    await fileSystem.writeFile(
      path.join(prefix, 'package.json'),
      `${JSON.stringify(
        { name: STAGING_PACKAGE_NAME, private: true, dependencies: { [source.package]: source.version ?? LATEST_TAG } },
        null,
        2,
      )}\n`,
      io,
    ),
  );
  // Loaded on demand so upm stays off the path of every plugin that is already cached.
  const environment = options.environment ?? {};
  const homeDirectory = options.homeDirectory ?? environment.HOME;
  const configuredPoHome = environment.PO_HOME?.trim();
  if (!homeDirectory && (!configuredPoHome || !path.isAbsolute(configuredPoHome))) {
    throw new Error('npm plugin materialization requires an injected homeDirectory or absolute PO_HOME.');
  }
  const { installRuntimePackages } = await import('@agimon-ai/po-host-node/runtimePackages');
  await installRuntimePackages({
    dir: prefix,
    poHome: poHomeDirectory(homeDirectory ?? '', environment, path),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(source.registry ? { registry: source.registry } : {}),
  });
  const pluginRoot = path.resolve(prefix, 'node_modules', ...source.package.split('/'));
  assertContained(path, path.join(prefix, 'node_modules'), pluginRoot, 'npm plugin package');
  // upm links each package into node_modules; the copy reads the linked directory.
  return getOrThrow(await fileSystem.canonicalPath(pluginRoot, io));
}

async function pathType(fileSystem: FileSystem, target: string): Promise<'directory' | 'missing' | 'other'> {
  const info = await fileSystem.fileInfo(target, io);
  if (!info.ok) {
    if (info.error.code === 'not_found') return 'missing';
    throw getOrThrow(info);
  }
  return info.value.kind === 'directory' ? 'directory' : 'other';
}

async function validatePluginManifest(
  fileSystem: FileSystem,
  path: Path.Path,
  pluginRoot: string,
  manifestPath: string,
  content?: PluginContent,
): Promise<InspectedPluginManifest> {
  try {
    const text = getOrThrow(await fileSystem.readTextFile(manifestPath, io));
    const rootManifest = manifestPath === path.join(pluginRoot, 'plugin.json');
    const parsed = content ? await content.metadata(text, rootManifest) : parseManifest(text, rootManifest);
    return { ...parsed, manifest: { ...parsed.manifest, path: manifestPath } };
  } catch (error) {
    throw new Error(
      `Invalid plugin manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    );
  }
}

async function walkDirectory(
  fileSystem: FileSystem,
  path: Path.Path,
  root: string,
  current: string,
  out: Array<{ relative: string; kind: 'file' | 'directory' | 'symlink' }>,
): Promise<void> {
  const entries = getOrThrow(await fileSystem.listDir(current, io));
  for (const entry of entries) {
    const relative = path.relative(root, entry.path);
    out.push({ relative, kind: entry.kind });
    if (entry.kind === 'directory') {
      await walkDirectory(fileSystem, path, root, entry.path, out);
    }
  }
}

/** A descriptor marker is not proof that a pinned cached package still contains the reviewed files. */
async function verifyPinnedInstallation(
  fileSystem: FileSystem,
  path: Path.Path,
  directory: string,
  source: NpmPluginSource,
  content?: PluginContent,
): Promise<void> {
  if (!source.integrity) return;
  const { verifiedArchiveFiles } = await import('@agimon-ai/po-core/verifiedArchive');
  const archivePath = path.join(directory, VERIFIED_ARCHIVE);
  const archiveInfo = getOrThrow(await fileSystem.fileInfo(archivePath, io));
  if (archiveInfo.kind !== 'file' || archiveInfo.size > 32 * 1024 * 1024)
    throw new Error('Pinned plugin archive is not a bounded regular file');
  const files = await (content?.archive ?? verifiedArchiveFiles)(
    new Uint8Array(getOrThrow(await fileSystem.readBinaryFile(archivePath, io))),
    source.integrity,
  );
  const manifestBytes = files.get('package.json');
  const manifest: unknown = manifestBytes ? JSON.parse(new TextDecoder().decode(manifestBytes)) : undefined;
  const manifestRecord =
    typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : undefined;
  if (manifestRecord?.name !== source.package || manifestRecord?.version !== source.version) {
    throw new Error('Pinned plugin package identity mismatch');
  }
  for (const [relative, bytes] of files) {
    const file = path.join(directory, relative);
    const info = getOrThrow(await fileSystem.fileInfo(file, io));
    const cached = info.kind === 'file' ? getOrThrow(await fileSystem.readBinaryFile(file, io)) : undefined;
    if (!cached || cached.length !== bytes.length || !bytes.every((byte, index) => cached[index] === byte)) {
      throw new Error(`Pinned plugin cache contents do not match release: ${relative}`);
    }
  }
  const entries: Array<{ relative: string; kind: 'file' | 'directory' | 'symlink' }> = [];
  await walkDirectory(fileSystem, path, directory, directory, entries);
  for (const { relative, kind } of entries) {
    if (
      kind === 'symlink' ||
      (kind !== 'directory' &&
        relative !== INSTALL_MARKER &&
        relative !== VERIFIED_ARCHIVE &&
        !files.has(relative.split(path.sep).join('/')))
    ) {
      throw new Error(`Pinned plugin cache contains an unexpected entry: ${relative}`);
    }
  }
}

async function inspectInstallation(
  fileSystem: FileSystem,
  path: Path.Path,
  entry: PluginEntry,
  content?: PluginContent,
): Promise<InspectedPluginManifest | false> {
  const type = await pathType(fileSystem, entry.directory);
  if (type === 'missing') return false;
  if (type !== 'directory') throw new Error(`Remote plugin cache path is not a directory: ${entry.directory}`);
  if (!entry.source || !isRemotePluginSource(entry.source)) {
    throw new Error(`Remote plugin entry is missing its source: ${entry.name ?? entry.directory}`);
  }

  let marker: InstallMarker;
  try {
    marker = JSON.parse(
      getOrThrow(await fileSystem.readTextFile(path.join(entry.directory, INSTALL_MARKER), io)),
    ) as InstallMarker;
  } catch (error) {
    throw new Error(`Remote plugin cache is not managed by Po: ${entry.directory}`, { cause: error });
  }
  if (marker.version !== INSTALL_MARKER_VERSION || JSON.stringify(marker.source) !== JSON.stringify(entry.source)) {
    throw new Error(`Remote plugin cache metadata does not match ${entry.name ?? entry.directory}: ${entry.directory}`);
  }
  if (entry.source.type === 'npm' && entry.source.integrity)
    await verifyPinnedInstallation(fileSystem, path, entry.directory, entry.source, content);
  const manifestPath = await findPluginManifestPathAsync(fileSystem, entry.directory, io, path);
  if (!manifestPath) {
    throw new Error(`Remote plugin cache is missing a supported plugin manifest: ${entry.directory}`);
  }
  return validatePluginManifest(fileSystem, path, entry.directory, manifestPath, content);
}

async function copyDirectoryRecursive(
  fileSystem: FileSystem,
  path: Path.Path,
  sourceDirectory: string,
  destinationDirectory: string,
): Promise<void> {
  if (path.basename(sourceDirectory) === '.git') return;
  getOrThrow(await fileSystem.createDir(destinationDirectory, { recursive: true }, io));
  const entries = getOrThrow(await fileSystem.listDir(sourceDirectory, io));
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const destination = path.join(destinationDirectory, entry.name);
    if (entry.kind === 'directory') {
      await copyDirectoryRecursive(fileSystem, path, entry.path, destination);
    } else if (entry.kind === 'file') {
      if (fileSystem.copyFile) {
        getOrThrow(await fileSystem.copyFile(entry.path, destination, undefined, io));
      } else {
        getOrThrow(
          await fileSystem.writeFile(destination, getOrThrow(await fileSystem.readBinaryFile(entry.path, io)), io),
        );
      }
    }
  }
}

async function copyPluginSource(
  fileSystem: FileSystem,
  path: Path.Path,
  sourceRoot: string,
  destination: string,
): Promise<void> {
  if ((await pathType(fileSystem, sourceRoot)) !== 'directory') {
    throw new Error(`Materialized plugin source is not a directory: ${sourceRoot}`);
  }
  await copyDirectoryRecursive(fileSystem, path, sourceRoot, destination);
}

function isRenameRace(error: unknown): boolean {
  const candidate = error as { code?: string; nativeCode?: string; details?: { nativeCode?: string } };
  const code = candidate.code;
  const nativeCode = candidate.nativeCode ?? candidate.details?.nativeCode;
  return (
    code === 'EEXIST' ||
    code === 'ENOTEMPTY' ||
    code === 'already_exists' ||
    code === 'not_empty' ||
    nativeCode === 'EEXIST' ||
    nativeCode === 'ENOTEMPTY'
  );
}

async function installRemotePlugin(
  fileSystem: FileSystem,
  path: Path.Path,
  entry: PluginEntry,
  materializers: PluginSourceMaterializers,
  content?: PluginContent,
): Promise<PluginEntry> {
  if (!entry.source || !isRemotePluginSource(entry.source)) return entry;
  const existingManifest = await inspectInstallation(fileSystem, path, entry, content);
  if (existingManifest) return { ...entry, ...existingManifest };

  const parent = path.dirname(entry.directory);
  getOrThrow(await fileSystem.createDir(parent, { recursive: true, mode: 0o700 }, io));
  if ((await pathType(fileSystem, parent)) !== 'directory') {
    throw new Error(`Remote plugin cache root is not a directory: ${parent}`);
  }
  if (fileSystem.setMode) {
    getOrThrow(await fileSystem.setMode(parent, 0o700, io));
  }
  const workspace = await createUniqueDirectory(fileSystem, path, parent, '.plugin-staging-');
  const installation = path.join(workspace, 'installation');
  try {
    const sourceRoot =
      entry.source.type === 'git'
        ? await materializers.git(entry.source, workspace)
        : await materializers.npm(entry.source, workspace);
    await copyPluginSource(fileSystem, path, sourceRoot, installation);
    const manifestPath = await findPluginManifestPathAsync(fileSystem, installation, io, path);
    if (!manifestPath) {
      throw new Error(`Remote plugin ${entry.name ?? entry.directory} does not contain a supported plugin manifest`);
    }
    await validatePluginManifest(fileSystem, path, installation, manifestPath);
    const markerPath = path.join(installation, INSTALL_MARKER);
    if ((await pathType(fileSystem, markerPath)) !== 'missing') {
      throw new Error(`Remote plugin contains reserved cache metadata path: ${INSTALL_MARKER}`);
    }
    const marker: InstallMarker = { version: INSTALL_MARKER_VERSION, source: entry.source };
    await writeExclusiveFile(fileSystem, markerPath, `${JSON.stringify(marker, null, 2)}\n`, 0o600);
    try {
      getOrThrow(await fileSystem.renameFile(installation, entry.directory, io));
    } catch (error) {
      if (!isRenameRace(error)) throw error;
      getOrThrow(await fileSystem.remove(installation, { recursive: true, force: true }, io));
      const racedManifest = await inspectInstallation(fileSystem, path, entry, content);
      if (!racedManifest) throw new Error(`Remote plugin installation race left no cache: ${entry.directory}`);
      return { ...entry, ...racedManifest };
    }
    const installedManifest = await inspectInstallation(fileSystem, path, entry, content);
    if (!installedManifest) throw new Error(`Remote plugin installation left no cache: ${entry.directory}`);
    return { ...entry, ...installedManifest };
  } catch (error) {
    throw new Error(
      `Failed to install remote plugin ${entry.name ?? entry.directory}: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    );
  } finally {
    getOrThrow(await fileSystem.remove(workspace, { recursive: true, force: true }, io));
  }
}

/** Downloads selected remote plugins once into their content-addressed cache directories. */
export async function materializePluginEntries(
  entries: readonly PluginEntry[],
  options: PluginMaterializerOptions,
): Promise<PluginEntry[]> {
  const { path } = options;
  const fileSystem = options.fs;
  if (!fileSystem) throw new Error('Plugin materializer requires an injected filesystem.');
  const materializers: PluginSourceMaterializers = {
    git:
      options.materializers?.git ??
      ((source, workspace) => {
        if (!options.spawnExtendedProcess) {
          throw new Error('Git plugin materialization requires an injected spawnExtendedProcess.');
        }
        return materializeGitSource(options.spawnExtendedProcess, path, source, workspace, options.environment, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.invocation ? { invocation: options.invocation } : {}),
        });
      }),
    npm:
      options.materializers?.npm ??
      ((source, workspace) => materializeNpmSource(fileSystem, source, workspace, options)),
  };
  return Promise.all(
    entries.map((entry) => installRemotePlugin(fileSystem, path, entry, materializers, options.content)),
  );
}
