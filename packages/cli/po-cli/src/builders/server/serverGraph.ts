import { BACKGROUND_CONTEXT, FileError, type FileSystem, getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import type { PoServerGraph } from '@agimon-ai/po-core/serverPlugin';
import { Hex } from 'effect/encoding';

import { cliHost, fileURLToPath, pathToFileURL, path } from '../../bin/hostBootstrap';
import { snapshotRootOf } from './packageUrl';
import { isPlainRecord, parseServerGraph } from './serverGraphSchema';
export { parseServerGraph } from './serverGraphSchema';

/** Package-relative location of the optional emitted server module graph metadata. */
export const SERVER_GRAPH_FILE = 'dist/po-server-graph.json';

export type ServerGraphResolver = (specifier: string, parentUrl: string) => string | Promise<string>;

export interface ServerGraphPreflightOptions {
  readonly files: FileSystem;
  readonly expectedPackageName?: string;
  readonly expectedEntry?: string;
  /** Optional custom ESM specifier resolver. Used instead of default Node ESM resolution. */
  readonly resolveSpecifier?: ServerGraphResolver;
  /** During image preparation every external import must also live in the sealed install. */
  readonly installedRoot?: string;
}

export type ServerGraphPreflightResult =
  | {
      readonly ok: true;
      readonly serverGraph?: PoServerGraph;
      readonly migrationData?: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly graphError: string };

const ESM_CONDITIONS = ['node', 'import', 'default'] as const;
function inside(relative: string): boolean {
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function parsePackageSpecifier(specifier: string): { packageName: string; subpath: string } | undefined {
  if (specifier === '' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
    return undefined;
  }
  const slash = specifier.indexOf('/');
  if (specifier.startsWith('@')) {
    if (slash < 0) return undefined;
    const secondSlash = specifier.indexOf('/', slash + 1);
    const packageName = secondSlash < 0 ? specifier : specifier.slice(0, secondSlash);
    if (packageName.length < 3 || packageName === '@/') return undefined;
    const subpath = secondSlash < 0 ? '.' : `.${specifier.slice(secondSlash)}`;
    return { packageName, subpath };
  }
  const packageName = slash < 0 ? specifier : specifier.slice(0, slash);
  const subpath = slash < 0 ? '.' : `.${specifier.slice(slash)}`;
  return { packageName, subpath };
}

function matchExportTarget(target: unknown, conditions: readonly string[]): string | null | undefined {
  if (target === null) return null;
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const matched = matchExportTarget(item, conditions);
      if (matched !== undefined) return matched;
    }
    return undefined;
  }
  if (isPlainRecord(target)) {
    for (const [key, item] of Object.entries(target)) {
      if (key === 'types') continue;
      if (conditions.includes(key)) {
        const matched = matchExportTarget(item, conditions);
        if (matched !== undefined) return matched;
      }
    }
  }
  return undefined;
}

function patternKeyCompare(a: string, b: string): number {
  const baseLenA = a.indexOf('*');
  const baseLenB = b.indexOf('*');
  if (baseLenA > baseLenB) return -1;
  if (baseLenA < baseLenB) return 1;
  if (a.length > b.length) return -1;
  if (a.length < b.length) return 1;
  return 0;
}

function resolveSubpathMap(
  mapping: Record<string, unknown>,
  subpath: string,
  conditions: readonly string[],
): string | null | undefined {
  if (Object.hasOwn(mapping, subpath) && !subpath.includes('*')) {
    return matchExportTarget(mapping[subpath], conditions);
  }
  const patterns = Object.keys(mapping)
    .filter((key) => {
      const star = key.indexOf('*');
      if (star < 0 || key.indexOf('*', star + 1) >= 0) return false;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      return subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length;
    })
    .sort(patternKeyCompare);
  for (const key of patterns) {
    const star = key.indexOf('*');
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
    const target = matchExportTarget(mapping[key], conditions);
    if (target === null) return null;
    if (typeof target === 'string') return target.replaceAll('*', matched);
  }
  return undefined;
}

function resolveExportsMap(
  exportsField: unknown,
  subpath: string,
  conditions: readonly string[],
): string | null | undefined {
  if (typeof exportsField === 'string' || Array.isArray(exportsField) || exportsField === null) {
    return subpath === '.' ? matchExportTarget(exportsField, conditions) : undefined;
  }
  if (!isPlainRecord(exportsField)) return undefined;
  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((key) => key.startsWith('.'));
  if (!isSubpathMap) {
    return subpath === '.' ? matchExportTarget(exportsField, conditions) : undefined;
  }
  return resolveSubpathMap(exportsField, subpath, conditions);
}

async function resolveFileInsidePackage(pkgRoot: string, target: string, files: FileSystem): Promise<string> {
  if (!target.startsWith('./') || target.includes('\0')) {
    throw new Error(`Invalid package export target: '${target}'`);
  }
  const normalizedTarget = target.slice(2);
  if (normalizedTarget === '' || normalizedTarget.includes('..')) {
    throw new Error(`Package export target escapes package root: '${target}'`);
  }
  const abs = path.join(pkgRoot, ...normalizedTarget.split('/'));
  const canonical = getOrThrow(await files.canonicalPath(abs, BACKGROUND_CONTEXT));
  if (!inside(path.relative(pkgRoot, canonical))) {
    throw new Error(`Package export target escapes package root: '${target}'`);
  }
  const info = getOrThrow(await files.fileInfo(canonical, BACKGROUND_CONTEXT));
  if (info.kind !== 'file') {
    throw new Error(`Package export target is not a file: '${target}'`);
  }
  return canonical;
}

async function readManifest(pkgRoot: string, files: FileSystem): Promise<Record<string, unknown>> {
  const manifestPath = path.join(pkgRoot, 'package.json');
  const raw = getOrThrow(await files.readTextFile(manifestPath, BACKGROUND_CONTEXT));
  const parsed = JSON.parse(raw) as unknown;
  if (!isPlainRecord(parsed)) throw new Error(`Invalid package manifest at '${manifestPath}'`);
  return parsed;
}

async function resolveFromPackageRoot(
  pkgRoot: string,
  subpath: string,
  files: FileSystem,
  manifestOverride?: Record<string, unknown>,
): Promise<string> {
  const canonicalPkgRoot = getOrThrow(await files.canonicalPath(pkgRoot, BACKGROUND_CONTEXT));
  const manifest = manifestOverride ?? (await readManifest(canonicalPkgRoot, files));
  if (Object.hasOwn(manifest, 'exports') && manifest.exports !== undefined) {
    const matched = resolveExportsMap(manifest.exports, subpath, ESM_CONDITIONS);
    if (typeof matched !== 'string') {
      const error = new Error(
        `Package subpath '${subpath}' is not defined by "exports" in ${path.join(canonicalPkgRoot, 'package.json')}`,
      ) as Error & { code?: string };
      error.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      throw error;
    }
    return resolveFileInsidePackage(canonicalPkgRoot, matched, files);
  }
  if (subpath === '.') {
    const main = typeof manifest.main === 'string' && manifest.main !== '' ? manifest.main : './index.js';
    const relative = main.startsWith('./') ? main : `./${main}`;
    return resolveFileInsidePackage(canonicalPkgRoot, relative, files);
  }
  return resolveFileInsidePackage(canonicalPkgRoot, subpath, files);
}

async function resolvePackageImports(
  specifier: string,
  ownerRoot: string,
  ownerFile: string,
  ownerPackageName: string,
  files: FileSystem,
  seen: Set<string>,
): Promise<string> {
  const manifest = await readManifest(ownerRoot, files);
  if (!isPlainRecord(manifest.imports)) {
    throw new Error(
      `Package import specifier '${specifier}' is not defined in ${path.join(ownerRoot, 'package.json')}`,
    );
  }
  const matched = resolveSubpathMap(manifest.imports, specifier, ESM_CONDITIONS);
  if (typeof matched !== 'string') {
    const error = new Error(
      `Package import specifier '${specifier}' is not defined by "imports" in ${path.join(ownerRoot, 'package.json')}`,
    ) as Error & { code?: string };
    error.code = 'ERR_PACKAGE_IMPORT_NOT_DEFINED';
    throw error;
  }
  if (matched.startsWith('./')) {
    return resolveFileInsidePackage(ownerRoot, matched, files);
  }
  if (cliHost.moduleLoader.isBuiltin(matched)) return matched;
  if (seen.has(matched)) throw new Error(`Circular package import mapping for '${specifier}'`);
  seen.add(matched);
  return resolveBareSpecifier(matched, ownerFile, ownerRoot, ownerPackageName, files, seen);
}

async function resolveBareSpecifier(
  specifier: string,
  parentFile: string,
  ownerRoot: string,
  ownerPackageName: string,
  files: FileSystem,
  seen: Set<string> = new Set(),
): Promise<string> {
  if (specifier.startsWith('#')) {
    return resolvePackageImports(specifier, ownerRoot, parentFile, ownerPackageName, files, seen);
  }
  if (/[\\%\0:]/u.test(specifier) || specifier.split('/').some((part) => part === '..' || part === '.' || part === ''))
    throw new Error(`Invalid package specifier '${specifier}'`);
  const parsed = parsePackageSpecifier(specifier);
  if (!parsed) throw new Error(`Invalid module specifier '${specifier}'`);

  // Check Node ESM self-reference imports against the owning package's own exports.
  if (parsed.packageName === ownerPackageName) {
    const ownerManifestPath = path.join(ownerRoot, 'package.json');
    if (await pathExists(files, ownerManifestPath, BACKGROUND_CONTEXT)) {
      const ownerManifest = await readManifest(ownerRoot, files);
      if (ownerManifest.name === ownerPackageName && ownerManifest.exports !== undefined) {
        return resolveFromPackageRoot(ownerRoot, parsed.subpath, files, ownerManifest);
      }
    }
  }

  let dir = path.dirname(parentFile);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...parsed.packageName.split('/'));
    const manifestPath = path.join(candidate, 'package.json');
    if (await pathExists(files, manifestPath, BACKGROUND_CONTEXT)) {
      return resolveFromPackageRoot(candidate, parsed.subpath, files);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const error = new Error(`Cannot find package '${parsed.packageName}' imported from ${parentFile}`) as Error & {
    code?: string;
  };
  error.code = 'ERR_MODULE_NOT_FOUND';
  throw error;
}

async function verifyResolvedTarget(resolved: string, files: FileSystem): Promise<void> {
  if (cliHost.moduleLoader.isBuiltin(resolved)) return;
  if (resolved.startsWith('file:')) {
    const targetPath = fileURLToPath(resolved);
    const canonical = getOrThrow(await files.canonicalPath(targetPath, BACKGROUND_CONTEXT));
    const info = getOrThrow(await files.fileInfo(canonical, BACKGROUND_CONTEXT));
    if (info.kind !== 'file') {
      throw new Error(`Resolved import is not a file: '${resolved}'`);
    }
    return;
  }
  throw new Error(`Unsupported resolved import URL: '${resolved}'`);
}

/**
 * Read, validate, hash-check, and preflight static imports from `dist/po-server-graph.json`
 * inside the pinned snapshot (or canonical package root for in-place imports) without evaluating
 * any module. Missing metadata returns `{ ok: true }` with no `serverGraph`.
 */
export async function preflightServerGraph(
  url: string,
  packageDir: string,
  options: ServerGraphPreflightOptions,
): Promise<ServerGraphPreflightResult> {
  if (!url.startsWith('file:')) return { ok: true };
  const { files } = options;
  try {
    const snapshot = snapshotRootOf(url);
    const rawRoot = snapshot ?? packageDir;
    const canonicalRoot = getOrThrow(await files.canonicalPath(rawRoot, BACKGROUND_CONTEXT));
    if (snapshot && canonicalRoot !== snapshot) {
      return { ok: false, graphError: 'Non-canonical server graph snapshot' };
    }

    const graphPath = path.join(canonicalRoot, ...SERVER_GRAPH_FILE.split('/'));
    const canonicalGraphPath = await files.canonicalPath(graphPath, BACKGROUND_CONTEXT);
    if (!canonicalGraphPath.ok) {
      if (canonicalGraphPath.error.code === 'not_found') return { ok: true };
      throw canonicalGraphPath.error;
    }
    if (canonicalGraphPath.value !== graphPath || !inside(path.relative(canonicalRoot, canonicalGraphPath.value))) {
      return { ok: false, graphError: 'Server graph metadata escapes snapshot root' };
    }

    const rawText = getOrThrow(await files.readTextFile(graphPath, BACKGROUND_CONTEXT));
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      return { ok: false, graphError: `Invalid server graph JSON: ${formatError(error)}` };
    }

    const entryFile = fileURLToPath(url);
    const expectedEntry = options.expectedEntry ?? path.relative(canonicalRoot, entryFile).split(path.sep).join('/');
    const serverGraph = parseServerGraph(parsedJson, {
      packageName: options.expectedPackageName,
      entry: expectedEntry,
    });

    // Verify canonical containment and sha256 for every module listed in the graph.
    const moduleEntries = Object.entries(serverGraph.modules);
    for (const [relative, moduleMeta] of moduleEntries) {
      const absPath = path.join(canonicalRoot, ...relative.split('/'));
      const canonicalFile = await files.canonicalPath(absPath, BACKGROUND_CONTEXT);
      if (!canonicalFile.ok) {
        if (canonicalFile.error instanceof FileError && canonicalFile.error.code === 'not_found') {
          return { ok: false, graphError: `Missing server graph module '${relative}'` };
        }
        throw canonicalFile.error;
      }
      if (canonicalFile.value !== absPath || !inside(path.relative(canonicalRoot, canonicalFile.value))) {
        return { ok: false, graphError: `Server graph module '${relative}' escapes snapshot root` };
      }
      const bytes = getOrThrow(await files.readBinaryFile(absPath, BACKGROUND_CONTEXT));
      const digest = cliHost.hostCrypto.sha256Sync?.(bytes);
      if (!digest) throw new Error('SHA-256 is unavailable.');
      const actualHash = Hex.encode(digest);
      if (actualHash !== moduleMeta.sha256) {
        return {
          ok: false,
          graphError: `Server graph sha256 mismatch for '${relative}': expected ${moduleMeta.sha256}, got ${actualHash}`,
        };
      }
    }

    // Preflight static imports without evaluating any module.
    for (const [relative, moduleMeta] of moduleEntries) {
      const parentFile = path.join(canonicalRoot, ...relative.split('/'));
      const parentUrl = pathToFileURL(parentFile).href;
      for (const specifier of moduleMeta.imports) {
        if (cliHost.moduleLoader.isBuiltin(specifier)) continue;
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          const resolvedPath = fileURLToPath(new URL(specifier, parentUrl));
          const canonicalTarget = await files.canonicalPath(resolvedPath, BACKGROUND_CONTEXT);
          if (!canonicalTarget.ok) {
            return {
              ok: false,
              graphError: `Unresolved relative import '${specifier}' from '${relative}'`,
            };
          }
          const relTarget = path.relative(canonicalRoot, canonicalTarget.value);
          if (!inside(relTarget) || canonicalTarget.value !== resolvedPath) {
            return {
              ok: false,
              graphError: `Relative import '${specifier}' from '${relative}' escapes snapshot root`,
            };
          }
          const info = getOrThrow(await files.fileInfo(canonicalTarget.value, BACKGROUND_CONTEXT));
          if (info.kind !== 'file') {
            return {
              ok: false,
              graphError: `Relative import '${specifier}' from '${relative}' is not a file`,
            };
          }
          const posixTarget = relTarget.split(path.sep).join('/');
          if (/\.[m]?js$/u.test(posixTarget) && !Object.hasOwn(serverGraph.modules, posixTarget)) {
            return {
              ok: false,
              graphError: `Unlisted local ESM import '${specifier}' from '${relative}'`,
            };
          }
          continue;
        }
        if (specifier.startsWith('data:')) {
          return {
            ok: false,
            graphError: `Unsupported data: import '${specifier}' from '${relative}'`,
          };
        }
        if (options.resolveSpecifier) {
          const resolved = await options.resolveSpecifier(specifier, parentUrl);
          await verifyResolvedTarget(resolved, files);
        } else if (specifier.startsWith('file:')) {
          if (options.installedRoot) throw new Error('Cannot prepare absolute file imports');
          await verifyResolvedTarget(specifier, files);
        } else {
          const target = await resolveBareSpecifier(
            specifier,
            parentFile,
            canonicalRoot,
            serverGraph.packageName,
            files,
          );
          if (
            options.installedRoot &&
            !cliHost.moduleLoader.isBuiltin(target) &&
            !inside(path.relative(options.installedRoot, target))
          )
            throw new Error('Import outside the installed payload');
        }
      }
    }

    // Keep SQL private to admission, not on the public graph or the client inventory.
    const migrationData = isPlainRecord(parsedJson) ? parsedJson.migrationData : undefined;
    if (migrationData === undefined) return { ok: true, serverGraph };
    // The combined format holds one list. A split package holds one per dialect.
    const lists = Array.isArray(migrationData) ? { combined: migrationData } : migrationData;
    if (!isPlainRecord(lists) || !Object.values(lists).every(Array.isArray))
      return { ok: false, graphError: 'Invalid server graph migration data' };
    return {
      ok: true,
      serverGraph,
      migrationData: Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, JSON.stringify(list)])),
    };
  } catch (error) {
    return { ok: false, graphError: formatError(error) };
  }
}
