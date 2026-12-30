import type { Path } from 'effect';
import { parse, stringify } from 'yaml';

import type { ContainerConfig, LocalPackageName } from './type';

const RELATIVE_PREFIXES = ['./', '../'] as const;
const LOCAL_SOURCE = 'local';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The rule Po's modes reader applies: a path names a folder or file, anything else a package or built-in. */
function isLocalPath(path: Path.Path, specifier: string): boolean {
  return path.isAbsolute(specifier) || RELATIVE_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

/** A layer package entry's specifier: the string itself, or the `name` of its mapping form. */
function entryName(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry.trim();
  return isRecord(entry) && typeof entry.name === 'string' ? entry.name.trim() : undefined;
}

/**
 * The host's `presets.yaml` for a container. A host presets file may name local package folders (test mode does), which
 * resolve beside it on the host and mean nothing inside the container. Each local package whose package.json name the
 * container runtime's catalog holds becomes that name, so the container installs it from the bundle. Every other local
 * path, a package outside the catalog or a Pi extension script, is left out and named in `dropped`. Text without a
 * local path is returned unchanged.
 */
export async function containerPresets(
  path: Path.Path,
  text: string,
  packageName: LocalPackageName,
): Promise<ContainerConfig> {
  const document: unknown = parse(text);
  if (!isRecord(document)) return { text, dropped: [] };
  const dropped: string[] = [];
  let changed = false;
  const rewritePackages = async (packages: unknown): Promise<unknown> => {
    if (!Array.isArray(packages)) return packages;
    const kept: unknown[] = [];
    const names = new Set<string>();
    const named = new Set<string>();
    for (const entry of packages) {
      const specifier = entryName(entry);
      if (specifier === undefined || !isLocalPath(path, specifier)) {
        // A published name a local folder already became loads once, at the folder's place.
        if (specifier !== undefined && named.has(specifier)) {
          changed = true;
          continue;
        }
        if (specifier !== undefined) names.add(specifier);
        kept.push(entry);
        continue;
      }
      changed = true;
      const name = await packageName(specifier);
      if (name === undefined) {
        dropped.push(specifier);
        continue;
      }
      if (names.has(name)) continue;
      names.add(name);
      named.add(name);
      kept.push(typeof entry === 'string' ? name : { ...(entry as Record<string, unknown>), name });
    }
    return kept;
  };
  const rewriteExtensions = (extensions: unknown): unknown => {
    if (!Array.isArray(extensions)) return extensions;
    return extensions.filter((entry) => {
      if (typeof entry !== 'string' || !isLocalPath(path, entry.trim())) return true;
      changed = true;
      dropped.push(entry.trim());
      return false;
    });
  };
  if (isRecord(document.default) && document.default.packages !== undefined)
    document.default.packages = await rewritePackages(document.default.packages);
  if (isRecord(document.layers))
    for (const layer of Object.values(document.layers)) {
      if (!isRecord(layer)) continue;
      if (layer.packages !== undefined) layer.packages = await rewritePackages(layer.packages);
      if (layer.extensions !== undefined) layer.extensions = rewriteExtensions(layer.extensions);
    }
  return changed ? { text: stringify(document), dropped } : { text, dropped: [] };
}

/**
 * The host's `domains.yaml` for a container. Plugin roots and `local` plugin entries are host folders the container
 * cannot see, so they are left out, with every domain's reference to a dropped entry, and named in `dropped`. Text
 * without one is returned unchanged.
 */
export function containerDomains(text: string): ContainerConfig {
  const document: unknown = parse(text);
  if (!isRecord(document) || !isRecord(document.plugins)) return { text, dropped: [] };
  const plugins = document.plugins;
  const dropped: string[] = [];
  if (Array.isArray(plugins.roots) && plugins.roots.length > 0) {
    dropped.push(...plugins.roots.map((root) => String(root)));
    plugins.roots = [];
  }
  const removed = new Set<string>();
  if (isRecord(plugins.entries))
    for (const [name, entry] of Object.entries(plugins.entries)) {
      if (!isRecord(entry) || entry.source !== LOCAL_SOURCE) continue;
      removed.add(name);
      dropped.push(typeof entry.path === 'string' ? entry.path : name);
      delete plugins.entries[name];
    }
  if (removed.size > 0 && isRecord(document.domains))
    for (const domain of Object.values(document.domains)) {
      if (!isRecord(domain) || !Array.isArray(domain.plugins)) continue;
      domain.plugins = domain.plugins.filter((selection) => {
        const name = entryName(selection);
        return name === undefined || !removed.has(name);
      });
    }
  return dropped.length > 0 ? { text: stringify(document), dropped } : { text, dropped: [] };
}
