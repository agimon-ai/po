import { getOrThrow, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigDiagnostic } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { readPoConfigSourcesAsync, type PoConfigSource } from '../layeredConfig';
import {
  PRESETS_FILE,
  composePresetsConfig,
  composePresetsConfigLenient,
  isLocalPackageSpecifier,
  resolvePackageConfigurations,
  type PresetsConfig,
  type PresetsDocument,
  type PackageNameResolver,
  type ResolvedPackageConfiguration,
} from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

const PACKAGE_MANIFEST = 'package.json';
const SCOPE_PREFIX = '@';

export interface ReadPresetsConfigOptions {
  readonly path: ConfigPath;
  /** Defaults to the host's home directory. */
  readonly homeDirectory?: string;
  /** Admitted environment for locating Po home and distribution overrides. Defaults to empty. */
  readonly environment?: Record<string, string | undefined>;
  /**
   * Names the package a layer specifier stands for. Pass one built from a
   * precomputed composition on the edge; by default local paths are answered
   * from their package.json over `fs`.
   */
  readonly resolvePackageName?: PackageNameResolver;
  readonly workspaceSource?: Parameters<typeof readPoConfigSourcesAsync>[7];
}

/** `@scope/name/sub` to `@scope/name`, `name/sub` to `name`. */
function bareSpecifierName(specifier: string): string {
  const segments = specifier.split('/');
  return segments.slice(0, specifier.startsWith(SCOPE_PREFIX) ? 2 : 1).join('/');
}

async function localPackageNameAsync(
  path: ConfigPath,
  fs: FileSystem,
  specifier: string,
  baseDirectory: string,
  context: IoContext,
): Promise<string | undefined> {
  const target = path.resolve(baseDirectory, specifier);
  const real = await fs.canonicalPath(target, context);
  if (!real.ok && real.error.code === 'not_found') return undefined;
  const info = await fs.fileInfo(getOrThrow(real), context);
  if (!info.ok && info.error.code === 'not_found') return undefined;
  if (getOrThrow(info).kind !== 'directory') return undefined;
  const text = await readTextIfExists(fs, path.join(target, PACKAGE_MANIFEST), context);
  if (text === undefined) return undefined;
  let manifest: { name?: unknown } | null;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    // Discovery only checks for a duplicate desktop default. Package loading validates the manifest.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  return typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : undefined;
}

/**
 * Only the desktop distribution asks for package names, and only of the
 * `default` packages, so those are the local paths read ahead of the
 * synchronous composition.
 */
async function precomputedPackageNames(
  path: ConfigPath,
  fs: FileSystem,
  sources: ReadonlyArray<PoConfigSource<PresetsDocument>>,
  environment: Record<string, string | undefined>,
  context: IoContext,
): Promise<PackageNameResolver> {
  const names = new Map<string, string | undefined>();
  const key = (specifier: string, baseDirectory: string) => `${baseDirectory}\0${specifier}`;
  if (environment.PO_DISTRIBUTION === 'desktop') {
    for (const source of sources) {
      const packages = (source.document.default as { packages?: unknown } | undefined)?.packages;
      if (!Array.isArray(packages)) continue;
      for (const entry of packages) {
        const raw = typeof entry === 'string' ? entry : (entry as { name?: unknown } | null)?.name;
        if (typeof raw !== 'string' || !isLocalPackageSpecifier(raw.trim(), path)) continue;
        const specifier = raw.trim();
        names.set(
          key(specifier, source.baseDirectory),
          await localPackageNameAsync(path, fs, specifier, source.baseDirectory, context),
        );
      }
    }
  }
  return (specifier, baseDirectory) =>
    isLocalPackageSpecifier(specifier, path) ? names.get(key(specifier, baseDirectory)) : bareSpecifierName(specifier);
}

async function readPresetSources(
  path: ConfigPath,
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  options: ReadPresetsConfigOptions,
): Promise<{
  sources: Array<PoConfigSource<PresetsDocument>>;
  environment: Record<string, string | undefined>;
  resolvePackageName: PackageNameResolver;
}> {
  if (options.homeDirectory === undefined) {
    throw new Error('ReadPresetsConfigOptions.homeDirectory is required; inject HostRuntime.homeDirectory.');
  }
  const homeDirectory = options.homeDirectory;
  const environment = options.environment ?? {};
  const sources = await readPoConfigSourcesAsync<PresetsDocument>(
    fs,
    PRESETS_FILE,
    repoRoot,
    context,
    homeDirectory,
    environment,
    path,
    options.workspaceSource,
  );
  const resolvePackageName =
    options.resolvePackageName ?? (await precomputedPackageNames(path, fs, sources, environment, context));
  return { sources, environment, resolvePackageName };
}

/** Reads layers and presets over a FileSystem; the same answer as `loadPresetsConfig`. */
export async function readPresetsConfig(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  options: ReadPresetsConfigOptions,
): Promise<PresetsConfig> {
  const path = options.path;
  const { sources, environment, resolvePackageName } = await readPresetSources(path, fs, repoRoot, context, options);
  return composePresetsConfig(path, sources, repoRoot, environment, resolvePackageName);
}

/** As `readPresetsConfig`, tolerating unknown keys and reporting them. */
export async function readPresetsConfigLenient(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  options: ReadPresetsConfigOptions,
): Promise<{ config: PresetsConfig; diagnostics: ConfigDiagnostic[] }> {
  const path = options.path;
  const { sources, environment, resolvePackageName } = await readPresetSources(path, fs, repoRoot, context, options);
  return composePresetsConfigLenient(path, sources, repoRoot, environment, resolvePackageName);
}

/**
 * Reads local package names over a FileSystem, then finds package-owned config.
 * Keeps the original specifiers, source directories, and default/selected-layer order.
 * Missing or invalid local manifests do not match a package name.
 */
export async function readPackageConfigurations(
  fs: FileSystem,
  config: PresetsConfig,
  names: string[],
  packageName: string,
  context: IoContext,
  path: ConfigPath,
): Promise<ResolvedPackageConfiguration[]> {
  const packageNames = new Map<string, string | undefined>();
  const key = (specifier: string, baseDirectory: string) => `${baseDirectory}\0${specifier}`;
  for (const definition of [config.default, ...names.map((name) => config.layers[name])]) {
    if (!definition) continue;
    for (const entry of definition.packages ?? []) {
      if (typeof entry === 'string' || entry.config === undefined || !isLocalPackageSpecifier(entry.name, path)) {
        continue;
      }
      const entryKey = key(entry.name, definition.baseDirectory);
      if (!packageNames.has(entryKey)) {
        packageNames.set(
          entryKey,
          await localPackageNameAsync(path, fs, entry.name, definition.baseDirectory, context),
        );
      }
    }
  }
  return resolvePackageConfigurations(config, names, packageName, (specifier, baseDirectory) =>
    packageNames.get(key(specifier, baseDirectory)),
  );
}

export { isLocalPackageSpecifier, layerEntries, resolveLayers, resolvePackageConfigurations } from './core';
export type {
  LayerDefinition,
  LayerPackage,
  LayerPackageConfig,
  LayerResolvers,
  PresetDefinition,
  PresetsConfig,
  PackageNameResolver,
  ResolvedLayerDefinition,
  ResolvedPackageConfiguration,
} from './core';
