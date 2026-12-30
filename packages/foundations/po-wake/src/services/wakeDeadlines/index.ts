import { ConfigStoreUnavailableError, type ConfigEdit, type ScopedConfigStore } from '@agimon-ai/po-config/configStore';
import type { ScopedPoDbNamespace, ScopedPoDbSessionHook, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, gt, lte, ne, sql } from 'drizzle-orm';

import { StaleEvaluatorSettingsError } from '../../dataTypes/wakeDeadlineErrors';
import type { WakeSlot } from '../../schemas/wakeRecords';
import { storage } from './storage';
import type { WakeDeadline, WakeEvaluatorSettings, WakeOwner, WakePlan, WakePlannerSettings } from './type';
const requestId = () => `wake-${crypto.randomUUID()}`;

/** Drops a purged session's deadlines and durable opportunity metadata; idempotent and confined to the purge transaction. */
export const removeWakeSession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  const { db, tables: t } = storage(tx);
  for (const table of [t.retries, t.dispositions, t.opportunities, t.deadlines])
    await db.delete(table).where(eq(table.sessionId, sessionId));
};

/** Exact field equality for evaluator settings compare-and-set. */
export function sameEvaluatorSettings(a: WakeEvaluatorSettings, b: WakeEvaluatorSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.steeringPacketEnabled === b.steeringPacketEnabled &&
    JSON.stringify(a.models) === JSON.stringify(b.models) &&
    a.model === b.model &&
    a.thinkingLevel === b.thinkingLevel &&
    a.maxTurns === b.maxTurns &&
    a.timeoutMs === b.timeoutMs
  );
}

type WakeSettingsKey = 'planner' | 'evaluator';

/** The config edits that replace one `wake.<key>` section whole with `settings`. */
function sectionEdits(key: WakeSettingsKey, settings: object): ConfigEdit[] {
  return [
    { keyPath: [key] },
    ...Object.entries(settings)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => ({ keyPath: [key, field], value: value as ConfigEdit['value'] })),
  ];
}

/**
 * Wake's planner and evaluator choices. They live in the host config.yaml under `wake.planner` and `wake.evaluator`
 * through `config` (`acquireConfigStore(scope, { prefix: ['wake'], defaultWriteLayer: 'host' })`). A section the
 * config does not set falls back to the legacy `po_wake_settings` row, and a config write deletes that row only after
 * the config committed, so a failed write never loses the old choice. Without a config store, SQLite stays the store.
 */
/** The `wake.*` config access Wake needs; `acquireConfigStore` with `prefix: ['wake']` provides it. */
export type WakeSettingsConfig = Pick<ScopedConfigStore, 'get' | 'edit'>;

export function bindWakeDeadlines(database: ScopedPoDbNamespace, config?: WakeSettingsConfig) {
  const legacy = async <T>(connection: ScopedPoDbTransaction, key: WakeSettingsKey): Promise<T> => {
    const {
      db,
      tables: { settings: t },
    } = storage(connection);
    const [row] = await db.select().from(t).where(eq(t.key, key));
    return (row ? JSON.parse(row.value) : {}) as T;
  };
  /**
   * The config section, or undefined when no store is bound, the config leaves it at its default, or the config
   * cannot be read right now. Reads never stop a wake check: an unreadable file falls back to the legacy row, and the
   * next save reports the file's problem instead.
   */
  const configured = async <T>(key: WakeSettingsKey): Promise<T | undefined> => {
    if (!config) return undefined;
    try {
      const resolution = await config.get<T>([key]);
      return resolution.origin === 'default' ? undefined : resolution.value;
    } catch {
      return undefined;
    }
  };
  const read = async <T>(connection: ScopedPoDbTransaction, key: WakeSettingsKey): Promise<T> =>
    (await configured<T>(key)) ?? (await legacy<T>(connection, key));
  const readPlanner = (connection: ScopedPoDbTransaction) => read<WakePlannerSettings>(connection, 'planner');
  const readEvaluator = (connection: ScopedPoDbTransaction) => read<WakeEvaluatorSettings>(connection, 'evaluator');
  /** True when the config took the write; false when there is no config store to take it. */
  const writeConfig = async (key: WakeSettingsKey, settings: object): Promise<boolean> => {
    if (!config) return false;
    let result;
    try {
      result = await config.edit({ edits: sectionEdits(key, settings) });
    } catch (error) {
      if (error instanceof ConfigStoreUnavailableError) return false;
      throw error;
    }
    if (result.applied) return true;
    if (result.reason === 'unavailable' || result.reason === 'read-only-host') return false;
    throw new Error(`The wake ${key} could not be saved: ${result.message} Nothing ran.`);
  };
  const persist = async (tx: ScopedPoDbTransaction, key: WakeSettingsKey, settings: object): Promise<void> => {
    const {
      db,
      tables: { settings: t },
    } = storage(tx);
    if ((await writeConfig(key, settings)) || !Object.keys(settings).length) await db.delete(t).where(eq(t.key, key));
    else {
      const value = JSON.stringify(settings);
      await db.insert(t).values({ key, value }).onConflictDoUpdate({ target: t.key, set: { value } });
    }
  };
  const {
    db,
    tables: { deadlines: d },
  } = storage(database);
  const target = [d.workspaceId, d.sessionId, d.slot];
  const scope = (o: WakeOwner) => and(eq(d.workspaceId, o.workspaceId), eq(d.sessionId, o.sessionId));
  const key = (o: WakeOwner, slot: WakeSlot) => and(scope(o), eq(d.slot, slot));
  const current = (row: WakeDeadline) => and(key(row, row.slot), eq(d.requestId, row.requestId));
  return {
    async ensureStartupReminder(owner: WakeOwner, at: number) {
      await db
        .insert(d)
        .select(
          sql`select ${owner.workspaceId},${owner.sessionId},'reminder',${at},${requestId()},null,null,null where not exists(select 1 from ${d} where ${scope(owner)} and slot <> 'recovery')`,
        )
        .onConflictDoNothing();
    },
    async schedule(owner: WakeOwner, slot: WakeSlot, at: number, preserve = false) {
      const set = { at, requestId: requestId() };
      const query = db.insert(d).values({ ...owner, slot, ...set });
      if (preserve) await query.onConflictDoNothing();
      else await query.onConflictDoUpdate({ target, set });
    },
    async bringForward(owner: WakeOwner, at: number) {
      const set = { at, requestId: requestId() };
      await db
        .insert(d)
        .values({ ...owner, slot: 'reminder', ...set })
        .onConflictDoUpdate({ target, set, setWhere: gt(d.at, at) });
    },
    async plan(owner: WakeOwner, plan: WakePlan) {
      const set = { ...plan, requestId: requestId() };
      return (
        (
          await db
            .insert(d)
            .values({ ...owner, slot: 'self', ...set })
            .onConflictDoUpdate({
              target,
              set,
              ...(plan.origin === 'model' ? { setWhere: eq(d.origin, 'model') } : {}),
            })
            .returning()
        ).length > 0
      );
    },
    planned: async (owner: WakeOwner) => (await db.select().from(d).where(key(owner, 'self')))[0],
    async dropModelPlan(owner: WakeOwner) {
      await db.delete(d).where(and(key(owner, 'self'), eq(d.origin, 'model')));
    },
    async cancelAll(owner: WakeOwner) {
      await db.delete(d).where(and(scope(owner), ne(d.slot, 'recovery')));
    },
    async cancel(owner: WakeOwner, slot: WakeSlot) {
      await db.delete(d).where(key(owner, slot));
    },
    list: async (owner: WakeOwner) => db.select().from(d).where(scope(owner)).orderBy(d.at),
    due: async (at: number) => db.select().from(d).where(lte(d.at, at)).orderBy(d.at, d.slot),
    next: async () => (await db.select({ at: d.at }).from(d).orderBy(d.at).limit(1))[0]?.at,
    current: async (row: WakeDeadline) => (await db.select().from(d).where(current(row))).length > 0,
    async complete(row: WakeDeadline, at?: number, retry = false) {
      if (at === undefined) await db.delete(d).where(current(row));
      else
        await db
          .update(d)
          .set({ at, requestId: retry ? row.requestId : requestId() })
          .where(current(row));
    },
    /** The host-wide planner choice every assistant session uses. */
    planner: () => readPlanner(database),
    setPlanner: (settings: WakePlannerSettings, expected: WakePlannerSettings) =>
      database.transaction(async (tx) => {
        const saved = await readPlanner(tx);
        if (saved.model !== expected.model || saved.thinkingLevel !== expected.thinkingLevel)
          throw new Error('The wake planner changed since the review. Read again and propose again. Nothing ran.');
        await persist(tx, 'planner', settings);
      }),
    /** The host-wide evaluator choice every assistant session uses. */
    evaluator: () => readEvaluator(database),
    setEvaluator: (settings: WakeEvaluatorSettings, expected: WakeEvaluatorSettings) =>
      database.transaction(async (tx) => {
        const saved = await readEvaluator(tx);
        if (!sameEvaluatorSettings(saved, expected))
          throw new StaleEvaluatorSettingsError({
            message: 'The wake evaluator changed since the review. Read again and propose again. Nothing ran.',
          });
        await persist(tx, 'evaluator', settings);
      }),
  };
}
