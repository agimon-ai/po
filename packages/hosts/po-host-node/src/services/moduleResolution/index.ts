import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { splitPackageSpecifier } from '@agimon-ai/po-contract/moduleResolution';
import { poRuntimeDirectoryPure } from '@agimon-ai/po-contract/piSettings';

export { splitPackageSpecifier };
import {
  PACKAGE_MANIFEST,
  NODE_MODULES,
  IMPORT_CONDITIONS,
  isRecord,
  readPackageManifest,
  manifestDeclaresExtensions,
  extensionIndexEntry,
  extensionFilesAt,
  manifestExtensionEntries,
} from './manifestEntries';

/**
 * Resolves the on-disk entry point of an installed package.
 *
 * Pi loads extensions by absolute path, so anything contributed as an
 * extension has to be resolved to a file before it can be passed along.
 */
export function packageEntry(
  name: string,
  origin: string = import.meta.url,
  environment: LookupEnvironment = {},
): string {
  const from = path.dirname(fileURLToPath(origin));
  const entry = consumerPackageEntry(name, from, environment);
  if (!entry) throw new Error(`Cannot resolve package entry ${name} from ${origin}`);
  return fs.realpathSync(entry);
}

/**
 * The entry a module running from a Po checkout finds in that checkout's own closure.
 * A checkout package is never an implicit override for a consumer, so callers try
 * the consumer first and use this only as the last resort.
 */
export function checkoutPackageEntry(name: string, origin: string): string | undefined {
  const from = path.dirname(fileURLToPath(origin));
  if (!runsFromCheckout(from)) return undefined;
  const entry = packageRootEntry(name, from, findInstalledPackage(splitPackageSpecifier(name).name, from));
  return entry === undefined ? undefined : fs.realpathSync(entry);
}

/**
 * The entry of a Po package that lives in the same source checkout as the running module,
 * found by manifest name rather than through a dependency link. Only a module that itself
 * runs from a checkout gets an answer, so an installed host never reaches checkout code.
 */
export function checkoutWorkspaceEntry(name: string, origin: string): string | undefined {
  const from = path.dirname(fileURLToPath(origin));
  if (!runsFromCheckout(from)) return undefined;
  let checkout = fs.realpathSync(from);
  while (!fs.existsSync(path.join(checkout, 'pnpm-workspace.yaml'))) {
    if (path.dirname(checkout) === checkout) return undefined;
    checkout = path.dirname(checkout);
  }
  const packageName = splitPackageSpecifier(name).name;
  for (const group of ['packages', 'layers']) {
    const groupDir = path.join(checkout, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const domain of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!domain.isDirectory()) continue;
      for (const pkg of fs.readdirSync(path.join(groupDir, domain.name), { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        const root = path.join(groupDir, domain.name, pkg.name);
        if (readPackageManifest(root)?.name !== packageName) continue;
        const entry = packageRootEntry(name, from, root);
        return entry === undefined ? undefined : fs.realpathSync(entry);
      }
    }
  }
  return undefined;
}

/** Whether the package that owns this directory is a package of a Po source checkout. */
function runsFromCheckout(directory: string): boolean {
  for (let current = directory; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, PACKAGE_MANIFEST))) return isCheckoutPoPackage(current);
    if (path.dirname(current) === current) return false;
  }
}

/** Only repository-owned Po packages are excluded from implicit non-checkout consumer resolution. */
function isCheckoutPoPackage(packageRoot: string): boolean {
  const realRoot = fs.realpathSync(packageRoot);
  const name = readPackageManifest(realRoot)?.name;
  if (typeof name !== 'string' || (name !== '@agimon-ai/po' && !name.startsWith('@agimon-ai/po-'))) return false;
  for (let checkout = realRoot; ; checkout = path.dirname(checkout)) {
    if (
      fs.existsSync(path.join(checkout, 'pnpm-workspace.yaml')) &&
      readPackageManifest(path.join(checkout, 'packages/cli/po-cli'))?.name === '@agimon-ai/po-cli'
    )
      return /^(packages|layers)\/[^/]+\/[^/]+$/.test(path.relative(checkout, realRoot).split(path.sep).join('/'));
    if (path.dirname(checkout) === checkout) return false;
  }
}

/** Same as packageEntry, but returns undefined when the package is absent. */
export function optionalPackageEntry(
  name: string,
  origin: string = import.meta.url,
  environment: LookupEnvironment = {},
): string | undefined {
  try {
    return packageEntry(name, origin, environment);
  } catch {
    return undefined;
  }
}
/** Picks the import-side target out of one `exports` entry. */
function selectImportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const target = selectImportTarget(candidate);
      if (target) return target;
    }
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const conditions = value as Record<string, unknown>;
  for (const condition of IMPORT_CONDITIONS) {
    if (condition in conditions) {
      const target = selectImportTarget(conditions[condition]);
      if (target) return target;
    }
  }
  return undefined;
}

/**
 * Finds an installed package directory by walking the consumer's module chain.
 *
 * Node's own lookup order, so a workspace link in the repository root is found
 * exactly where the repository installed it, and nothing outside that chain can
 * answer for a specifier the repository declared.
 */
function findInstalledPackage(name: string, consumerRoot: string): string | undefined {
  let directory = path.resolve(consumerRoot);
  while (true) {
    const candidate = path.join(directory, NODE_MODULES, name);
    if (fs.existsSync(path.join(candidate, PACKAGE_MANIFEST))) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** The environment a lookup runs for; it names the Po home, and so the shared runtime. */
type LookupEnvironment = Readonly<Record<string, string | undefined>>;

/** Checkout package overrides inherited by the web, server and sync children of `po --environment`. */
export function checkoutPackageRoot(name: string, environment: LookupEnvironment = {}): string | undefined {
  if (!environment.PO_CHECKOUT_PACKAGES) return undefined;
  const packages: unknown = JSON.parse(environment.PO_CHECKOUT_PACKAGES);
  if (!isRecord(packages)) throw new Error('PO_CHECKOUT_PACKAGES must be a package-to-directory map.');
  const root = packages[name];
  return typeof root === 'string' ? root : undefined;
}

/**
 * Finds a package Po installed into its shared runtime (`<po home>/runtime`),
 * without touching the consumer's own package manifest.
 */
function findRuntimePackage(name: string, environment: LookupEnvironment): string | undefined {
  const candidate = path.join(poRuntimeDirectoryPure(os.homedir(), environment), NODE_MODULES, name);
  return fs.existsSync(path.join(candidate, PACKAGE_MANIFEST)) ? candidate : undefined;
}

/**
 * Whether a Po root asked for this package, rather than it arriving
 * transitively. The runtime's manifest is that list, shared by every root; a
 * runtime without one has nothing to check against and every package in it
 * counts.
 */
function runtimePackageDeclared(
  name: string,
  environment: LookupEnvironment,
  directory = poRuntimeDirectoryPure(os.homedir(), environment),
): boolean {
  const manifestPath = path.join(directory, PACKAGE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return true;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, unknown> };
    return name in (manifest.dependencies ?? {});
  } catch {
    // An unreadable manifest declares nothing, so the runtime answers for nothing.
    return false;
  }
}

/**
 * The consumer's own dependency tree answers first, then the packages a Po
 * root asked the shared runtime for. A package that merely arrived in the
 * runtime as a dependency of one of those (po-config beneath a layer package,
 * say) is not the answer: declining lets the caller's fallback resolve it from
 * Po's own tree, so one session never loads two copies of a core package with
 * their state split between them.
 */
function findConsumerPackage(name: string, consumerRoot: string, environment: LookupEnvironment): string | undefined {
  const local = checkoutPackageRoot(name, environment);
  if (local !== undefined) return local;
  const installed = findInstalledPackage(name, consumerRoot);
  if (installed && (environment.PO_CHECKOUT_PACKAGES !== undefined || !isCheckoutPoPackage(installed)))
    return installed;
  const runtime = findRuntimePackage(name, environment);
  if (runtime) {
    return (environment.PO_CHECKOUT_PACKAGES !== undefined || !isCheckoutPoPackage(runtime)) &&
      runtimePackageDeclared(name, environment)
      ? runtime
      : undefined;
  }
  // Desktop ships the default selection. User installations still take precedence.
  const bundled = environment.PO_DESKTOP_PREBUILT;
  if (!bundled || environment.PO_DISTRIBUTION !== 'desktop') return undefined;
  const candidate = path.join(bundled, 'runtime', NODE_MODULES, name);
  if (
    fs.existsSync(path.join(candidate, PACKAGE_MANIFEST)) &&
    runtimePackageDeclared(name, environment, path.join(bundled, 'runtime'))
  )
    return candidate;
  // Preparation runs inside the payload, so a selected direct CLI dependency can already
  // resolve without an installation in prebuilt/runtime. Keep that identity after relocation.
  const install = path.resolve(bundled, '../..');
  const cli = path.join(install, NODE_MODULES, '@agimon-ai', 'po-cli');
  if (environment.PO_PACKAGE_ROOT !== cli || bundled !== path.join(install, 'prebuilt', '.po')) return undefined;
  const manifest = readPackageManifest(cli);
  if (
    !manifest ||
    !('dependencies' in manifest) ||
    !isRecord(manifest.dependencies) ||
    !Object.hasOwn(manifest.dependencies, name)
  )
    return undefined;
  const direct = path.join(install, NODE_MODULES, name);
  return readPackageManifest(direct)?.name === name ? direct : undefined;
}

/** Resolves every extension declared by a bare package's standard Pi manifest. */
export function packageEntries(specifier: string, origin: string = import.meta.url): string[] {
  const { name, subpath } = splitPackageSpecifier(specifier);
  if (subpath !== '.') return [packageEntry(specifier, origin)];

  const packageRoot = findInstalledPackage(name, path.dirname(fileURLToPath(origin)));
  if (!packageRoot) throw new Error(`Cannot resolve package ${name}.`);
  const manifest = readPackageManifest(packageRoot);
  if (!manifestDeclaresExtensions(manifest)) {
    throw new Error(`${name} package.json does not declare pi.extensions.`);
  }
  const manifestEntries = manifestExtensionEntries(packageRoot, manifest, name);
  if (!manifestEntries?.length) throw new Error(`${name} package.json pi.extensions resolves no extension files.`);
  return manifestEntries;
}

/** Same as packageEntries, but returns undefined when the package is absent. */
export function optionalPackageEntries(specifier: string, origin: string = import.meta.url): string[] | undefined {
  try {
    return packageEntries(specifier, origin);
  } catch {
    return undefined;
  }
}

/**
 * Resolves manifest entries from the consumer repository's dependency tree.
 *
 * The meta-package cannot resolve what the repository declares: under an
 * isolated node_modules layout Po Pi only sees its own dependencies. Walking
 * the consumer's module chain lets its package manifest answer first without
 * accidentally falling through to Po's dependency tree.
 */
export function consumerPackageEntries(
  specifier: string,
  consumerRoot: string,
  environment: LookupEnvironment = {},
): string[] | undefined {
  const { name, subpath } = splitPackageSpecifier(specifier);
  const packageRoot = findConsumerPackage(name, consumerRoot, environment);
  if (!packageRoot) return undefined;
  if (subpath === '.') {
    const manifest = readPackageManifest(packageRoot);
    if (!manifestDeclaresExtensions(manifest)) return [];
    return manifestExtensionEntries(packageRoot, manifest, name) ?? [];
  }
  const entry = consumerPackageEntry(specifier, consumerRoot, environment);
  return entry ? [entry] : [];
}

/**
 * Resolves one explicit package export or direct package-relative path from the consumer.
 * `environment` names the Po home whose shared runtime answers after the consumer's own tree.
 */
export function consumerPackageEntry(
  specifier: string,
  consumerRoot: string,
  environment: LookupEnvironment = {},
): string | undefined {
  const packageRoot = findConsumerPackage(splitPackageSpecifier(specifier).name, consumerRoot, environment);
  return packageRootEntry(specifier, consumerRoot, packageRoot);
}

/** One export or package-relative path of an already located package. */
function packageRootEntry(
  specifier: string,
  consumerRoot: string,
  packageRoot: string | undefined,
): string | undefined {
  if (!packageRoot) return undefined;
  const { subpath } = splitPackageSpecifier(specifier);
  if (subpath === '.') return localEntry(packageRoot, consumerRoot) ?? extensionIndexEntry(packageRoot);
  const manifestPath = path.join(packageRoot, PACKAGE_MANIFEST);
  // A relative subpath that the package does not export is still loadable by
  // path, which is how layers point at a file inside a package (`.../index.ts`).
  const directTarget = path.join(packageRoot, subpath);
  let manifest: { exports?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { exports?: unknown };
  } catch {
    return fs.existsSync(directTarget) ? directTarget : undefined;
  }

  const exports = manifest.exports;
  if (exports !== undefined && exports !== null) {
    const entry =
      typeof exports === 'object' && !Array.isArray(exports)
        ? (exports as Record<string, unknown>)[subpath]
        : undefined;
    const target = selectImportTarget(entry);
    if (target) {
      const resolved = path.join(packageRoot, target);
      if (fs.existsSync(resolved)) return resolved;
    }
  }

  return fs.existsSync(directTarget) ? directTarget : undefined;
}

/** Resolves one exports subpath from a path-style package directory. */
export function localPackageExport(specifier: string, baseDirectory: string, subpath: string): string | undefined {
  const packageRoot = path.resolve(baseDirectory, specifier);
  const manifest = readPackageManifest(packageRoot);
  const exports = manifest?.exports;
  if (exports === undefined || exports === null) return undefined;
  const target = selectImportTarget(isRecord(exports) ? exports[subpath] : undefined);
  if (!target) return undefined;
  const resolved = path.join(packageRoot, target);
  return fs.existsSync(resolved) ? resolved : undefined;
}

/** Manifest fields consulted when a local package declares no `exports`. */
const MAIN_FIELDS = ['module', 'main'] as const;

/**
 * Returns the canonical name of a path-style package directory.
 *
 * A direct file is intentionally anonymous: treating the repository manifest
 * above it as the file's identity would collapse every local extension in that
 * repository. Only a directory with its own named manifest represents a package
 * that can replace another installed version by logical identity.
 */
export function localPackageName(specifier: string, baseDirectory: string): string | undefined {
  const target = path.resolve(baseDirectory, specifier);
  try {
    if (!fs.statSync(target).isDirectory()) return undefined;
    const manifest = JSON.parse(fs.readFileSync(path.join(target, PACKAGE_MANIFEST), 'utf8')) as {
      name?: unknown;
    };
    return typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves Pi extension entries from a local file, extension directory, or package.
 *
 * A file is taken as the extension entry as written. A package directory uses
 * its native `pi.extensions` declaration or legacy root entry. A plain directory
 * follows Pi's extension discovery convention for scripts and child `index`
 * modules. This lets unpublished extensions live in the repository, or beside
 * the global config in `~/.po`, and still load in deterministic order.
 */
export function localEntries(specifier: string, baseDirectory: string): string[] | undefined {
  const target = path.resolve(baseDirectory, specifier);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(target);
  } catch {
    return undefined;
  }
  if (stats.isFile()) return [target];
  if (!stats.isDirectory()) return undefined;

  const manifest = readPackageManifest(target);
  const manifestEntries = manifestExtensionEntries(
    target,
    manifest,
    localPackageName(specifier, baseDirectory) ?? target,
  );
  if (manifestEntries !== undefined) return manifestEntries;
  const entry = localEntry(specifier, baseDirectory);
  return entry ? [entry] : extensionFilesAt(target);
}

/**
 * Resolves a local package selection through its standard Pi manifest.
 * Direct files and extension directories remain valid explicit local paths.
 */
export function localPackageEntries(specifier: string, baseDirectory: string): string[] | undefined {
  const target = path.resolve(baseDirectory, specifier);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(target);
  } catch {
    return undefined;
  }
  if (stats.isFile()) return [target];
  if (!stats.isDirectory()) return undefined;

  const manifestPath = path.join(target, PACKAGE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return extensionFilesAt(target);
  const manifest = readPackageManifest(target);
  if (!manifestDeclaresExtensions(manifest)) return [];
  return manifestExtensionEntries(target, manifest, localPackageName(specifier, baseDirectory) ?? target) ?? [];
}

/** Resolves the legacy single entry from a local package's exports, module, or main field. */
export function localEntry(specifier: string, baseDirectory: string): string | undefined {
  const target = path.resolve(baseDirectory, specifier);
  let isDirectory: boolean;
  try {
    const stats = fs.statSync(target);
    if (stats.isFile()) return target;
    isDirectory = stats.isDirectory();
  } catch {
    return undefined;
  }
  if (!isDirectory) return undefined;

  let manifest: { exports?: unknown; module?: unknown; main?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(target, PACKAGE_MANIFEST), 'utf8')) as typeof manifest;
  } catch {
    return undefined;
  }

  const exports = manifest.exports;
  const rootExport =
    typeof exports === 'object' && exports !== null && !Array.isArray(exports)
      ? ((exports as Record<string, unknown>)['.'] ?? exports)
      : exports;
  const candidates = [selectImportTarget(rootExport)];
  for (const field of MAIN_FIELDS) {
    if (typeof manifest[field] === 'string') candidates.push(manifest[field]);
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.join(target, candidate);
    if (fs.existsSync(resolved)) return resolved;
  }
  return extensionIndexEntry(target);
}

/** Path to Pi's own CLI, which the launch command spawns. */
export function piCliPath(): string {
  return path.join(path.dirname(packageEntry('@earendil-works/pi-coding-agent')), 'cli.js');
}
