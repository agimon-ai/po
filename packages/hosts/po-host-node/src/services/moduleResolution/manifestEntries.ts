import fs from 'node:fs';
import path from 'node:path';

import { minimatch } from 'minimatch';

export const PACKAGE_MANIFEST = 'package.json';
export const NODE_MODULES = 'node_modules';
export const CURRENT_DIRECTORY_PREFIX = './';
const MANIFEST_PATTERN_PREFIXES = ['!', '+', '-'] as const;
const GLOB_CHARACTERS = /[*?[\]{}()]/;
const EXTENSION_INDEX_NAMES = ['index.ts', 'index.js', 'index.mts', 'index.mjs', 'index.cts', 'index.cjs'] as const;
const EXTENSION_FILE_SUFFIXES = new Set(['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs']);
/** Import-side conditions, in the order Node prefers them for an ESM consumer. */
export const IMPORT_CONDITIONS = ['import', 'module', 'node', 'default'] as const;

interface PackageManifest {
  name?: unknown;
  exports?: unknown;
  module?: unknown;
  main?: unknown;
  pi?: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPackageManifest(packageRoot: string): PackageManifest | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(packageRoot, PACKAGE_MANIFEST), 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // An unreadable manifest is equivalent to an absent package declaration;
    // the normal export resolver remains available as the compatibility path.
    return undefined;
  }
}

export function manifestDeclaresExtensions(manifest: PackageManifest | undefined): boolean {
  return Boolean(manifest && isRecord(manifest.pi) && Object.hasOwn(manifest.pi, 'extensions'));
}

function isManifestPattern(entry: string): boolean {
  return MANIFEST_PATTERN_PREFIXES.some((prefix) => entry.startsWith(prefix));
}

function normalizedRelativePath(packageRoot: string, target: string): string {
  return path.relative(packageRoot, target).split(path.sep).join('/');
}

function matchesManifestPattern(target: string, pattern: string, packageRoot: string): boolean {
  const normalizedPattern = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const relative = normalizedRelativePath(packageRoot, target);
  return (
    minimatch(relative, normalizedPattern) ||
    minimatch(path.basename(target), normalizedPattern) ||
    minimatch(target.split(path.sep).join('/'), normalizedPattern)
  );
}

function matchesExactManifestPath(target: string, pattern: string, packageRoot: string): boolean {
  const normalizedPattern = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    normalizedRelativePath(packageRoot, target) === normalizedPattern ||
    target.split(path.sep).join('/') === normalizedPattern
  );
}

export function extensionIndexEntry(directory: string): string | undefined {
  for (const indexName of EXTENSION_INDEX_NAMES) {
    const candidate = path.join(directory, indexName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function extensionFilesAt(target: string): string[] {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(target);
  } catch {
    return [];
  }
  if (stats.isFile()) return [target];
  if (!stats.isDirectory()) return [];

  const files: string[] = [];
  for (const entry of fs
    .readdirSync(target, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const entryPath = path.join(target, entry.name);
    if ((entry.isFile() || entry.isSymbolicLink()) && EXTENSION_FILE_SUFFIXES.has(path.extname(entry.name))) {
      files.push(entryPath);
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const indexEntry = extensionIndexEntry(entryPath);
    if (indexEntry) files.push(indexEntry);
  }
  return files;
}

/** Resolves the standard package.json pi.extensions declaration exactly as a layer contribution. */
export function manifestExtensionEntries(
  packageRoot: string,
  manifest: PackageManifest | undefined,
  packageName: string,
): string[] | undefined {
  if (!manifestDeclaresExtensions(manifest) || !isRecord(manifest?.pi)) return undefined;
  const configured = manifest.pi.extensions;
  if (!Array.isArray(configured) || !configured.every((entry) => typeof entry === 'string')) {
    throw new Error(`${packageName} package.json pi.extensions must be an array of strings.`);
  }

  const allPaths: string[] = [];
  for (const configuredEntry of configured.filter((entry) => !isManifestPattern(entry))) {
    const candidates = GLOB_CHARACTERS.test(configuredEntry)
      ? fs.globSync(configuredEntry, { cwd: packageRoot }).sort()
      : [configuredEntry];
    for (const candidate of candidates) {
      for (const target of extensionFilesAt(path.resolve(packageRoot, candidate))) {
        if (!allPaths.includes(target)) allPaths.push(target);
      }
    }
  }

  const excluded = configured.filter((entry) => entry.startsWith('!')).map((entry) => entry.slice(1));
  const forceIncluded = configured.filter((entry) => entry.startsWith('+')).map((entry) => entry.slice(1));
  const forceExcluded = configured.filter((entry) => entry.startsWith('-')).map((entry) => entry.slice(1));
  const selected = allPaths.filter(
    (target) => !excluded.some((pattern) => matchesManifestPattern(target, pattern, packageRoot)),
  );
  for (const target of allPaths) {
    if (
      !selected.includes(target) &&
      forceIncluded.some((pattern) => matchesExactManifestPath(target, pattern, packageRoot))
    ) {
      selected.push(target);
    }
  }
  const filtered = selected.filter(
    (target) => !forceExcluded.some((pattern) => matchesExactManifestPath(target, pattern, packageRoot)),
  );
  return filtered.length > 0 ? filtered : undefined;
}
