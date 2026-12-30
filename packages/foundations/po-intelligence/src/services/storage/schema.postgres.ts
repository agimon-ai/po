import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, index, constraintName, uniqueIndex }) => {
  const objectives = table(
    'objectives',
    {
      owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: pg.text().notNull(),
      objective_id: pg.text().notNull(),
      revision: pg.integer().notNull(),
      retired_at: pg.bigint({ mode: 'number' }),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
      updated_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('objectives_check_0'), sql`owner_type IN ('organization', 'workspace', 'position')`),
      pg.primaryKey({ name: constraintName('objectives_pk'), columns: [t.owner_type, t.owner_id, t.objective_id] }),
    ],
  );
  const revisions = table(
    'revisions',
    {
      owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: pg.text().notNull(),
      objective_id: pg.text().notNull(),
      revision: pg.integer().notNull(),
      measure: pg.text().notNull(),
      unit: pg.text().notNull(),
      kind: pg.text().$type<'count' | 'level'>().notNull(),
      start_value: pg.doublePrecision().notNull(),
      target: pg.doublePrecision().notNull(),
      done_condition: pg.text().notNull(),
      required_evidence: pg.text().notNull(),
      period: pg.text().$type<'daily' | 'weekly' | 'monthly'>(),
      time_zone: pg.text(),
      deadline: pg.text(),
      number_source: pg.text().$type<'own' | 'children'>().notNull(),
      parent_owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>(),
      parent_owner_id: pg.text(),
      parent_objective_id: pg.text(),
      reason: pg.text().notNull(),
      approved_by: pg.text().notNull(),
      decision_id: pg.text(),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('revisions_check_0'), sql`kind IN ('count', 'level')`),
      pg.check(constraintName('revisions_check_1'), sql`period IN ('daily', 'weekly', 'monthly')`),
      pg.check(constraintName('revisions_check_2'), sql`number_source IN ('own', 'children')`),
      pg.primaryKey({
        name: constraintName('revisions_pk'),
        columns: [t.owner_type, t.owner_id, t.objective_id, t.revision],
      }),
      pg.foreignKey({
        name: constraintName('revisions_fk_4'),
        columns: [t.owner_type, t.owner_id, t.objective_id],
        foreignColumns: [objectives.owner_type, objectives.owner_id, objectives.objective_id],
      }),
      pg.foreignKey({
        name: constraintName('revisions_fk_5'),
        columns: [t.parent_owner_type, t.parent_owner_id, t.parent_objective_id],
        foreignColumns: [objectives.owner_type, objectives.owner_id, objectives.objective_id],
      }),
      pg.check(constraintName('revisions_check_6'), sql`target > start_value`),
      pg.check(constraintName('revisions_check_7'), sql`(period IS NULL) <> (deadline IS NULL)`),
      pg.check(constraintName('revisions_check_8'), sql`(period IS NULL) = (time_zone IS NULL)`),
      pg.check(constraintName('revisions_check_9'), sql`(parent_owner_type IS NULL) = (parent_owner_id IS NULL)`),
      pg.check(constraintName('revisions_check_10'), sql`(parent_owner_type IS NULL) = (parent_objective_id IS NULL)`),
      index('children').on(t.parent_owner_type, t.parent_owner_id, t.parent_objective_id),
    ],
  );
  const readings = table(
    'readings',
    {
      reading_id: pg.text().primaryKey(),
      owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: pg.text().notNull(),
      objective_id: pg.text().notNull(),
      revision: pg.integer().notNull(),
      period_start: pg.bigint({ mode: 'number' }).notNull(),
      period_end: pg.bigint({ mode: 'number' }).notNull(),
      amount: pg.doublePrecision().notNull(),
      proof: pg.text().$type<'claimed' | 'entered' | 'measured' | 'checked' | 'confirmed'>().notNull(),
      proof_by: pg.text(),
      proof_at: pg.bigint({ mode: 'number' }),
      evidence_key: pg.text().notNull(),
      source_id: pg.text().notNull(),
      position_id: pg.text(),
      tenure: pg.integer(),
      session_id: pg.text(),
      import_receipt_id: pg.text(),
      replaced_by: pg.text(),
      recorded_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(
        constraintName('readings_check_0'),
        sql`proof IN ('claimed', 'entered', 'measured', 'checked', 'confirmed')`,
      ),
      pg.foreignKey({
        name: constraintName('readings_fk_1'),
        columns: [t.replaced_by],
        foreignColumns: [t.reading_id],
      }),
      pg.foreignKey({
        name: constraintName('readings_fk_2'),
        columns: [t.owner_type, t.owner_id, t.objective_id, t.revision],
        foreignColumns: [revisions.owner_type, revisions.owner_id, revisions.objective_id, revisions.revision],
      }),
      pg.check(constraintName('readings_check_3'), sql`period_end > period_start`),
      pg.check(constraintName('readings_check_4'), sql`(position_id IS NULL) = (tenure IS NULL)`),
      uniqueIndex('import_once')
        .on(t.import_receipt_id)
        .where(sql`import_receipt_id IS NOT NULL`),
      index('period').on(t.owner_type, t.owner_id, t.objective_id, t.period_start),
      index('evidence').on(t.evidence_key),
    ],
  );
  const decisions = table(
    'decisions',
    {
      decision_id: pg.text().primaryKey(),
      item_revision: pg.integer().notNull(),
      kind: pg.text().$type<'create' | 'change' | 'retire' | 'confirm'>().notNull(),
      owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: pg.text().notNull(),
      objective_id: pg.text().notNull(),
      change_json: pg.text().notNull(),
      basis_json: pg.text().notNull(),
      digest: pg.text().notNull(),
      reason: pg.text().notNull(),
      evidence_json: pg.text().notNull(),
      author_position_id: pg.text().notNull(),
      author_tenure: pg.integer().notNull(),
      asked_position_id: pg.text(),
      asked_tenure: pg.integer(),
      asked_at: pg.bigint({ mode: 'number' }).notNull(),
      moves_up_at: pg.bigint({ mode: 'number' }),
      state: pg.text().$type<'waiting' | 'applied' | 'declined' | 'cancelled'>().notNull(),
      decided_by: pg.text(),
      decided_at: pg.bigint({ mode: 'number' }),
      outcome_reason: pg.text(),
      replaced_by: pg.text(),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('decisions_check_0'), sql`kind IN ('create', 'change', 'retire', 'confirm')`),
      pg.check(constraintName('decisions_check_1'), sql`state IN ('waiting', 'applied', 'declined', 'cancelled')`),
      pg.foreignKey({
        name: constraintName('decisions_fk_2'),
        columns: [t.replaced_by],
        foreignColumns: [t.decision_id],
      }),
      pg.check(constraintName('decisions_check_3'), sql`(asked_position_id IS NULL) = (asked_tenure IS NULL)`),
      pg.check(
        constraintName('decisions_check_4'),
        sql`asked_position_id IS NULL OR asked_position_id <> author_position_id`,
      ),
      pg.check(constraintName('decisions_check_5'), sql`(state = 'waiting') = (decided_at IS NULL)`),
      index('waiting')
        .on(t.asked_position_id, t.moves_up_at)
        .where(sql`state = 'waiting'`),
    ],
  );
  const rules = table(
    'rules',
    {
      scope_type: pg.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      scope_id: pg.text().notNull(),
      revision: pg.integer().notNull(),
      rules_json: pg.text().notNull(),
      approved_by: pg.text().notNull(),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('rules_check_0'), sql`scope_type IN ('organization', 'workspace', 'position')`),
      pg.primaryKey({ name: constraintName('rules_pk'), columns: [t.scope_type, t.scope_id, t.revision] }),
    ],
  );
  const reports = table(
    'reports',
    {
      position_id: pg.text().notNull(),
      period_start: pg.bigint({ mode: 'number' }).notNull(),
      period_end: pg.bigint({ mode: 'number' }).notNull(),
      version: pg.integer().notNull(),
      body_json: pg.text().notNull(),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('reports_pk'), columns: [t.position_id, t.period_start, t.version] })],
  );
  const lessons = table(
    'lessons',
    {
      lesson_id: pg.text().primaryKey(),
      position_id: pg.text().notNull(),
      tenure: pg.integer().notNull(),
      owner_type: pg.text().$type<'organization' | 'workspace' | 'position'>(),
      owner_id: pg.text(),
      objective_id: pg.text(),
      lesson: pg.text().notNull(),
      evidence_json: pg.text().notNull(),
      retired_at: pg.bigint({ mode: 'number' }),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [index('position_lessons').on(t.position_id, t.created_at)],
  );
  const daily_reviews = table(
    'daily_reviews',
    {
      position_id: pg.text().notNull(),
      review_day: pg.text().notNull(),
      outcome: pg.text().$type<'reviewed' | 'missed'>().notNull(),
      tenure: pg.integer(),
      detail_json: pg.text().notNull(),
      recorded_at: pg.bigint({ mode: 'number' }).notNull(),
      measurement_disposition: pg
        .text()
        .$type<'unknown' | 'measured' | 'measurement_unavailable' | 'blocked' | 'missed' | 'not_applicable'>()
        .notNull()
        .default('unknown'),
    },
    (t) => [
      pg.check(constraintName('daily_reviews_check_0'), sql`outcome IN ('reviewed', 'missed')`),
      pg.check(
        constraintName('daily_reviews_check_1'),
        sql`measurement_disposition IN ('unknown','measured','measurement_unavailable','blocked','missed','not_applicable')`,
      ),
      pg.primaryKey({ name: constraintName('daily_reviews_pk'), columns: [t.position_id, t.review_day] }),
    ],
  );
  const views = table(
    'views',
    {
      position_id: pg.text().notNull(),
      view_id: pg.text().notNull(),
      version: pg.integer().notNull(),
      tenure: pg.integer().notNull(),
      title: pg.text().notNull(),
      html: pg.text().notNull(),
      objectives_json: pg.text().notNull(),
      removed: pg.integer().notNull(),
      created_at: pg.bigint({ mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('views_check_0'), sql`removed IN (0, 1)`),
      pg.primaryKey({ name: constraintName('views_pk'), columns: [t.position_id, t.view_id, t.version] }),
    ],
  );
  const corrections = table(
    'corrections',
    {
      correction_id: pg.text().primaryKey(),
      position_id: pg.text().notNull(),
      view_id: pg.text().notNull(),
      view_version: pg.integer().notNull(),
      view_title: pg.text().notNull(),
      text: pg.text().notNull(),
      written_at: pg.bigint({ mode: 'number' }).notNull(),
      answer: pg.text(),
      answered_at: pg.bigint({ mode: 'number' }),
      answered_tenure: pg.integer(),
    },
    () => [
      pg.check(
        constraintName('corrections_check_0'),
        sql`(answer IS NULL) = (answered_at IS NULL) AND (answer IS NULL) = (answered_tenure IS NULL)`,
      ),
    ],
  );
  const graph_generations = table('graph_generations', {
    partition_id: pg.text().primaryKey(),
    generation: pg.bigint({ mode: 'number' }).notNull(),
  });
  const graph_sources = table(
    'graph_sources',
    {
      partition_id: pg.text().notNull(),
      source_id: pg.text().notNull(),
      generation: pg.bigint({ mode: 'number' }).notNull(),
      coverage: pg.text().notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('graph_sources_pk'), columns: [t.partition_id, t.source_id] })],
  );
  const graph_nodes = table(
    'graph_nodes',
    {
      partition_id: pg.text().notNull(),
      generation: pg.bigint({ mode: 'number' }).notNull(),
      source_id: pg.text().notNull(),
      ordinal: pg.integer().notNull(),
      payload: pg.text().notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('graph_nodes_pk'),
        columns: [t.partition_id, t.generation, t.source_id, t.ordinal],
      }),
    ],
  );
  const graph_edges = table(
    'graph_edges',
    {
      partition_id: pg.text().notNull(),
      generation: pg.bigint({ mode: 'number' }).notNull(),
      source_id: pg.text().notNull(),
      ordinal: pg.integer().notNull(),
      payload: pg.text().notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('graph_edges_pk'),
        columns: [t.partition_id, t.generation, t.source_id, t.ordinal],
      }),
    ],
  );
  const graph_findings = table(
    'graph_findings',
    {
      partition_id: pg.text().notNull(),
      generation: pg.bigint({ mode: 'number' }).notNull(),
      source_id: pg.text().notNull(),
      ordinal: pg.integer().notNull(),
      payload: pg.text().notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('graph_findings_pk'),
        columns: [t.partition_id, t.generation, t.source_id, t.ordinal],
      }),
    ],
  );
  return {
    objectives,
    revisions,
    readings,
    decisions,
    rules,
    reports,
    lessons,
    daily_reviews,
    views,
    corrections,
    graph_generations,
    graph_sources,
    graph_nodes,
    graph_edges,
    graph_findings,
  };
});
