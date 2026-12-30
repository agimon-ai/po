import { sql } from 'drizzle-orm';

import type {
  EnvironmentSetting,
  EnvironmentSettingsStore,
  SettingAddress,
  SettingDeclaration,
  SettingState,
} from '../../types/environmentContract';
import { queries, putSetting } from '../environmentStore/queries';
import type { SettingsExecutor, SettingsStorage } from './type';

function validate(value: unknown, declaration: SettingDeclaration): EnvironmentSetting {
  if (
    typeof value !== declaration.type ||
    (typeof value === 'number' && !Number.isFinite(value)) ||
    (typeof value === 'string' && value.length > 4096)
  )
    throw new Error('Invalid environment setting.');
  return value as EnvironmentSetting;
}

export function createEnvironmentSettingsStore(storage: SettingsStorage): EnvironmentSettingsStore {
  const declarations = new Map<string, Set<SettingDeclaration>>();
  function declaration({ caller, key }: SettingAddress) {
    const items = declarations.get(JSON.stringify([caller, key]));
    const first = items?.values().next().value;
    if (!first) throw new Error('Setting not declared.');
    return first;
  }
  async function read(tx: SettingsExecutor, address: SettingAddress): Promise<SettingState> {
    const { profileId, caller, key } = address;
    await storage.requireProfile(tx, profileId);
    const [row] = await queries(tx)
      .selectSetting()
      .where(sql`profile_id=${profileId} AND caller=${caller} AND key=${key}`);

    const schema = declaration(address);
    if (!row) return { revision: 0 };
    if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('Unreadable setting revision.');
    if (row.payload === null) return { revision: row.revision };
    try {
      return { value: validate(JSON.parse(row.payload), schema), revision: row.revision };
    } catch {
      throw new Error('Unreadable environment setting.');
    }
  }
  return {
    list() {
      return Array.from(declarations, ([id, items]) => {
        const [caller] = JSON.parse(id) as [string, string];
        return { caller, ...items.values().next().value! };
      });
    },
    declare(caller, definitions) {
      const seen = new Set<string>();
      const batch = definitions.map(({ key, label, type }) => {
        const id = JSON.stringify([caller, key]);
        if (
          !caller ||
          typeof key !== 'string' ||
          !/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u.test(key) ||
          typeof label !== 'string' ||
          !label.trim() ||
          label.length > 128 ||
          !['number', 'string', 'boolean'].includes(type) ||
          seen.has(id)
        )
          throw new Error('Invalid setting declaration.');
        seen.add(id);
        const current = declarations.get(id) ?? new Set<SettingDeclaration>();
        for (const item of current)
          if (item.type !== type || item.label !== label) throw new Error('Conflicting setting declaration.');
        return { id, current, item: { key, label, type } };
      });
      for (const { id, current, item } of batch) {
        current.add(item);
        declarations.set(id, current);
      }
      return () => {
        for (const { id, current, item } of batch) if (current.delete(item) && !current.size) declarations.delete(id);
      };
    },
    read(input) {
      const address = { ...input };
      return storage.transaction((tx) => read(tx, address));
    },
    lookup(input) {
      const address = { ...input };
      return storage.transaction(async (tx) => {
        const selected = await read(tx, address);
        if (selected.value !== undefined || address.profileId === 'default')
          return { ...selected, sourceId: address.profileId };
        return { ...(await read(tx, { ...address, profileId: 'default' })), sourceId: 'default' };
      });
    },
    write(input, expectedRevision, value, expectedCatalogRevision) {
      const address = { ...input };
      return storage.transaction(async (tx) => {
        if (expectedCatalogRevision !== undefined) {
          const [catalog] = await queries(tx).selectState();
          if (catalog?.revision !== expectedCatalogRevision) throw new Error('Environment catalog changed.');
        }
        const state = await read(tx, address);
        const revision = state.revision + 1;
        if (!Number.isSafeInteger(revision) || state.revision !== expectedRevision)
          throw new Error('Setting changed. Reload before saving.');
        const payload = value === undefined ? null : JSON.stringify(validate(value, declaration(address)));
        await putSetting(tx, {
          profile_id: address.profileId,
          caller: address.caller,
          key: address.key,
          payload,
          revision,
        });

        return value === undefined ? { revision } : { revision, value };
      });
    },
  };
}
