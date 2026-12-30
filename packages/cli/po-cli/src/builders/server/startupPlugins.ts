import { isOwnerSelected, type LiveServerPackageEntry, type PoOwnerSelection } from '@agimon-ai/po-core/serverPlugin';
import { Result, SemVer } from 'effect';

export interface StartupInventory {
  readonly entries: readonly LiveServerPackageEntry[];
  readonly selection: PoOwnerSelection;
  readonly level: 'host' | 'workspace';
  readonly ownerId: string;
}

/** Equal precedence keeps the host, then the first workspace in stable id order. */
export function comparePackageVersions(left?: string, right?: string): number {
  const a = left ? Result.getOrUndefined(SemVer.parse(left)) : undefined;
  const b = right ? Result.getOrUndefined(SemVer.parse(right)) : undefined;
  return a && b ? SemVer.Order(a, b) : Number(!!a) - Number(!!b);
}

/** Merge only selected declarations. The caller alone determines which builds may
 * cross a root boundary. A version string cannot confer that authority. */
export function selectStartupPlugins(
  inventories: readonly StartupInventory[],
  shareable: (entry: LiveServerPackageEntry) => boolean,
) {
  const winners = new Map<string, LiveServerPackageEntry>();
  const selected = new Set<LiveServerPackageEntry>();
  const registrationOwners = new Map<string, string>();
  for (const { entries, level, selection, ownerId } of inventories) {
    for (const entry of entries) {
      if (
        entry.graphError !== undefined ||
        !entry.scopes.includes(level) ||
        !entry.owners.some((owner) => isOwnerSelected(owner, selection))
      )
        continue;
      selected.add(entry);
      const previous = winners.get(entry.packageName);
      // A workspace may run its own build without permission to distribute it to other roots.
      // When the host selected the package it runs the winning approved build itself.
      const hostSelected = registrationOwners.get(entry.packageName) === 'host';
      const canReplace = !hostSelected || (shareable(entry) && entry.scopes.includes('host'));
      if (
        !previous ||
        (canReplace &&
          comparePackageVersions(entry.packageVersion, previous.packageVersion) > 0 &&
          (!hostSelected || previous.scopes.every((scope) => entry.scopes.includes(scope))))
      ) {
        winners.set(entry.packageName, entry);
        if (!hostSelected) registrationOwners.set(entry.packageName, ownerId);
      }
    }
  }
  return {
    registrationOwners,
    entries: [...winners.values()],
    project(entry: LiveServerPackageEntry): LiveServerPackageEntry {
      const winner = winners.get(entry.packageName);
      if (
        !winner ||
        winner.url === entry.url ||
        !selected.has(entry) ||
        !shareable(winner) ||
        !entry.scopes.every((scope) => winner.scopes.includes(scope))
      )
        return entry;
      // Do not import a sibling's selection or make another scope's optional package required.
      return { ...winner, scopes: entry.scopes, owners: entry.owners, required: entry.required };
    },
  };
}
