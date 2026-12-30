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
