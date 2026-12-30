import { isLocalPackageSpecifier, type PresetsConfig } from '@agimon-ai/po-config/presets';
import { formatMessage } from '@agimon-ai/po-core/locale';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readBoundedFile,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { poHomeDirectory, poRuntimeDirectory } from '@agimon-ai/po-core/runtimePiSettings';
import { fetchVerifiedPluginArchive, verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';

import { cliHost, type InstallRuntimePackagesOptions, path } from '../../bin/hostBootstrap';
import { poPackageRoot } from '../../builders/cli/entryResolution';
import { createLayerResolvers, type ExtensionLayerResolvers } from '../../builders/cli/extensionAssembler';

const { consumerPackageEntry, splitPackageSpecifier, checkoutPackageRoot } = cliHost.drivers.modules;
const { installRuntimePackages, resolveNewest } = cliHost.drivers.packages;

const NPM_SOURCE_PREFIX = 'npm:';
const FILE_SPECIFIER_PREFIX = 'file:';
const WORKSPACE_SPECIFIER_PREFIX = 'workspace:';
/** Root target of a staged catalogue archive: always the staged workspace, never the registry. */
const CATALOG_WORKSPACE_TARGET = 'workspace:*';
/** Where catalogue archives are unpacked inside the runtime, one directory per archive hash. */
const CATALOG_STAGING_DIRECTORY = 'catalog';
const RUNTIME_PACKAGE_NAME = 'po-runtime';
const UNPINNED_PACKAGE_RANGE = '*';
const PACKAGE_MANIFEST = 'package.json';
const NODE_MODULES = 'node_modules';
const PACKAGE_CATALOG_ENV = 'PO_PACKAGE_CATALOG';
/** The registry catalogue a release writes into the CLI package: `<package root>/dist/catalog/index.json`. */
const BUNDLED_CATALOG_SEGMENTS = ['dist', 'catalog', 'index.json'] as const;
/** The catalogue a checkout build writes beside `dist`, where a rebuild does not wipe it. Never published. */
const CHECKOUT_CATALOG_FILE = 'catalog.json';
const NO_CURATED_CATALOG = 'This CLI has no curated release catalog.';
/** upm error codes that mean the registry could not be reached, so the store may still answer. */
const NETWORK_FAILURE_CODES = new Set(['ENETWORK', 'ETIMEDOUT', 'EREGISTRY']);

function overridePackageName(selector: string): string {
  const separatorIndex = selector.indexOf('@', selector.startsWith('@') ? 1 : 0);
  return separatorIndex === -1 ? selector : selector.slice(0, separatorIndex);
}

/**
 * Runtime compatibility pins and same-major patches for current foundation packages.
 * Package managers only honor overrides from the install root, so published extensions
 * cannot carry these fixes in their own manifests.
 */
export const SAFE_TRANSITIVE_OVERRIDES = {
  // ponytail: Pin for Pi 1.10.0's declaration API; advance with the host's Pi version.
  '@earendil-works/pi-codemode': '1.10.0',
  '@hono/node-server@2.0.0 - 2.0.9': '^2.0.10',
  '@opentelemetry/core@2.0.0 - 2.7.999': '2.8.0',
  'brace-expansion@1.0.0 - 1.1.20': '^1.1.21',
  'brace-expansion@5.0.0 - 5.0.11': '^5.0.12',
  'hono@4.0.0 - 4.13.25': '4.13.26',
  'js-yaml@4.0.0 - 4.3.1': '^4.3.2',
  'js-yaml@5.0.0 - 5.2.1': '^5.2.2',
  'liquidjs@10.0.0 - 10.27.1': '^10.27.2',
  'minimatch@11.0.0 - 11.0.24': '^11.0.25',
  'protobufjs@8.0.0 - 8.7.1': '^8.7.2',
  'semver@7.0.0 - 7.8.5': '^7.8.6',
  'undici@7.0.0 - 7.30.0': '^7.30.1',
  'ws@8.0.0 - 8.22.999': '^8.23.0',
} as const satisfies Readonly<Record<string, string>>;

const SAFE_TRANSITIVE_PACKAGE_NAMES = new Set(Object.keys(SAFE_TRANSITIVE_OVERRIDES).map(overridePackageName));

export interface EnsureLayerPackagesOptions {
  /**
   * The Po root whose layers name the packages. Its own node_modules chain is
   * resolved first; what it cannot provide is installed into the one runtime
   * every root shares, `<po home>/runtime`.
   */
  repoRoot: string;
  config: PresetsConfig;
  layers: readonly string[];
  environment?: Record<string, string | undefined>;
  /**
   * Move every managed package to its newest published version.
   *
   * Launch installs what a selection needs and nothing more, so a session never
   * pays for a registry round trip. Sync is the explicit maintenance command and
   * is the only caller that asks for this.
   */
  refresh?: boolean;
  /**
   * Packages installed into the runtime whatever the root resolves itself, such as the
   * catalogue's `install` list. A `name@version` specifier pins that exact version; a
   * catalogue archive for the name still wins. Refresh never moves a pinned name.
   */
  specifiers?: readonly string[];
  /**
   * Make the runtime manifest declare exactly this run's packages (the specifiers, the
   * selected names and their catalogue dependencies), so pruning can drop anything else.
   * Without it the manifest only grows.
   */
  exactManifest?: boolean;
  /** Keep other staged runtime workspaces during a curated transaction. */
  preserveWorkspaces?: boolean;
  /** Receives one human-readable line per package decision. */
  onProgress?: (message: string) => void;
  /** Optional terminal presentation. Package-manager diagnostics are forwarded unchanged. */
  translateProgress?: PackageProgressTranslate;
}

export interface LayerPackageInstallerDependencies {
  /** Install seam; the default installs `<po home>/runtime` with upm. */
  install?: (options: InstallRuntimePackagesOptions) => Promise<unknown>;
  resolvers?: ExtensionLayerResolvers;
  /** Registry lookup seam; the default resolves the newest allowed version with upm. */
  publishedVersion?: (name: string) => Promise<string>;
  /** Server-verified archives only. Never populated from an API request. */
  catalog?: PackageCatalog;
}

/** One managed package moving from the installed version to the newest published one. */
export interface LayerPackageUpdate {
  name: string;
  from: string;
  to: string;
}

export interface LayerPackageResult {
  /** Sources installed because a configured extension could not be resolved. */
  installed: string[];
  /** Packages this run moved to a newer published version. */
  updated: LayerPackageUpdate[];
  /** Packages left at the installed version because the registry could not be read. */
  unchecked: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function withoutConflictingTransitiveOverrides(value: unknown): Record<string, unknown> {
  const overrides = recordValue(value);
  for (const [selector, replacement] of Object.entries(overrides)) {
    if (SAFE_TRANSITIVE_PACKAGE_NAMES.has(overridePackageName(selector))) {
      delete overrides[selector];
    } else if (isRecord(replacement)) {
      overrides[selector] = withoutConflictingTransitiveOverrides(replacement);
    }
  }
  return overrides;
}

/** Earlier versions overrode catalog packages with relative `file:` targets; any other override is not Po's. */
function withoutCatalogOverrides(overrides: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(overrides).filter(
      ([, replacement]) => !(typeof replacement === 'string' && replacement.startsWith(FILE_SPECIFIER_PREFIX)),
    ),
  );
}

/** The published (non-local, required) package specifiers the default and the given layers name. */
function configuredPackageSpecifiers(config: PresetsConfig, layers: readonly string[]): string[] {
  const specifiers = new Set<string>();
  const selectedDefinitions = [
    ...(config.default ? [config.default] : []),
    ...layers.map((layerName) => {
      const layer = config.layers[layerName];
      if (!layer) throw new Error(`Unknown layer: ${layerName}`);
      return layer;
    }),
  ];
  for (const layer of selectedDefinitions) {
    for (const configured of layer.packages ?? []) {
      const specifier = typeof configured === 'string' ? configured : configured.name;
      const optional = typeof configured !== 'string' && configured.optional === true;
      if (!optional && !isLocalPackageSpecifier(specifier, path)) specifiers.add(specifier);
    }
  }
  return [...specifiers];
}

function resolvePackageEntries(resolvers: ExtensionLayerResolvers, specifier: string): string[] | undefined {
  const entries = resolvers.optionalPackageEntries?.(specifier);
  if (entries !== undefined) return entries;
  const entry = resolvers.optionalPackageEntry(specifier);
  return entry ? [entry] : undefined;
}

async function accessible(file: string): Promise<boolean> {
  const fs = cliHost.files();
  if (!fs.access) throw new Error('File access checks unavailable.');
  const result = await fs.access(file, undefined, BACKGROUND_CONTEXT);
  if (!result.ok && result.error.code === 'not_found') return false;
  getOrThrow(result);
  return true;
}

async function readRuntimeManifest(
  manifestPath: string,
): Promise<{ current: string | undefined; manifest: Record<string, unknown> }> {
  const current = await readTextIfExists(cliHost.files(), manifestPath, BACKGROUND_CONTEXT);
  if (current === undefined) return { current, manifest: { name: RUNTIME_PACKAGE_NAME, private: true } };
  const parsed: unknown = JSON.parse(current);
  if (!isRecord(parsed)) throw new Error(`Po runtime package manifest at ${manifestPath} must be a JSON object.`);
  return { current, manifest: parsed };
}

/** Names the runtime manifest already declares: what earlier runs, from any root, installed there. */
async function declaredRuntimePackages(runtimeDirectory: string): Promise<Set<string>> {
  const manifestPath = path.join(runtimeDirectory, PACKAGE_MANIFEST);
  return new Set(Object.keys(recordValue((await readRuntimeManifest(manifestPath)).manifest.dependencies)));
}

/**
 * Adds a package set and the patched transitive policy to the shared runtime manifest.
 *
 * `targets` pins names to exact versions or `workspace:*`. `catalogWorkspaces` maps each
 * staged catalogue archive's name to its directory relative to the runtime; the manifest
 * lists exactly those directories as its `workspaces`, so a catalogue package's dependency
 * on another one links the staged copy instead of reaching the registry. Both `overrides` and
 * `pnpm.overrides` are written; upm reads both.
 * With `exact`, declared names outside `sources` are dropped instead of kept.
 */
export async function ensureManagedPackageManifest(
  runtimeDirectory: string,
  sources: readonly string[],
  targets: ReadonlyMap<string, string> = new Map(),
  catalogWorkspaces: Readonly<Record<string, string>> = {},
  exact = false,
  preserveWorkspaces = false,
): Promise<boolean> {
  const manifestPath = path.join(runtimeDirectory, PACKAGE_MANIFEST);
  const { current, manifest } = await readRuntimeManifest(manifestPath);

  const declared = recordValue(manifest.dependencies);
  const sourceNames = new Set(sources.map(packageName));
  const dependencies = exact
    ? Object.fromEntries(Object.entries(declared).filter(([name]) => sourceNames.has(name)))
    : declared;
  // Every root shares this manifest, so a catalog archive another process staged (a desktop
  // build, say) may not exist for this one: without a staged copy here it falls back to the
  // registry, which keeps the whole set installable. `file:` targets are what earlier
  // versions wrote for archives.
  for (const [name, declared] of Object.entries(dependencies)) {
    if (Object.hasOwn(catalogWorkspaces, name)) {
      dependencies[name] = CATALOG_WORKSPACE_TARGET;
    } else if (
      typeof declared === 'string' &&
      (declared.startsWith(FILE_SPECIFIER_PREFIX) || declared.startsWith(WORKSPACE_SPECIFIER_PREFIX))
    ) {
      if (!preserveWorkspaces) dependencies[name] = UNPINNED_PACKAGE_RANGE;
    }
  }
  for (const source of sources) {
    const name = packageName(source);
    const target = targets.get(name);
    // An exact target is what makes an update reach the store: a package manager keeps a
    // locked version whenever the recorded range still admits it.
    if (target !== undefined) dependencies[name] = target;
    else if (!Object.hasOwn(dependencies, name)) dependencies[name] = UNPINNED_PACKAGE_RANGE;
  }
  manifest.dependencies = dependencies;
  // Po owns the runtime's workspaces: exactly the staged archives, which reach only each other.
  const keptWorkspaces: string[] = [];
  if (preserveWorkspaces) {
    for (const relative of stringList(manifest.workspaces) ?? []) {
      const previous = await readRuntimeManifest(path.join(runtimeDirectory, relative, PACKAGE_MANIFEST));
      if (typeof previous.manifest.name === 'string' && !Object.hasOwn(catalogWorkspaces, previous.manifest.name))
        keptWorkspaces.push(relative);
    }
  }
  const workspaces = [...new Set([...keptWorkspaces, ...Object.values(catalogWorkspaces)])].sort();
  if (workspaces.length > 0) manifest.workspaces = workspaces;
  else delete manifest.workspaces;
  // Nested and overlapping consumer rules can take precedence in cases that retain
  // vulnerable versions, so Po owns these package-specific selectors recursively.
  manifest.overrides = {
    ...withoutCatalogOverrides(withoutConflictingTransitiveOverrides(manifest.overrides)),
    ...SAFE_TRANSITIVE_OVERRIDES,
  };
  const pnpm = recordValue(manifest.pnpm);
  pnpm.overrides = {
    ...withoutCatalogOverrides(withoutConflictingTransitiveOverrides(pnpm.overrides)),
    ...SAFE_TRANSITIVE_OVERRIDES,
  };
  manifest.pnpm = pnpm;

  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  if (serialized === current) return false;
  getOrThrow(await cliHost.files().createDir(runtimeDirectory, { recursive: true }, BACKGROUND_CONTEXT));
  await writeFileAtomic(cliHost.files(runtimeDirectory), manifestPath, serialized, BACKGROUND_CONTEXT, cliHost.path);
  return true;
}

/** Finds required npm packages selected by defaults and active layers that Po cannot resolve. */
export function missingLayerPackageSpecifiers(
  config: PresetsConfig,
  layers: readonly string[],
  resolvers: ExtensionLayerResolvers,
): string[] {
  return configuredPackageSpecifiers(config, layers).filter(
    (specifier) => resolvePackageEntries(resolvers, specifier) === undefined,
  );
}

/** Whether `root`'s own node_modules chain holds the package, walked the way Node looks it up from `root`. */
async function ownsPackage(name: string, root: string): Promise<boolean> {
  for (let directory = path.resolve(root); ; directory = path.dirname(directory)) {
    if (await accessible(path.join(directory, NODE_MODULES, name, PACKAGE_MANIFEST))) return true;
    if (path.dirname(directory) === directory) return false;
  }
}

/**
 * The required npm packages the default and the given layers name that `root` does not get
 * from its own node_modules chain: what the shared runtime provides for it, whether it does so
 * already or not yet. Sync declares exactly these, over every root, in the runtime manifest; a
 * name the runtime already provides still counts, or the next exact manifest would drop it.
 */
export async function runtimeLayerPackageSpecifiers(
  config: PresetsConfig,
  layers: readonly string[],
  root: string,
): Promise<string[]> {
  const specifiers = configuredPackageSpecifiers(config, layers);
  const owned = await Promise.all(
    specifiers.map((specifier) => ownsPackage(splitPackageSpecifier(specifier).name, root)),
  );
  return specifiers.filter((_specifier, index) => !owned[index]);
}

function packageName(source: string): string {
  const specifier = source.startsWith(NPM_SOURCE_PREFIX) ? source.slice(NPM_SOURCE_PREFIX.length) : source;
  if (specifier.startsWith('@')) {
    const slash = specifier.indexOf('/');
    const version = slash === -1 ? -1 : specifier.indexOf('@', slash);
    return version === -1 ? specifier : specifier.slice(0, version);
  }
  const version = specifier.indexOf('@');
  return version === -1 ? specifier : specifier.slice(0, version);
}

interface PackageCatalogEntry {
  /** Absolute path of the bundled archive; it takes precedence over `version`. */
  archive?: string;
  /** Per-operation staging identity for externally admitted archives. Never reuse an installed version without verification. */
  stagingNonce?: string;
  /** Exact registry version, pinned when the entry has no archive. */
  version?: string;
  dependencies: readonly string[];
}

interface PackageCatalog {
  packages: ReadonlyMap<string, PackageCatalogEntry>;
  /** Feature packages Po installs out of the box, by name. */
  install: readonly string[];
}

const EMPTY_CATALOG: PackageCatalog = { packages: new Map(), install: [] };

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length === value.length ? strings : undefined;
}

function defaultBundledCatalogPath(): string | undefined {
  try {
    return path.join(poPackageRoot(), ...BUNDLED_CATALOG_SEGMENTS);
  } catch {
    // A bundle with no locatable Po package root has no bundled catalogue to read.
    return undefined;
  }
}

/**
 * The first catalogue present: `PO_PACKAGE_CATALOG` (desktop's archives), then the one
 * a release bundles into the CLI. With neither, the runtime installs only what roots name.
 */
async function packageCatalogPath(environment: Record<string, string | undefined>): Promise<string | undefined> {
  const configured = environment[PACKAGE_CATALOG_ENV]?.trim();
  if (configured) return configured;
  const bundledCatalogPath = defaultBundledCatalogPath();
  if (bundledCatalogPath === undefined) return undefined;
  return (await accessible(bundledCatalogPath)) ? bundledCatalogPath : undefined;
}

async function readPackageCatalog(manifestPath: string | undefined, snapshot?: object): Promise<PackageCatalog> {
  if (!manifestPath) return EMPTY_CATALOG;
  const parsed: unknown =
    snapshot ?? JSON.parse(getOrThrow(await cliHost.files().readTextFile(manifestPath, BACKGROUND_CONTEXT)));
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.packages)) {
    throw new Error(`Unsupported Po package catalog: ${manifestPath}`);
  }
  const packages = new Map<string, PackageCatalogEntry>();
  for (const [name, value] of Object.entries(parsed.packages)) {
    if (
      !isRecord(value) ||
      !Array.isArray(value.dependencies) ||
      (value.archive !== undefined && typeof value.archive !== 'string') ||
      (value.version !== undefined && typeof value.version !== 'string') ||
      (value.archive === undefined && value.version === undefined)
    ) {
      throw new Error(`Invalid package entry for ${name} in ${manifestPath}`);
    }
    const dependencies = stringList(value.dependencies);
    if (!dependencies) throw new Error(`Invalid dependencies for ${name} in ${manifestPath}`);
    const version = typeof value.version === 'string' ? value.version : undefined;
    if (typeof value.archive !== 'string') {
      packages.set(name, { version, dependencies });
      continue;
    }
    const archive = path.resolve(path.dirname(manifestPath), value.archive);
    if (!(await accessible(archive))) throw new Error(`Po package catalog archive is missing: ${archive}`);
    packages.set(name, { archive, version, dependencies });
  }
  const install = parsed.install === undefined ? [] : stringList(parsed.install);
  if (!install) throw new Error(`Invalid install list in ${manifestPath}`);
  const unknown = install.filter((name) => !packages.has(name));
  if (unknown.length > 0) throw new Error(`Po package catalog installs unlisted package(s): ${unknown.join(', ')}`);
  return { packages, install };
}

/** All distribution catalog names, or undefined when no authoritative catalog is available. */
export async function catalogPackageNames(
  environment: Record<string, string | undefined>,
): Promise<ReadonlySet<string> | undefined> {
  const catalogPath = await packageCatalogPath(environment);
  if (catalogPath === undefined) return undefined;
  return new Set((await readPackageCatalog(catalogPath)).packages.keys());
}

/**
 * The catalogue's `install` list as exact `name@version` specifiers for
 * `EnsureLayerPackagesOptions.specifiers`; empty when no catalogue is present.
 */
export async function catalogInstallSpecifiers(
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
): Promise<string[]> {
  const catalog = await readPackageCatalog(await packageCatalogPath(environment));
  return catalog.install.map((name) => {
    const version = catalog.packages.get(name)?.version;
    return version ? `${name}@${version}` : name;
  });
}

/**
 * The installed package roots of the catalogue's `install` list, resolved the way a root
 * resolves a bare name (its own node_modules, then the shared runtime). The global web build
 * covers them, so every first-party plugin has a slot; a name not installed yet is left out.
 */
export async function catalogPackageRoots(
  globalRoot: string,
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
): Promise<string[]> {
  const roots: string[] = [];
  for (const name of (await readPackageCatalog(await packageCatalogPath(environment))).install) {
    const manifest = consumerPackageEntry(`${name}/${PACKAGE_MANIFEST}`, globalRoot, environment);
    if (manifest !== undefined)
      roots.push(path.dirname(getOrThrow(await cliHost.files().canonicalPath(manifest, BACKGROUND_CONTEXT))));
  }
  return roots;
}

/** SHA-256 of the catalogue file in use, or `none` when no catalogue is present. */
export async function packageCatalogHash(
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
): Promise<string> {
  const catalogPath = await packageCatalogPath(environment);
  if (!catalogPath) return 'none';
  return sha256(getOrThrow(await cliHost.files().readBinaryFile(catalogPath, BACKGROUND_CONTEXT)));
}

/** Exact target per catalogue name: its staged workspace for an archive, else its registry version. */
function catalogTargets(catalog: PackageCatalog): Map<string, string> {
  return new Map(
    [...catalog.packages].flatMap(([name, entry]) => {
      if (entry.archive !== undefined) return [[name, CATALOG_WORKSPACE_TARGET] as const];
      return entry.version !== undefined ? [[name, entry.version] as const] : [];
    }),
  );
}

const tarDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
const TAR_BLOCK_SIZE = 512;
const TAR_EXECUTABLE_BITS = 0o111;

function tarString(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return tarDecoder.decode(field.subarray(0, end === -1 ? field.length : end));
}

function tarNumber(block: Uint8Array, start: number, length: number): number {
  const field = block.subarray(start, start + length);
  // GNU base-256: the high bit of the first byte marks a big-endian binary number.
  if ((field[0]! & 0x80) !== 0) return field.subarray(1).reduce((value, byte) => value * 256 + byte, field[0]! & 0x7f);
  const text = tarString(block, start, length).trim();
  return text === '' ? 0 : Number.parseInt(text, 8);
}

/** The `path` record of a pax extended header, if it has one. */
function paxPath(data: Uint8Array): string | undefined {
  let found: string | undefined;
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(tarDecoder.decode(data.subarray(offset, space)), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = tarDecoder.decode(data.subarray(space + 1, offset + length - 1));
    const separator = record.indexOf('=');
    if (record.slice(0, separator) === 'path') found = record.slice(separator + 1);
    offset += length;
  }
  return found;
}

/**
 * Unpacks a gzipped npm package archive into `destination`, dropping the archive's top
 * directory (`package/`) as npm does. Only files and directories are written: npm package
 * archives carry no links, and an entry that would land outside `destination` is refused.
 */
async function extractPackageArchive(archive: string, compressed: Blob, destination: string): Promise<void> {
  const fs = cliHost.files();
  if (!fs.writeFileWithOptions) throw new Error('File creation with mode unavailable.');
  const inflated = compressed.stream().pipeThrough(new DecompressionStream('gzip'));
  const data = new Uint8Array(await new Response(inflated).arrayBuffer());
  let offset = 0;
  let nextPath: string | undefined;
  while (offset + TAR_BLOCK_SIZE <= data.length) {
    const header = data.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((byte) => byte === 0)) break;
    const size = tarNumber(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const body = data.subarray(offset + TAR_BLOCK_SIZE, offset + TAR_BLOCK_SIZE + size);
    offset += TAR_BLOCK_SIZE + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (type === 'x' || type === 'L') {
      nextPath = type === 'x' ? (paxPath(body) ?? nextPath) : tarString(body, 0, body.length);
      continue;
    }
    if (type === 'g') continue;
    const prefix = tarString(header, 345, 155);
    const name = nextPath ?? (prefix ? `${prefix}/${tarString(header, 0, 100)}` : tarString(header, 0, 100));
    nextPath = undefined;
    if (type !== '0' && type !== '\0' && type !== '5') continue;
    const relative = name.split('/').slice(1).join('/');
    if (relative === '') continue;
    const target = path.resolve(destination, relative);
    if (!target.startsWith(`${destination}${path.sep}`)) {
      throw new Error(`Po package catalog archive ${archive} has an entry outside the package: ${name}`);
    }
    if (type === '5') {
      getOrThrow(await fs.createDir(target, { recursive: true }, BACKGROUND_CONTEXT));
      continue;
    }
    getOrThrow(await fs.createDir(path.dirname(target), { recursive: true }, BACKGROUND_CONTEXT));
    const executable = (tarNumber(header, 100, 8) & TAR_EXECUTABLE_BITS) !== 0;
    getOrThrow(await fs.writeFileWithOptions(target, body, { mode: executable ? 0o755 : 0o644 }, BACKGROUND_CONTEXT));
  }
}

/** Dependency fields of a staged manifest that may name another catalogue package. */
const STAGED_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/**
 * Unpacks one catalogue archive into `<runtime>/catalog/<hash>` and returns that directory
 * relative to the runtime, with the catalogue names its manifest depends on.
 *
 * upm only installs a package from a directory as a workspace: a `file:` archive takes its own
 * dependencies from the registry, so one catalogue archive could not depend on another. In the
 * staged manifest every dependency on another catalogue archive becomes `workspace:*`, so the
 * catalogue's copy wins whatever range the package declared, and `devDependencies`, which a
 * workspace would otherwise install, are dropped. The hash covers the archive bytes and the
 * catalogue's archive names, everything that rewrite reads, so a staged directory is reused.
 */
async function stageCatalogArchive(
  runtimeDirectory: string,
  archive: string,
  archiveNames: ReadonlySet<string>,
  nonce = '',
): Promise<{ relative: string; dependencies: string[] }> {
  const fs = cliHost.files();
  const compressed = new Blob([new Uint8Array(getOrThrow(await fs.readBinaryFile(archive, BACKGROUND_CONTEXT)))]);
  const hash = sha256(
    new Uint8Array(await new Blob([compressed, `\0${[...archiveNames].sort().join('\n')}`, nonce]).arrayBuffer()),
  );
  const relative = `${CATALOG_STAGING_DIRECTORY}/${hash}`;
  const directory = path.join(runtimeDirectory, CATALOG_STAGING_DIRECTORY, hash);
  const stagedManifest = path.join(directory, PACKAGE_MANIFEST);
  const existing = await readTextIfExists(fs, stagedManifest, BACKGROUND_CONTEXT);
  if (existing === undefined) {
    const temporary = `${directory}.${crypto.randomUUID()}.tmp`;
    try {
      await extractPackageArchive(archive, compressed, temporary);
      const manifestPath = path.join(temporary, PACKAGE_MANIFEST);
      const bytes = await readTextIfExists(fs, manifestPath, BACKGROUND_CONTEXT);
      if (bytes === undefined) throw new Error('Po package catalog archive has no package.json: ' + archive);
      const manifest: unknown = JSON.parse(bytes);
      if (!isRecord(manifest)) throw new Error(`Po package catalog archive has an invalid package.json: ${archive}`);
      delete manifest.devDependencies;
      for (const field of STAGED_DEPENDENCY_FIELDS) {
        if (!isRecord(manifest[field])) continue;
        const declared = { ...manifest[field] };
        for (const name of Object.keys(declared)) {
          if (archiveNames.has(name)) declared[name] = CATALOG_WORKSPACE_TARGET;
        }
        manifest[field] = declared;
      }
      getOrThrow(await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, BACKGROUND_CONTEXT));
      const moved = await fs.renameFile(temporary, directory, BACKGROUND_CONTEXT);
      // Another process may have staged the same bytes first.
      if (
        !moved.ok &&
        !(['already_exists', 'not_empty'].includes(moved.error.code) && (await accessible(stagedManifest)))
      )
        throw moved.error;
    } finally {
      getOrThrow(await fs.remove(temporary, { recursive: true, force: true }, BACKGROUND_CONTEXT));
    }
  }
  const staged = recordValue(
    JSON.parse(existing ?? getOrThrow(await fs.readTextFile(stagedManifest, BACKGROUND_CONTEXT))),
  );
  const dependencies = STAGED_DEPENDENCY_FIELDS.flatMap((field) => Object.keys(recordValue(staged[field])));
  return { relative, dependencies: dependencies.filter((name) => archiveNames.has(name)) };
}

/**
 * Stages the archive of every named catalogue package and of every catalogue package those
 * name in turn, since a staged manifest's `workspace:*` needs that workspace present. The
 * result, name to staged directory, feeds `ensureManagedPackageManifest`.
 */
async function stageCatalogArchives(
  runtimeDirectory: string,
  catalog: PackageCatalog,
  names: Iterable<string>,
): Promise<Record<string, string>> {
  const archiveNames = new Set(
    [...catalog.packages].flatMap(([name, entry]) => (entry.archive === undefined ? [] : [name])),
  );
  const staged: Record<string, string> = {};
  const pending = [...names].filter((name) => archiveNames.has(name));
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (Object.hasOwn(staged, name)) continue;
    const { relative, dependencies } = await stageCatalogArchive(
      runtimeDirectory,
      catalog.packages.get(name)!.archive!,
      archiveNames,
      catalog.packages.get(name)!.stagingNonce,
    );
    staged[name] = relative;
    pending.push(...dependencies);
  }
  return staged;
}

/**
 * Removes staged archives the runtime manifest no longer lists as workspaces, and returns their
 * folder names. An install never calls this: a running server imports from these folders (its
 * `.po-snapshots` live there), so sync prunes them under the same gate as the runtime store.
 */
export async function pruneStagedCatalogArchives(runtimeDirectory: string): Promise<string[]> {
  const stagingDirectory = path.join(runtimeDirectory, CATALOG_STAGING_DIRECTORY);
  const fs = cliHost.files();
  const listing = await fs.listDir(stagingDirectory, BACKGROUND_CONTEXT);
  if (!listing.ok && listing.error.code === 'not_found') return [];
  const entries = getOrThrow(listing).map(({ name }) => name);
  const { manifest } = await readRuntimeManifest(path.join(runtimeDirectory, PACKAGE_MANIFEST));
  const kept = new Set((stringList(manifest.workspaces) ?? []).map((relative) => path.basename(relative)));
  return Promise.all(
    entries
      .filter((entry) => !kept.has(entry))
      .map(async (entry) => {
        getOrThrow(
          await fs.remove(path.join(stagingDirectory, entry), { recursive: true, force: true }, BACKGROUND_CONTEXT),
        );
        return entry;
      }),
  );
}

/** Splits `name@version` (scoped or not); the version is absent for a bare name or subpath. */
function splitVersionedSpecifier(specifier: string): { name: string; version?: string } {
  const separator = specifier.indexOf('@', specifier.startsWith('@') ? 1 : 0);
  if (separator === -1) return { name: splitPackageSpecifier(specifier).name };
  return { name: specifier.slice(0, separator), version: specifier.slice(separator + 1) };
}

function npmSources(
  specifiers: readonly string[],
  catalog: PackageCatalog,
  targets: ReadonlyMap<string, string>,
  includeCatalogDependencies = false,
): string[] {
  const names = [...new Set(specifiers.map((specifier) => splitPackageSpecifier(specifier).name))];
  if (includeCatalogDependencies) {
    for (let index = 0; index < names.length; index += 1) {
      for (const dependency of catalog.packages.get(names[index]!)?.dependencies ?? []) {
        if (!names.includes(dependency)) names.push(dependency);
      }
    }
  }
  return names.map((name) => {
    const target = targets.get(name);
    return `${NPM_SOURCE_PREFIX}${name}${target ? `@${target}` : ''}`;
  });
}

type PackageProgressTranslate = (
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;
const englishProgress: PackageProgressTranslate = (_key, fallback, vars) => formatMessage(fallback, vars);

/** Version of a package inside the shared runtime, absent when Po did not install it there. */
async function managedPackageVersion(runtimeDirectory: string, name: string): Promise<string | undefined> {
  const manifestPath = path.join(runtimeDirectory, NODE_MODULES, name, PACKAGE_MANIFEST);
  try {
    const parsed: unknown = JSON.parse(
      getOrThrow(await cliHost.files().readTextFile(manifestPath, BACKGROUND_CONTEXT)),
    );
    return isRecord(parsed) && typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    // An unreadable manifest carries the same meaning as an absent one: nothing
    // usable is installed, so the caller treats the package as uninstalled.
    return undefined;
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/**
 * Installs the runtime, and when the registry cannot be reached installs it again offline:
 * an unchanged lockfile whose packages the store already holds needs no network.
 */
async function installWithOfflineRetry(
  install: NonNullable<LayerPackageInstallerDependencies['install']>,
  options: InstallRuntimePackagesOptions,
  onProgress: ((message: string) => void) | undefined,
  t: PackageProgressTranslate = englishProgress,
): Promise<void> {
  try {
    await install(options);
  } catch (error) {
    const code = errorCode(error);
    const failure = error instanceof Error ? error : new Error(String(error), { cause: error });
    if (typeof code !== 'string' || !NETWORK_FAILURE_CODES.has(code)) throw failure;
    onProgress?.(
      t('cli.sync.install.registryOffline', 'the registry is unreachable ({code}); installing offline from the store', {
        code,
      }),
    );
    try {
      await install({ ...options, preferOffline: false, offline: true });
    } catch {
      // The offline attempt only ever narrows the original failure: the network error
      // explains why the install could not complete, an EOFFLINE miss does not.
      throw failure;
    }
  }
}

interface CheckedPackage {
  name: string;
  from: string;
  to?: string;
  failure?: string;
}

/**
 * Compares every package sync installed against the registry.
 *
 * Only the shared runtime is consulted: a package that resolves from the
 * repository's own modules is not sync's to move, and a package that is not
 * installed yet is already covered by the missing-package path.
 */
async function resolveUpdates(
  runtimeDirectory: string,
  sources: readonly string[],
  publishedVersion: (name: string) => Promise<string>,
  onProgress: ((message: string) => void) | undefined,
  t: PackageProgressTranslate = englishProgress,
): Promise<Pick<LayerPackageResult, 'updated' | 'unchecked'>> {
  const managed = (
    await Promise.all(
      sources.map(async (source) => ({
        name: packageName(source),
        from: await managedPackageVersion(runtimeDirectory, packageName(source)),
      })),
    )
  ).filter((entry): entry is { name: string; from: string } => entry.from !== undefined);
  const checked: CheckedPackage[] = await Promise.all(
    managed.map(async (entry) => {
      try {
        return { ...entry, to: await publishedVersion(entry.name) };
      } catch (error) {
        return { ...entry, failure: (error instanceof Error ? error.message : String(error)).split('\n')[0] };
      }
    }),
  );

  const updated: LayerPackageUpdate[] = [];
  const unchecked: string[] = [];
  for (const entry of checked) {
    if (entry.to === undefined) {
      unchecked.push(entry.name);
      onProgress?.(
        t('cli.sync.install.keptVersion', 'kept {name} {version}: {reason}', {
          name: entry.name,
          version: entry.from,
          reason: entry.failure ?? t('cli.sync.install.noPublishedVersion', 'no published version'),
        }),
      );
      continue;
    }
    if (entry.to === entry.from) continue;
    updated.push({ name: entry.name, from: entry.from, to: entry.to });
    onProgress?.(`${entry.name} ${entry.from} -> ${entry.to}`);
  }
  return { updated, unchecked };
}

/**
 * Installs the selected layer packages a root cannot resolve into the shared runtime,
 * `<po home>/runtime`, and verifies they now resolve.
 *
 * The runtime manifest is the union of what every root asked for. A root adds the
 * packages it is missing; a package it already resolves from its own node_modules stays
 * out unless an earlier run put it there. One name has one version: an exact target
 * (a sync update, a catalog archive or registry pin) replaces the declared range, last
 * writer wins, and a plain `*` never replaces a range already declared.
 *
 * `specifiers` and `exactManifest` only add behaviour: without them, and without a
 * catalogue, a run behaves as it always has.
 */
export async function ensureLayerPackages(
  options: EnsureLayerPackagesOptions,
  dependencies: LayerPackageInstallerDependencies = {},
): Promise<LayerPackageResult> {
  const environment = options.environment ?? cliHost.runtime.environment ?? {};
  const homeDirectory = environment.HOME ?? cliHost.homeDirectory;
  const poHome = poHomeDirectory(homeDirectory, environment, cliHost.path);
  const runtimeDirectory = poRuntimeDirectory(homeDirectory, environment, cliHost.path);
  // The root's own .npmrc routes and authenticates the registries its layers name.
  const npmrcFiles = [path.join(options.repoRoot, '.npmrc')];
  const resolvers = dependencies.resolvers ?? createLayerResolvers(options.repoRoot, environment);
  const external = (specifier: string): boolean =>
    checkoutPackageRoot(packageName(specifier), environment) === undefined;
  const configured = configuredPackageSpecifiers(options.config, options.layers).filter(external);
  const missing = configured.filter((specifier) => resolvePackageEntries(resolvers, specifier) === undefined);
  const declared = await declaredRuntimePackages(runtimeDirectory);
  const managed = configured.filter(
    (specifier) => missing.includes(specifier) || declared.has(splitPackageSpecifier(specifier).name),
  );
  const candidates = (options.specifiers ?? []).filter(external).map(splitVersionedSpecifier);
  if (managed.length === 0 && candidates.length === 0 && options.exactManifest !== true) {
    return { installed: [], updated: [], unchecked: [] };
  }

  const catalog = dependencies.catalog ?? (await readPackageCatalog(await packageCatalogPath(environment)));
  const pins = catalogTargets(catalog);
  const bundled =
    environment.PO_DISTRIBUTION === 'desktop' && options.exactManifest ? environment.PO_DESKTOP_PREBUILT : undefined;
  const requested = [] as typeof candidates;
  for (const candidate of candidates) {
    const { name, version } = candidate;
    const entry = catalog.packages.get(name);
    if (
      bundled &&
      !declared.has(name) &&
      entry?.archive &&
      (!version || version === entry.version) &&
      ((await managedPackageVersion(path.join(bundled, 'runtime'), name)) === entry.version ||
        (entry.version !== undefined &&
          resolvePackageEntries(resolvers, name)?.some((file) =>
            file.startsWith(path.resolve(bundled, '../..', NODE_MODULES, name) + path.sep),
          ) &&
          (await managedPackageVersion(path.resolve(bundled, '../..'), name)) === entry.version))
    )
      continue;
    requested.push(candidate);
  }
  for (const { name, version } of requested) {
    if (version !== undefined && catalog.packages.get(name)?.archive === undefined) pins.set(name, version);
  }
  // A requested package is missing until the runtime holds it at the version it is pinned to.
  const requestedMissing: string[] = [];
  for (const { name, version } of requested) {
    const installed = await managedPackageVersion(runtimeDirectory, name);
    const entry = catalog.packages.get(name);
    const expected = entry?.archive === undefined ? version : entry.version;
    if (installed === undefined || (expected !== undefined && installed !== expected)) requestedMissing.push(name);
  }
  const missingSources = npmSources([...missing, ...requestedMissing], catalog, pins);
  const sources = npmSources([...managed, ...requested.map(({ name }) => name)], catalog, pins, true).filter(external);
  const missingCount = missing.length + requestedMissing.length;

  // Refresh never moves a pinned name: catalogue entries and versioned specifiers stay put.
  const fixedNames = new Set([
    ...catalog.packages.keys(),
    ...requested.filter(({ version }) => version !== undefined).map(({ name }) => name),
  ]);
  const registrySources = sources.filter((source) => !fixedNames.has(packageName(source)));
  const { updated, unchecked } = options.refresh
    ? await resolveUpdates(
        runtimeDirectory,
        registrySources,
        dependencies.publishedVersion ??
          ((name) => resolveNewest(name, { dir: runtimeDirectory, poHome, npmrcFiles, environment })),
        options.onProgress,
        options.translateProgress,
      )
    : { updated: [], unchecked: [] };
  const targets = new Map(
    sources.flatMap((source) => {
      const target = pins.get(packageName(source));
      return target ? [[packageName(source), target] as const] : [];
    }),
  );
  for (const update of updated) targets.set(update.name, update.to);
  // A kept manifest still declares names earlier runs added; their archives are staged too.
  const stagedNames = new Set([...sources.map(packageName), ...(options.exactManifest === true ? [] : declared)]);
  const staged = await stageCatalogArchives(runtimeDirectory, catalog, stagedNames);
  const manifestChanged = await ensureManagedPackageManifest(
    runtimeDirectory,
    sources,
    targets,
    staged,
    options.exactManifest === true,
    options.preserveWorkspaces === true,
  );
  if (missingCount === 0 && !manifestChanged) return { installed: [], updated: [], unchecked };

  const t = options.translateProgress ?? englishProgress;
  const updates = updated.length;
  options.onProgress?.(
    updates > 0
      ? updates === 1
        ? t('cli.sync.install.updateOne', 'installing {count} update', { count: updates })
        : t('cli.sync.install.updateMany', 'installing {count} updates', { count: updates })
      : missingCount > 0
        ? missingCount === 1
          ? t('cli.sync.install.missingOne', 'installing {count} missing package', { count: missingCount })
          : t('cli.sync.install.missingMany', 'installing {count} missing packages', { count: missingCount })
        : t('cli.sync.install.manifest', 'installing the package manifest'),
  );
  try {
    // One install reconciles the complete dependency set written to package.json.
    await installWithOfflineRetry(
      dependencies.install ?? installRuntimePackages,
      {
        dir: runtimeDirectory,
        poHome,
        npmrcFiles,
        environment,
        // A launch never waits on registry revalidation; sync is the command that refreshes.
        preferOffline: options.refresh !== true,
        log: (message, level) => {
          if (level === 'warn') options.onProgress?.(message);
        },
      },
      options.onProgress,
      t,
    );
  } catch (error) {
    const attempted = manifestChanged ? sources : missingSources;
    throw new Error(
      `Failed to reconcile Po layer package(s): ${attempted.join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const unresolved = missing.filter((specifier) => !resolvePackageEntries(resolvers, specifier)?.length);
  if (unresolved.length > 0) {
    throw new Error(
      `Installed Po layer package(s) did not expose the configured Pi extension: ${unresolved.join(', ')}`,
    );
  }
  return { installed: missingSources, updated, unchecked };
}

/** One selector per name in the shared runtime. Caller holds the sync lock throughout. */
export async function ensureRuntimeImportPackage(
  name: string,
  version: string,
  options: { homeDirectory: string; environment: Readonly<Record<string, string | undefined>> },
): Promise<void> {
  const environment = { ...options.environment, HOME: options.homeDirectory };
  const poHome = poHomeDirectory(options.homeDirectory, environment, cliHost.path);
  const directory = poRuntimeDirectory(options.homeDirectory, environment, cliHost.path);
  const manifestPath = path.join(directory, PACKAGE_MANIFEST);
  const { manifest } = await readRuntimeManifest(manifestPath);
  const declared = recordValue(manifest.dependencies);
  const imports = recordValue(manifest.poCodemodeDependencies);
  const imported = recordValue(imports[name]);
  const catalog = await readPackageCatalog(await packageCatalogPath(environment));
  if (catalog.packages.has(name) || (Object.hasOwn(declared, name) && declared[name] !== imported.selector)) {
    throw new Error(
      `Cannot import ${name}: Po manages this runtime dependency (${JSON.stringify(declared[name] ?? 'catalogue')}).`,
    );
  }
  if (Object.hasOwn(imports, name) && imported.selector !== version) {
    throw new Error(`Cannot import ${name}@${version}: the hub already uses ${name}@${String(imported.selector)}.`);
  }
  const installed = await managedPackageVersion(directory, name);
  if (declared[name] === version && installed !== undefined && imported.resolved === installed) return;
  // Only a successful reconciliation is cacheable, not the manifest upm writes ahead of a failed install.
  manifest.poCodemodeDependencies = { ...imports, [name]: { selector: version } };
  await writeFileAtomic(
    cliHost.files(directory),
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    BACKGROUND_CONTEXT,
    cliHost.path,
  );
  const pins = new Map([[name, version]]);
  const sources = npmSources([`${name}@${version}`], catalog, pins, true);
  const staged = await stageCatalogArchives(
    directory,
    catalog,
    new Set([...sources.map(packageName), ...Object.keys(declared)]),
  );
  await ensureManagedPackageManifest(directory, sources, pins, staged);
  await installWithOfflineRetry(
    installRuntimePackages,
    { dir: directory, poHome, environment, preferOffline: true },
    undefined,
  );
  const resolved = await managedPackageVersion(directory, name);
  if (resolved === undefined) throw new Error(`Runtime import ${name}@${version} was not installed.`);
  const reconciled = (await readRuntimeManifest(manifestPath)).manifest;
  reconciled.poCodemodeDependencies = {
    ...recordValue(reconciled.poCodemodeDependencies),
    [name]: { selector: version, resolved },
  };
  await writeFileAtomic(
    cliHost.files(directory),
    manifestPath,
    `${JSON.stringify(reconciled, null, 2)}\n`,
    BACKGROUND_CONTEXT,
    cliHost.path,
  );
}

const MAX_LOCAL_ARCHIVE_BYTES = 32 * 1024 * 1024;
const configuredCatalogPaths = new WeakMap<object, string>();

/** Path of the host-configured PO_PACKAGE_CATALOG that produced `catalog`, never from JSON or requests. */
export const configuredCatalogPath = (catalog: unknown): string | undefined =>
  catalog !== null && typeof catalog === 'object' ? configuredCatalogPaths.get(catalog) : undefined;

/**
 * Only the CLI's own catalog is authoritative for marketplace installs: a host-configured
 * `PO_PACKAGE_CATALOG`, else the one a release bundles, else the one a checkout build writes
 * at the package root.
 */
export async function readCuratedCatalog(
  fs: FileSystem,
  packageRoot?: string,
  environment?: Readonly<Record<string, string | undefined>>,
): Promise<unknown> {
  const configured = environment?.[PACKAGE_CATALOG_ENV]?.trim();
  if (configured) {
    const text = await readTextIfExists(fs, configured, BACKGROUND_CONTEXT);
    if (text === undefined) throw new Error(`Configured curated release catalog is missing: ${configured}`);
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object') {
      configuredCatalogPaths.set(parsed, path.resolve(configured));
    }
    return parsed;
  }
  let root = packageRoot;
  try {
    root ??= poPackageRoot();
  } catch (error) {
    throw new Error(NO_CURATED_CATALOG, { cause: error });
  }
  const text =
    (await readTextIfExists(fs, path.join(root, ...BUNDLED_CATALOG_SEGMENTS), BACKGROUND_CONTEXT)) ??
    (await readTextIfExists(fs, path.join(root, CHECKOUT_CATALOG_FILE), BACKGROUND_CONTEXT));
  if (text === undefined) throw new Error(NO_CURATED_CATALOG);
  return JSON.parse(text) as unknown;
}

/** Capture before ensureLayerPackages changes the shared manifest or lockfile. Caller holds withSyncLock. */
export async function stageRuntimeManifest(fs: FileSystem, directory: string): Promise<() => Promise<void>> {
  const files = await Promise.all(
    ['package.json', 'upm.lock'].map(async (name) => {
      const file = path.join(directory, name);
      return { file, text: await readTextIfExists(fs, file, BACKGROUND_CONTEXT) };
    }),
  );
  return async () => {
    for (const { file, text } of files) {
      if (text === undefined) getOrThrow(await fs.remove(file, { force: true }, BACKGROUND_CONTEXT));
      else await writeFileAtomic(fs, file, text, BACKGROUND_CONTEXT, cliHost.path);
    }
  };
}

export interface CuratedPackagePin {
  name: string;
  version: string;
  integrity: string;
  /** Host-admitted registry for a public marketplace layer, never supplied by the install request. */
  registry?: string;
  /** A private archive provided by the host's admitted account library, never a registry fallback. */
  privateArchive?: { sha256: string; compiledWasm?: readonly string[]; read: () => Promise<Uint8Array> };
  /** Local archive from a host-configured PO_PACKAGE_CATALOG snapshot, never a registry fallback. */
  localArchive?: { catalogPath: string; snapshot: object; archive: string; catalogVersion?: string };
}

async function readVerifiedLocalArchive(
  fileSystem: FileSystem,
  pin: CuratedPackagePin,
  { catalogPath, archive, catalogVersion }: NonNullable<CuratedPackagePin['localArchive']>,
): Promise<Uint8Array> {
  if (catalogVersion !== pin.version) {
    throw new Error(`Catalog target mismatch for ${pin.name}@${pin.version}.`);
  }
  if (
    !archive ||
    path.isAbsolute(archive) ||
    !archive.endsWith('.tgz') ||
    archive.includes('\0') ||
    archive.includes('\\') ||
    archive.split('/').includes('..')
  ) {
    throw new Error(`Unsafe local catalog archive path for ${pin.name}.`);
  }
  const catalogDirectory = getOrThrow(await fileSystem.canonicalPath(path.dirname(catalogPath), BACKGROUND_CONTEXT));
  const candidate = path.resolve(catalogDirectory, archive);
  const relative = path.relative(catalogDirectory, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe local catalog archive path for ${pin.name}.`);
  }
  const info = await fileSystem.fileInfo(candidate, BACKGROUND_CONTEXT);
  if (!info.ok && info.error.code === 'not_found')
    throw new Error('Local catalog archive is missing for ' + pin.name + ': ' + archive);
  const lstat = getOrThrow(info);
  if (lstat.kind !== 'file') {
    throw new Error(`Local catalog archive must be a regular file for ${pin.name}.`);
  }
  const resolved = getOrThrow(await fileSystem.canonicalPath(candidate, BACKGROUND_CONTEXT));
  const resolvedRelative = path.relative(catalogDirectory, resolved);
  if (!resolvedRelative || resolvedRelative.startsWith('..') || path.isAbsolute(resolvedRelative)) {
    throw new Error(`Unsafe local catalog archive path for ${pin.name}.`);
  }
  if (lstat.size > MAX_LOCAL_ARCHIVE_BYTES) {
    throw new Error(`Local catalog archive exceeds size limit for ${pin.name}.`);
  }
  const bytes = await readBoundedFile(fileSystem, resolved, MAX_LOCAL_ARCHIVE_BYTES, BACKGROUND_CONTEXT);
  const files = await verifiedArchiveFiles(bytes, pin.integrity);
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get(PACKAGE_MANIFEST)!)) as {
    name?: unknown;
    version?: unknown;
  } | null;
  if (!manifest || manifest.name !== pin.name || manifest.version !== pin.version) {
    throw new Error(`Catalog target mismatch for ${pin.name}@${pin.version}.`);
  }
  return bytes;
}

/** Shared verified extraction seam. It never installs dependencies or imports package code. */
async function stageCuratedArchive(
  options: { fs: FileSystem },
  directory: string,
  pin: CuratedPackagePin,
  bytes: Uint8Array,
  archiveNames: ReadonlySet<string>,
): Promise<{ directory: string; entry: PackageCatalogEntry }> {
  const hash = sha256(bytes);
  if (pin.privateArchive) {
    if (hash !== pin.privateArchive.sha256) throw new Error('Organization plugin archive digest mismatch.');
    const compiledWasm = pin.privateArchive.compiledWasm;
    await verifiedArchiveFiles(
      bytes,
      pin.integrity,
      compiledWasm?.length ? { compiledWasm: { paths: compiledWasm, fileBytes: 32 * 1024 * 1024 } } : undefined,
    );
  }
  const archive = path.join(directory, pin.privateArchive ? 'org-library' : 'marketplace', `${hash}.tgz`);
  getOrThrow(await options.fs.createDir(path.dirname(archive), { recursive: true }, BACKGROUND_CONTEXT));
  await writeFileAtomic(options.fs, archive, bytes, BACKGROUND_CONTEXT, cliHost.path);
  // Inspect the extracted data before upm can install it. No downloaded JavaScript runs here.
  const stagingNonce = pin.registry !== undefined || pin.privateArchive !== undefined ? crypto.randomUUID() : undefined;
  const staged = await stageCatalogArchive(directory, archive, archiveNames, stagingNonce);
  const manifest = JSON.parse(
    getOrThrow(
      await options.fs.readTextFile(path.join(directory, staged.relative, PACKAGE_MANIFEST), BACKGROUND_CONTEXT),
    ),
  ) as Record<string, unknown>;
  if (manifest.name !== pin.name || manifest.version !== pin.version)
    throw new Error(`Catalog target mismatch for ${pin.name}@${pin.version}.`);
  return {
    directory: path.join(directory, staged.relative),
    entry: { archive, version: pin.version, dependencies: [], stagingNonce },
  };
}

/** Private host-admitted bytes only, with no registry, package manager, or executable verification. */
export async function stagePrivateOrgPackage(options: {
  fs: FileSystem;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  pin: CuratedPackagePin & { privateArchive: NonNullable<CuratedPackagePin['privateArchive']> };
}): Promise<string> {
  if (options.pin.registry !== undefined) throw new Error('Private archives cannot select a registry.');
  const directory = poRuntimeDirectory(options.homeDirectory, options.environment, cliHost.path);
  return (
    await stageCuratedArchive(
      options,
      directory,
      options.pin,
      await options.pin.privateArchive.read(),
      new Set([options.pin.name]),
    )
  ).directory;
}

/** Verify bytes before extraction or upm sees them. Registry URLs are derived, never catalog or client URLs. */
export async function installCuratedPackages(options: {
  fs: FileSystem;
  repoRoot: string;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  packages: readonly CuratedPackagePin[];
  signal: AbortSignal;
  fetch: typeof fetch;
}): Promise<void> {
  const environment = {
    ...options.environment,
    HOME: options.homeDirectory,
    PO_HOME: poHomeDirectory(options.homeDirectory, options.environment, cliHost.path),
  };
  const directory = poRuntimeDirectory(options.homeDirectory, environment, cliHost.path);
  options.signal.throwIfAborted();
  const declared = await declaredRuntimePackages(directory);
  const installed = await Promise.all(
    options.packages.map(
      async ({ name, version, registry, privateArchive }) =>
        // External pins always receive fresh archive verification and staging.
        registry === undefined &&
        privateArchive === undefined &&
        (checkoutPackageRoot(name, environment) !== undefined ||
          (declared.has(name) && (await managedPackageVersion(directory, name)) === version)),
    ),
  );
  // Turning on an already installed curated version uses the same server-owned definition,
  // without fetching archives again. The caller still verifies contributions before committing.
  if (installed.every(Boolean)) return;
  const source = options.packages[0]?.localArchive;
  const localBytes = new Map<string, Uint8Array>();
  for (const pin of options.packages) {
    options.signal.throwIfAborted();
    if (pin.localArchive) {
      if (pin.registry !== undefined || pin.privateArchive !== undefined) {
        throw new Error('Local catalog archives cannot select a registry or private archive.');
      }
      localBytes.set(pin.name, await readVerifiedLocalArchive(options.fs, pin, pin.localArchive));
    }
  }
  const localCatalog =
    source && options.packages.every(({ localArchive }) => localArchive?.snapshot === source.snapshot)
      ? await readPackageCatalog(source.catalogPath, source.snapshot)
      : undefined;
  const archiveNames = new Set([
    ...options.packages.map(({ name }) => name),
    ...(localCatalog
      ? [...localCatalog.packages].flatMap(([name, entry]) => (entry.archive !== undefined ? [name] : []))
      : []),
  ]);
  const packages = new Map<string, PackageCatalogEntry>(localCatalog?.packages ?? []);
  for (const pin of options.packages) {
    options.signal.throwIfAborted();
    const bytes = pin.localArchive
      ? localBytes.get(pin.name)!
      : pin.privateArchive
        ? await pin.privateArchive.read()
        : (
            await fetchVerifiedPluginArchive({
              ...pin,
              registry: pin.registry ?? 'https://registry.npmjs.org',
              fetch: options.fetch,
              signal: options.signal,
            })
          ).bytes;
    options.signal.throwIfAborted();
    const staged = await stageCuratedArchive(options, directory, pin, bytes, archiveNames);
    const existingEntry = localCatalog?.packages.get(pin.name);
    packages.set(pin.name, {
      ...staged.entry,
      dependencies: existingEntry?.dependencies ?? [],
    });
  }
  options.signal.throwIfAborted();
  await ensureLayerPackages(
    {
      repoRoot: options.repoRoot,
      environment,
      config: { defaultPreset: 'marketplace', preset: {}, layers: {} },
      layers: [],
      preserveWorkspaces: true,
      specifiers: options.packages.map(({ name, version }) => `${name}@${version}`),
    },
    {
      catalog: { packages, install: [] },
      ...(localCatalog
        ? { install: (options) => installRuntimePackages({ ...options, preferOffline: false, offline: true }) }
        : {}),
    },
  );
}
