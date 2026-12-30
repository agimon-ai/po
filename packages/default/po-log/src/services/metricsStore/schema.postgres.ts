import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName }) => ({
  usage: table(
    'usage',
    {
      hour: pg.bigint('hour_start', { mode: 'number' }).notNull(),
      session: pg.text('session').notNull(),
      provider: pg.text('provider').notNull(),
      model: pg.text('model').notNull(),
      records: pg.bigint('records', { mode: 'number' }).notNull(),
      turns: pg.bigint('turns', { mode: 'number' }).notNull(),
      usageEvents: pg.bigint('usage_events', { mode: 'number' }).notNull(),
      input: pg.bigint('input_tokens', { mode: 'number' }).notNull(),
      output: pg.bigint('output_tokens', { mode: 'number' }).notNull(),
      total: pg.bigint('total_tokens', { mode: 'number' }).notNull(),
      cached: pg.bigint('cached_tokens', { mode: 'number' }).notNull(),
      reasoning: pg.bigint('reasoning_tokens', { mode: 'number' }).notNull(),
      issues: pg.bigint('issues', { mode: 'number' }).notNull(),
      firstAt: pg.bigint('first_at', { mode: 'number' }).notNull(),
      lastAt: pg.bigint('last_at', { mode: 'number' }).notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('usage_pk'), columns: [t.hour, t.session, t.provider, t.model] })],
  ),
  tools: table(
    'tool_tokens',
    {
      hour: pg.bigint('hour_start', { mode: 'number' }).notNull(),
      session: pg.text('session').notNull(),
      provider: pg.text('provider').notNull(),
      model: pg.text('model').notNull(),
      tool: pg.text('tool').notNull(),
      bucket: pg.bigint('bucket', { mode: 'number' }).notNull(),
      samples: pg.bigint('samples', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('tool_tokens_pk'),
        columns: [t.hour, t.session, t.provider, t.model, t.tool, t.bucket],
      }),
    ],
  ),
}));
