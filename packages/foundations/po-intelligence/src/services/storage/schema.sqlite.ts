import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, constraintName, uniqueIndex }) => {
  const objectives = table(
    'objectives',
    {
      owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: lite.text().notNull(),
      objective_id: lite.text().notNull(),
      revision: lite.integer().notNull(),
      retired_at: lite.integer(),
      created_at: lite.integer().notNull(),
      updated_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(constraintName('objectives_check_0'), sql`owner_type IN ('organization', 'workspace', 'position')`),
      lite.primaryKey({ name: constraintName('objectives_pk'), columns: [t.owner_type, t.owner_id, t.objective_id] }),
    ],
  );
  const revisions = table(
    'revisions',
    {
      owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: lite.text().notNull(),
      objective_id: lite.text().notNull(),
      revision: lite.integer().notNull(),
      measure: lite.text().notNull(),
      unit: lite.text().notNull(),
      kind: lite.text().$type<'count' | 'level'>().notNull(),
      start_value: lite.real().notNull(),
      target: lite.real().notNull(),
      done_condition: lite.text().notNull(),
      required_evidence: lite.text().notNull(),
      period: lite.text().$type<'daily' | 'weekly' | 'monthly'>(),
      time_zone: lite.text(),
      deadline: lite.text(),
      number_source: lite.text().$type<'own' | 'children'>().notNull(),
      parent_owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>(),
      parent_owner_id: lite.text(),
      parent_objective_id: lite.text(),
      reason: lite.text().notNull(),
      approved_by: lite.text().notNull(),
      decision_id: lite.text(),
      created_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(constraintName('revisions_check_0'), sql`kind IN ('count', 'level')`),
      lite.check(constraintName('revisions_check_1'), sql`period IN ('daily', 'weekly', 'monthly')`),
      lite.check(constraintName('revisions_check_2'), sql`number_source IN ('own', 'children')`),
      lite.primaryKey({
        name: constraintName('revisions_pk'),
        columns: [t.owner_type, t.owner_id, t.objective_id, t.revision],
      }),
      lite.foreignKey({
        name: constraintName('revisions_fk_4'),
        columns: [t.owner_type, t.owner_id, t.objective_id],
        foreignColumns: [objectives.owner_type, objectives.owner_id, objectives.objective_id],
      }),
      lite.foreignKey({
        name: constraintName('revisions_fk_5'),
        columns: [t.parent_owner_type, t.parent_owner_id, t.parent_objective_id],
        foreignColumns: [objectives.owner_type, objectives.owner_id, objectives.objective_id],
      }),
      lite.check(constraintName('revisions_check_6'), sql`target > start_value`),
      lite.check(constraintName('revisions_check_7'), sql`(period IS NULL) <> (deadline IS NULL)`),
      lite.check(constraintName('revisions_check_8'), sql`(period IS NULL) = (time_zone IS NULL)`),
      lite.check(constraintName('revisions_check_9'), sql`(parent_owner_type IS NULL) = (parent_owner_id IS NULL)`),
      lite.check(
        constraintName('revisions_check_10'),
        sql`(parent_owner_type IS NULL) = (parent_objective_id IS NULL)`,
      ),
      index('children').on(t.parent_owner_type, t.parent_owner_id, t.parent_objective_id),
    ],
  );
  const readings = table(
    'readings',
    {
      reading_id: lite.text().primaryKey(),
      owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: lite.text().notNull(),
      objective_id: lite.text().notNull(),
      revision: lite.integer().notNull(),
      period_start: lite.integer().notNull(),
      period_end: lite.integer().notNull(),
      amount: lite.real().notNull(),
      proof: lite.text().$type<'claimed' | 'entered' | 'measured' | 'checked' | 'confirmed'>().notNull(),
      proof_by: lite.text(),
      proof_at: lite.integer(),
      evidence_key: lite.text().notNull(),
      source_id: lite.text().notNull(),
      position_id: lite.text(),
      tenure: lite.integer(),
      session_id: lite.text(),
      import_receipt_id: lite.text(),
      replaced_by: lite.text(),
      recorded_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(
        constraintName('readings_check_0'),
        sql`proof IN ('claimed', 'entered', 'measured', 'checked', 'confirmed')`,
      ),
      lite.foreignKey({
        name: constraintName('readings_fk_1'),
        columns: [t.replaced_by],
        foreignColumns: [t.reading_id],
      }),
      lite.foreignKey({
        name: constraintName('readings_fk_2'),
        columns: [t.owner_type, t.owner_id, t.objective_id, t.revision],
        foreignColumns: [revisions.owner_type, revisions.owner_id, revisions.objective_id, revisions.revision],
      }),
      lite.check(constraintName('readings_check_3'), sql`period_end > period_start`),
      lite.check(constraintName('readings_check_4'), sql`(position_id IS NULL) = (tenure IS NULL)`),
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
      decision_id: lite.text().primaryKey(),
      item_revision: lite.integer().notNull(),
      kind: lite.text().$type<'create' | 'change' | 'retire' | 'confirm'>().notNull(),
      owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      owner_id: lite.text().notNull(),
      objective_id: lite.text().notNull(),
      change_json: lite.text().notNull(),
      basis_json: lite.text().notNull(),
      digest: lite.text().notNull(),
      reason: lite.text().notNull(),
      evidence_json: lite.text().notNull(),
      author_position_id: lite.text().notNull(),
      author_tenure: lite.integer().notNull(),
      asked_position_id: lite.text(),
      asked_tenure: lite.integer(),
      asked_at: lite.integer().notNull(),
      moves_up_at: lite.integer(),
      state: lite.text().$type<'waiting' | 'applied' | 'declined' | 'cancelled'>().notNull(),
      decided_by: lite.text(),
      decided_at: lite.integer(),
      outcome_reason: lite.text(),
      replaced_by: lite.text(),
      created_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(constraintName('decisions_check_0'), sql`kind IN ('create', 'change', 'retire', 'confirm')`),
      lite.check(constraintName('decisions_check_1'), sql`state IN ('waiting', 'applied', 'declined', 'cancelled')`),
      lite.foreignKey({
        name: constraintName('decisions_fk_2'),
        columns: [t.replaced_by],
        foreignColumns: [t.decision_id],
      }),
      lite.check(constraintName('decisions_check_3'), sql`(asked_position_id IS NULL) = (asked_tenure IS NULL)`),
      lite.check(
        constraintName('decisions_check_4'),
        sql`asked_position_id IS NULL OR asked_position_id <> author_position_id`,
      ),
      lite.check(constraintName('decisions_check_5'), sql`(state = 'waiting') = (decided_at IS NULL)`),
      index('waiting')
        .on(t.asked_position_id, t.moves_up_at)
        .where(sql`state = 'waiting'`),
    ],
  );
  const rules = table(
    'rules',
    {
      scope_type: lite.text().$type<'organization' | 'workspace' | 'position'>().notNull(),
      scope_id: lite.text().notNull(),
      revision: lite.integer().notNull(),
      rules_json: lite.text().notNull(),
      approved_by: lite.text().notNull(),
      created_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(constraintName('rules_check_0'), sql`scope_type IN ('organization', 'workspace', 'position')`),
      lite.primaryKey({ name: constraintName('rules_pk'), columns: [t.scope_type, t.scope_id, t.revision] }),
    ],
  );
  const reports = table(
    'reports',
    {
      position_id: lite.text().notNull(),
      period_start: lite.integer().notNull(),
      period_end: lite.integer().notNull(),
      version: lite.integer().notNull(),
      body_json: lite.text().notNull(),
      created_at: lite.integer().notNull(),
    },
    (t) => [
      lite.primaryKey({ name: constraintName('reports_pk'), columns: [t.position_id, t.period_start, t.version] }),
    ],
  );
  const lessons = table(
    'lessons',
    {
      lesson_id: lite.text().primaryKey(),
      position_id: lite.text().notNull(),
      tenure: lite.integer().notNull(),
      owner_type: lite.text().$type<'organization' | 'workspace' | 'position'>(),
      owner_id: lite.text(),
      objective_id: lite.text(),
      lesson: lite.text().notNull(),
      evidence_json: lite.text().notNull(),
      retired_at: lite.integer(),
      created_at: lite.integer().notNull(),
    },
    (t) => [index('position_lessons').on(t.position_id, t.created_at)],
  );
  const daily_reviews = table(
    'daily_reviews',
    {
      position_id: lite.text().notNull(),
      review_day: lite.text().notNull(),
      outcome: lite.text().$type<'reviewed' | 'missed'>().notNull(),
      tenure: lite.integer(),
      detail_json: lite.text().notNull(),
      recorded_at: lite.integer().notNull(),
      measurement_disposition: lite
        .text()
        .$type<'unknown' | 'measured' | 'measurement_unavailable' | 'blocked' | 'missed' | 'not_applicable'>()
        .notNull()
        .default('unknown'),
    },
    (t) => [
      lite.check(constraintName('daily_reviews_check_0'), sql`outcome IN ('reviewed', 'missed')`),
      lite.check(
        constraintName('daily_reviews_check_1'),
        sql`measurement_disposition IN ('unknown','measured','measurement_unavailable','blocked','missed','not_applicable')`,
      ),
      lite.primaryKey({ name: constraintName('daily_reviews_pk'), columns: [t.position_id, t.review_day] }),
    ],
  );
  const views = table(
    'views',
    {
      position_id: lite.text().notNull(),
      view_id: lite.text().notNull(),
      version: lite.integer().notNull(),
      tenure: lite.integer().notNull(),
      title: lite.text().notNull(),
      html: lite.text().notNull(),
      objectives_json: lite.text().notNull(),
      removed: lite.integer().notNull(),
      created_at: lite.integer().notNull(),
    },
    (t) => [
      lite.check(constraintName('views_check_0'), sql`removed IN (0, 1)`),
      lite.primaryKey({ name: constraintName('views_pk'), columns: [t.position_id, t.view_id, t.version] }),
    ],
  );
  const corrections = table(
    'corrections',
    {
      correction_id: lite.text().primaryKey(),
      position_id: lite.text().notNull(),
      view_id: lite.text().notNull(),
      view_version: lite.integer().notNull(),
      view_title: lite.text().notNull(),
      text: lite.text().notNull(),
      written_at: lite.integer().notNull(),
      answer: lite.text(),
      answered_at: lite.integer(),
      answered_tenure: lite.integer(),
    },
    () => [
      lite.check(
        constraintName('corrections_check_0'),
        sql`(answer IS NULL) = (answered_at IS NULL) AND (answer IS NULL) = (answered_tenure IS NULL)`,
      ),
    ],
  );
  const graph_generations = table('graph_generations', {
    partition_id: lite.text().primaryKey(),
    generation: lite.integer().notNull(),
  });
  const graph_sources = table(
    'graph_sources',
    {
      partition_id: lite.text().notNull(),
      source_id: lite.text().notNull(),
      generation: lite.integer().notNull(),
      coverage: lite.text().notNull(),
    },
    (t) => [lite.primaryKey({ name: constraintName('graph_sources_pk'), columns: [t.partition_id, t.source_id] })],
  );
  const graph_nodes = table(
    'graph_nodes',
    {
      partition_id: lite.text().notNull(),
      generation: lite.integer().notNull(),
      source_id: lite.text().notNull(),
      ordinal: lite.integer().notNull(),
      payload: lite.text().notNull(),
    },
    (t) => [
      lite.primaryKey({
        name: constraintName('graph_nodes_pk'),
        columns: [t.partition_id, t.generation, t.source_id, t.ordinal],
      }),
    ],
  );
  const graph_edges = table(
    'graph_edges',
    {
      partition_id: lite.text().notNull(),
      generation: lite.integer().notNull(),
      source_id: lite.text().notNull(),
      ordinal: lite.integer().notNull(),
      payload: lite.text().notNull(),
    },
    (t) => [
      lite.primaryKey({
        name: constraintName('graph_edges_pk'),
        columns: [t.partition_id, t.generation, t.source_id, t.ordinal],
      }),
    ],
  );
  const graph_findings = table(
    'graph_findings',
    {
      partition_id: lite.text().notNull(),
      generation: lite.integer().notNull(),
      source_id: lite.text().notNull(),
      ordinal: lite.integer().notNull(),
      payload: lite.text().notNull(),
    },
    (t) => [
      lite.primaryKey({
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
