import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { it, expect, onTestFinished } from 'vitest';

import migrations, { models } from '../../generated/migrations';
import { openLogMetricsStore } from '../../src/exports/metricsStore';

const query = { period: 'all', groupBy: 'session', limit: 10 } as const;

it.each(['sqlite', 'postgres'])(
  'persists recorded metrics and preserves absolute totals after restart on %s',
  async (dialect) => {
    const db = await createTestPoDb(
      dialect === 'postgres' ? await openPgliteConnection() : await openNodeSqliteDatabase(':memory:'),
    );
    onTestFinished(() => db.close());
    const open = async () =>
      openLogMetricsStore(dialect === 'sqlite' ? db.database : await testNamespace(db, migrations[0], models));
    const store = await open();
    const attributes = {
      'po.session.id': 'id_00000001',
      'gen_ai.provider.name': 'p',
      'gen_ai.response.model': 'm',
      'gen_ai.usage.total_tokens': 4294967299,
    };
    await store.record([
      { at: 100, event: 'po.turn.finished', attributes },
      {
        at: 900,
        event: 'po.tool_token_sample',
        attributes: {
          ...attributes,
          'gen_ai.usage.total_tokens': 1,
          'tool.name': 'read',
          token_attribution: 'toolCallTurn',
        },
      },
    ]);
    const initial = await store.query(query);
    expect(initial.groups[0]).toMatchObject({
      totalRecords: 2,
      totalTokens: 4294967299,
      firstSeen: new Date(100),
      lastSeen: new Date(900),
    });
    expect(initial.tools.rows[0].invocationCount).toBe(1);
    await store.record([
      {
        at: 10,
        event: 'po.turn.finished',
        attributes: { ...attributes, 'gen_ai.usage.total_tokens': 1 },
      },
      {
        at: 1000,
        event: 'po.tool_token_sample',
        attributes: {
          ...attributes,
          'gen_ai.usage.total_tokens': 1,
          'tool.name': 'read',
          token_attribution: 'toolCallTurn',
        },
      },
    ]);
    const restarted = await (await open()).query(query);
    expect(restarted.groups[0]).toMatchObject({
      totalRecords: 4,
      totalTokens: 4294967300,
      firstSeen: new Date(10),
      lastSeen: new Date(1000),
    });
    expect(restarted.tools.rows[0].invocationCount).toBe(2);
  },
  30000,
);
