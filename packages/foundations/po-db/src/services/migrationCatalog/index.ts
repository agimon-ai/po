import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';

import type { CatalogEntry, MigrationSource } from './type';

/** Repeated mounts of one package share a namespace, but cannot change its definition. */
export function migrationCatalog(sources: readonly MigrationSource[]): readonly CatalogEntry[] {
  const entries = new Map<string, CatalogEntry>();
  for (const { ownerPackage, required, contributions } of sources) {
    if (!ownerPackage.trim() || ownerPackage.trim() !== ownerPackage)
      throw new Error('Missing migration package identity');
    if (!Array.isArray(contributions) || contributions.length !== 1)
      throw new Error('Expected exactly one migration contribution');
    for (const { prefix, migrations, ownerPackage: claimed } of contributions) {
      if (claimed !== ownerPackage || prefix !== sanitizePluginDbPrefix(ownerPackage))
        throw new Error('Migration namespace does not match admitted owner');
      for (const prior of entries.values()) {
        if (prior.ownerPackage === ownerPackage) continue;
        if (prior.prefix === prefix || prior.prefix.startsWith(`${prefix}_`) || prefix.startsWith(`${prior.prefix}_`))
          throw new Error(
            `Migration namespace conflict: ${prior.ownerPackage}/${prior.prefix} and ${ownerPackage}/${prefix}`,
          );
      }
      const prior = entries.get(prefix);
      if (prior && JSON.stringify(prior.migrations) !== JSON.stringify(migrations))
        throw new Error(`Conflicting migration declarations for ${ownerPackage}/${prefix}`);
      entries.set(prefix, {
        ownerPackage,
        required: required || !!prior?.required,
        prefix,
        migrations: structuredClone(migrations),
      });
    }
  }
  return [...entries.values()].sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
}

// Catalog entries own detached migration data. Compare mutable caller data against that
// snapshot, never against the caller's previous reference (even a frozen array may be shallow).
function sameHistory(value: unknown, snapshot: unknown): boolean {
  if (value === snapshot) return true;
  if (!value || !snapshot || typeof value !== 'object' || typeof snapshot !== 'object') return false;
  if (Array.isArray(value) !== Array.isArray(snapshot)) return false;
  const keys = Object.keys(snapshot);
  const incoming = Object.keys(value);
  return (
    keys.length === incoming.length &&
    keys.every((key, i) => incoming[i] === key && sameHistory(Reflect.get(value, key), Reflect.get(snapshot, key)))
  );
}

function immutable(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  return (
    Object.isFrozen(value) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every((field) => 'value' in field && immutable(field.value))
  );
}

/** Keep just the last successful composition. Model implementations are deliberately not catalog data. */
export function catalogMatches(sources: readonly MigrationSource[], entries: readonly CatalogEntry[]) {
  const byOwner = new Map(entries.map((entry) => [entry.ownerPackage, entry]));
  const snapshot = sources.map(({ ownerPackage, required, contributions }) => ({
    entry: byOwner.get(ownerPackage)!,
    required,
    pinned: immutable(contributions) ? contributions : undefined,
  }));
  return (next: readonly MigrationSource[]) =>
    next.length === snapshot.length &&
    snapshot.every(({ entry, required, pinned }, i) => {
      const source = next[i]!;
      if (source.ownerPackage !== entry.ownerPackage || source.required !== required) return false;
      const items = source.contributions;
      if (pinned && pinned === items) return true;
      if (!Array.isArray(items) || items.length !== 1) return false;
      const item = items[0];
      return (
        item?.ownerPackage === entry.ownerPackage &&
        item.prefix === entry.prefix &&
        sameHistory(item.migrations, entry.migrations)
      );
    });
}
