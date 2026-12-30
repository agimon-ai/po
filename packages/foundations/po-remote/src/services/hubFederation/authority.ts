import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import type { FederationModel } from '@agimon-ai/po-federation';
import { and, eq, or } from 'drizzle-orm';

type Tables = FederationModel['sqlite'];
export function authorityQueries(tx: ScopedPoDbTransaction) {
  const q = tx.query<FederationModel>('federation');
  const { provider_consents: providers, host_pair_grants: pairs, consent } = q.tables;
  const selectProviders = () => q.db.select().from(q.tables.provider_consents);
  const selectPairs = () => q.db.select().from(q.tables.host_pair_grants);
  const remove = (table: Exclude<keyof Tables, 'authority' | 'admissions'>) => q.db.delete(q.tables[table]);
  const pairKey = (calling: string, target: string) => and(eq(pairs.calling, calling), eq(pairs.target, target));
  return {
    async clear() {
      for (const table of [
        'work',
        'provider_consents',
        'host_pair_grants',
        'shares',
        'consent',
        'feed',
        'replay',
      ] as const)
        await remove(table);
    },
    selectProviders: async () => selectProviders(),
    consents: async (workspace: string) =>
      q.db
        .select()
        .from(q.tables.provider_consents)
        .where(eq(providers.workspace, workspace))
        .orderBy(q.tables.provider_consents.host, q.tables.provider_consents.package),
    pair: async (calling: string, target: string) => selectPairs().where(pairKey(calling, target)),
    pairs: async () =>
      q.db
        .select()
        .from(q.tables.host_pair_grants)
        .orderBy(q.tables.host_pair_grants.calling, q.tables.host_pair_grants.target),
    removePair: async (calling: string, target: string) => {
      await remove('host_pair_grants').where(pairKey(calling, target));
    },
    removeProvider: async (workspace: string, host: string, pkg: string) => {
      await remove('provider_consents').where(
        and(eq(providers.workspace, workspace), eq(providers.host, host), eq(providers.package, pkg)),
      );
    },
    async removeHost(host: string) {
      await remove('provider_consents').where(eq(providers.host, host));
      await remove('consent').where(eq(consent.calling_host, host));
      await remove('host_pair_grants').where(or(eq(pairs.calling, host), eq(pairs.target, host)));
    },
    seedShare: async (values: Tables['shares']['$inferInsert']) => {
      await q.db.insert(q.tables.shares).values(values).onConflictDoNothing();
    },
    async savePair(values: Tables['host_pair_grants']['$inferInsert']) {
      const set = { grant_json: values.grant_json };
      const t = q.tables.host_pair_grants;
      await q.db
        .insert(t)
        .values(values)
        .onConflictDoUpdate({ target: [t.calling, t.target], set });
    },
    async saveProvider(values: Tables['provider_consents']['$inferInsert']) {
      const set = { record_json: values.record_json };
      const t = q.tables.provider_consents;
      await q.db
        .insert(t)
        .values(values)
        .onConflictDoUpdate({ target: [t.workspace, t.host, t.package], set });
    },
  };
}
