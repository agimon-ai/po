import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as sqlite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, constraintName }) => ({
  usage: table(
    'usage',
    {
      hour: sqlite.integer('hour_start').notNull(),
      session: sqlite.text('session').notNull(),
      provider: sqlite.text('provider').notNull(),
      model: sqlite.text('model').notNull(),
      records: sqlite.integer('records').notNull(),
      turns: sqlite.integer('turns').notNull(),
      usageEvents: sqlite.integer('usage_events').notNull(),
      input: sqlite.integer('input_tokens').notNull(),
      output: sqlite.integer('output_tokens').notNull(),
      total: sqlite.integer('total_tokens').notNull(),
      cached: sqlite.integer('cached_tokens').notNull(),
      reasoning: sqlite.integer('reasoning_tokens').notNull(),
      issues: sqlite.integer('issues').notNull(),
      firstAt: sqlite.integer('first_at').notNull(),
      lastAt: sqlite.integer('last_at').notNull(),
    },
    (t) => [sqlite.primaryKey({ name: constraintName('usage_pk'), columns: [t.hour, t.session, t.provider, t.model] })],
  ),
  tools: table(
    'tool_tokens',
    {
      hour: sqlite.integer('hour_start').notNull(),
      session: sqlite.text('session').notNull(),
      provider: sqlite.text('provider').notNull(),
      model: sqlite.text('model').notNull(),
      tool: sqlite.text('tool').notNull(),
      bucket: sqlite.integer('bucket').notNull(),
      samples: sqlite.integer('samples').notNull(),
    },
    (t) => [
      sqlite.primaryKey({
        name: constraintName('tool_tokens_pk'),
        columns: [t.hour, t.session, t.provider, t.model, t.tool, t.bucket],
      }),
    ],
  ),
}));
