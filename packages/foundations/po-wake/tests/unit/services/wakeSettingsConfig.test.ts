import type { ConfigResolution, ConfigWriteResult } from '@agimon-ai/po-config/configStore';
import { ConfigStoreUnavailableError } from '@agimon-ai/po-config/configStore';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { WakeEvaluatorSettingsSchema } from '../../../src/schemas/wakeSchedule';
import { bindWakeDeadlines, type WakeSettingsConfig } from '../../../src/services/wakeDeadlines';
import { expandPlannerTier } from '../../../src/services/wakeSession';

/** An in-memory `wake.*` config section with the store's result shapes. */
function memoryConfig(options: { refuse?: ConfigWriteResult } = {}) {
  let wake: Record<string, Record<string, unknown>> = {};
  const edits: unknown[] = [];
  const config: WakeSettingsConfig = {
    async get<T>(keyPath: readonly string[] = []): Promise<ConfigResolution<T>> {
      const value = wake[keyPath[0]!] as T | undefined;
      return {
        value,
        origin: value === undefined ? 'default' : 'host',
        byLayer: value === undefined ? {} : { host: value },
      };
    },
    async edit({ edits: batch }) {
      edits.push(batch);
      if (options.refuse) return options.refuse;
      const next = structuredClone(wake);
      for (const { keyPath, value } of batch) {
        const [section, field] = keyPath as string[];
        if (field === undefined) {
          if (value === undefined) delete next[section!];
        } else {
          next[section!] ??= {};
          if (value === undefined) delete next[section!]![field];
          else next[section!]![field] = value;
        }
      }
      wake = next;
      return { applied: true, layer: 'host', hash: 'h' };
    },
  };
  return { config, edits, current: () => wake };
}

async function open(config?: WakeSettingsConfig) {
  const db = await createTestPoDb();
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await namespace.migrate(migration.migrations, models);
  const legacyRow = async (key: string) =>
    (
      await namespace.connection.get<{ value: string }>(
        `SELECT value FROM ${migration.prefix}_settings WHERE key = ?`,
        key,
      )
    )?.value;
  return {
    db,
    connection: namespace.connection,
    deadlines: bindWakeDeadlines(scopedNamespace(namespace), config),
    legacyRow,
  };
}

describe('wake planner and evaluator settings in po-config', () => {
  it('reads the legacy SQLite row while wake.* is unset, and moves it to config on the next write', async () => {
    const memory = memoryConfig();
    const { db, connection, deadlines, legacyRow } = await open(memory.config);
    try {
      await connection.run(
        `INSERT INTO ${migration.prefix}_settings (key, value) VALUES ('planner', ?)`,
        JSON.stringify({ model: 'a/legacy', thinkingLevel: 'low' }),
      );
      expect(await deadlines.planner()).toEqual({ model: 'a/legacy', thinkingLevel: 'low' });
      await deadlines.setPlanner({ model: 'fast', thinkingLevel: 'high' }, { model: 'a/legacy', thinkingLevel: 'low' });
      expect(memory.current()).toEqual({ planner: { model: 'fast', thinkingLevel: 'high' } });
      expect(await legacyRow('planner')).toBeUndefined();
      expect(await deadlines.planner()).toEqual({ model: 'fast', thinkingLevel: 'high' });
      // Compare-and-set against what is read now, from config.
      await expect(deadlines.setPlanner({}, { model: 'a/legacy', thinkingLevel: 'low' })).rejects.toThrow(/changed/);
      await deadlines.setPlanner({}, { model: 'fast', thinkingLevel: 'high' });
      expect(memory.current()).toEqual({});
    } finally {
      await db.close?.();
    }
  });

  it('stores evaluator choices with tier names in config and keeps SQLite untouched on refusal', async () => {
    const memory = memoryConfig();
    const { db, deadlines, legacyRow } = await open(memory.config);
    try {
      await deadlines.setEvaluator({ models: ['standard', 'a/b'], enabled: true, maxTurns: 4 }, {});
      expect(memory.current()).toEqual({ evaluator: { models: ['standard', 'a/b'], enabled: true, maxTurns: 4 } });
      expect(await deadlines.evaluator()).toEqual({ models: ['standard', 'a/b'], enabled: true, maxTurns: 4 });
      expect(await legacyRow('evaluator')).toBeUndefined();
    } finally {
      await db.close?.();
    }
    const refused = memoryConfig({ refuse: { applied: false, reason: 'invalid-value', message: 'bad model.' } });
    const second = await open(refused.config);
    try {
      await expect(second.deadlines.setEvaluator({ maxTurns: 99 }, {})).rejects.toThrow(/bad model\. Nothing ran\./);
      expect(await second.legacyRow('evaluator')).toBeUndefined();
    } finally {
      await second.db.close?.();
    }
  });

  it('keeps SQLite as the store when no config store is bound or the host cannot write config', async () => {
    const unbound: WakeSettingsConfig = {
      get: async () => {
        throw new ConfigStoreUnavailableError();
      },
      edit: async () => {
        throw new ConfigStoreUnavailableError();
      },
    };
    for (const config of [
      undefined,
      unbound,
      memoryConfig({ refuse: { applied: false, reason: 'read-only-host', message: 'read only' } }).config,
    ]) {
      const { db, deadlines, legacyRow } = await open(config);
      try {
        await deadlines.setPlanner({ model: 'a/b' }, {});
        expect(JSON.parse((await legacyRow('planner'))!)).toEqual({ model: 'a/b' });
        expect(await deadlines.planner()).toEqual({ model: 'a/b' });
      } finally {
        await db.close?.();
      }
    }
  });

  it('accepts tier names in the evaluator schema', () => {
    const decode = Schema.decodeUnknownResult(WakeEvaluatorSettingsSchema, { onExcessProperty: 'error' });
    expect(Result.isSuccess(decode({ models: ['fast', 'strong', 'a/b'] }))).toBe(true);
    expect(Result.isFailure(decode({ models: ['huge'] }))).toBe(true);
    expect(Result.isFailure(decode({ models: ['fast', 'fast'] }))).toBe(true);
    expect(Result.isFailure(decode({ extra: true }))).toBe(true);
  });
});

describe('expandPlannerTier', () => {
  const tiers = {
    resolve: async ({ tier }: { tier: string }) => ({
      choices: tier === 'fast' ? [{ model: 'p/fast-1', thinking: 'low' }, { model: 'p/fast-2' }] : [],
    }),
  } as never;

  it('expands a tier to its first healthy model and keeps explicit choices', async () => {
    expect(await expandPlannerTier({ model: 'fast' }, tiers)).toEqual({ model: 'p/fast-1', thinkingLevel: 'low' });
    expect(await expandPlannerTier({ model: 'fast', thinkingLevel: 'high' }, tiers)).toEqual({
      model: 'p/fast-1',
      thinkingLevel: 'high',
    });
    expect(await expandPlannerTier({ model: 'a/b' }, tiers)).toEqual({ model: 'a/b' });
    // An empty tier or no tier service falls back to the session model.
    expect(await expandPlannerTier({ model: 'strong', thinkingLevel: 'low' }, tiers)).toEqual({ thinkingLevel: 'low' });
    expect(await expandPlannerTier({ model: 'fast' }, undefined)).toEqual({});
  });
});
