import { Schema } from 'effect';
import { parse, stringify } from 'yaml';

import { LINK_PREFIX } from '../constants/index.js';
import { SparoError } from '../dataTypes/sparoErrors.js';
import { PnpmLockfile } from '../schemas/index.js';
import type { LockfileSnapshot, PnpmLockfile as PnpmLockfileShape, PruneStats } from '../types/index.js';

const ROOT_IMPORTER = '.';
const IMPORTER_DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const SNAPSHOT_DEP_FIELDS = ['dependencies', 'optionalDependencies'] as const;
const PEER_SUFFIX = /\(.*$/;

export interface PruneResult {
  lockfile: PnpmLockfileShape;
  stats: PruneStats;
}

/**
 * Prunes a pnpm v9 lockfile to the importers inside a sparse cone, so `pnpm install --frozen-lockfile`
 * matches the workspace packages that actually exist on disk. Snapshots and packages are kept only when
 * reachable from an in-cone importer.
 */
export class LockfilePruner {
  prune(lockfile: PnpmLockfileShape, coneFolders: readonly string[]): PruneResult {
    const inCone = (importerPath: string): boolean =>
      importerPath === ROOT_IMPORTER ||
      coneFolders.some((folder) => importerPath === folder || importerPath.startsWith(`${folder}/`));
    const allSnapshots: Record<string, LockfileSnapshot> = lockfile.snapshots ?? {};
    const allPackages = lockfile.packages ?? {};

    const snapshotKey = (name: string, version: string): string | undefined => {
      if (allSnapshots[`${name}@${version}`]) return `${name}@${version}`;
      // npm: aliases store the full key as the version.
      if (allSnapshots[version]) return version;
      return undefined;
    };

    const seen = new Set<string>();
    const queue: string[] = [];
    const visit = (key: string | undefined): void => {
      if (key && !seen.has(key)) {
        seen.add(key);
        queue.push(key);
      }
    };

    const importers: PnpmLockfileShape['importers'] = {};
    const outOfConeLinks: string[] = [];
    for (const [importerPath, importer] of Object.entries(lockfile.importers)) {
      if (!inCone(importerPath)) continue;
      importers[importerPath] = importer;
      for (const field of IMPORTER_DEP_FIELDS) {
        for (const [name, dependency] of Object.entries(importer[field] ?? {})) {
          const { version } = dependency;
          if (version.startsWith(LINK_PREFIX)) {
            const target = normalizeLink(`${importerPath}/${version.slice(LINK_PREFIX.length)}`);
            if (!inCone(target)) outOfConeLinks.push(`${importerPath} -> ${name} (${target})`);
            continue;
          }
          const key = snapshotKey(name, version);
          if (!key)
            throw new SparoError({
              code: 'LOCKFILE_UNRESOLVED',
              message: `Lockfile has no snapshot for ${importerPath} ${name}@${version}`,
            });
          visit(key);
        }
      }
    }

    while (queue.length > 0) {
      const snapshot = allSnapshots[queue.pop() ?? ''];
      for (const field of SNAPSHOT_DEP_FIELDS) {
        for (const [name, version] of Object.entries(snapshot?.[field] ?? {})) visit(snapshotKey(name, version));
      }
    }

    // Keep the original key order so diffs against the full lockfile stay readable.
    const snapshots = Object.fromEntries(Object.entries(allSnapshots).filter(([key]) => seen.has(key)));
    const packageKeys = new Set(Object.keys(snapshots).map((key) => key.replace(PEER_SUFFIX, '')));
    const packages = Object.fromEntries(Object.entries(allPackages).filter(([key]) => packageKeys.has(key)));

    return {
      lockfile: { ...lockfile, importers, packages, snapshots },
      stats: {
        importers: `${Object.keys(importers).length}/${Object.keys(lockfile.importers).length}`,
        packages: `${Object.keys(packages).length}/${Object.keys(allPackages).length}`,
        snapshots: `${Object.keys(snapshots).length}/${Object.keys(allSnapshots).length}`,
        outOfConeLinks,
      },
    };
  }

  parse(content: string): PnpmLockfileShape {
    const parsed = Schema.decodeUnknownResult(PnpmLockfile)(parse(content));
    if (parsed._tag === 'Failure')
      throw new SparoError({
        code: 'INVALID_LOCKFILE',
        message: `pnpm-lock.yaml: ${parsed.failure.message}`,
        cause: parsed.failure,
      });
    return parsed.success;
  }

  stringify(lockfile: PnpmLockfileShape): string {
    return stringify(lockfile, { lineWidth: 0 });
  }
}

/** pnpm workspace links use POSIX separators on every host. */
function normalizeLink(value: string): string {
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/') || '.';
}
