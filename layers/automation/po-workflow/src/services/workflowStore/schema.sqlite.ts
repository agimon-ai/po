import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as sq from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, uniqueIndex, constraintName }) => ({
  runs: table(
    'runs',
    {
      run_id: sq.text().primaryKey(),
      authority_id: sq.text().notNull(),
      workspace_id: sq.text().notNull(),
      run_key: sq.text().notNull(),
      lineage_id: sq.text().notNull(),
      generation: sq.integer().notNull(),
      owner_session_id: sq.text().notNull(),
      launcher_session_id: sq.text(),
      lifecycle: sq.text().notNull(),
      active: sq.integer().notNull(),
      revision: sq.integer().notNull(),
      configuration: sq.text().notNull(),
      context: sq.text().notNull(),
      state: sq.text().notNull(),
      created_at: sq.integer().notNull(),
      updated_at: sq.integer().notNull(),
      tombstoned_at: sq.integer(),
    },
    (t) => [
      index('runs_generation').on(t.authority_id, t.workspace_id, t.run_key, sql`${t.generation} DESC`),
      uniqueIndex('runs_lineage').on(t.lineage_id, t.generation),
      uniqueIndex('runs_active_key')
        .on(t.authority_id, t.workspace_id, t.run_key)
        .where(sql`active = 1`),
      index('runs_scope').on(t.authority_id, t.workspace_id, t.lifecycle),
      index('runs_owner').on(t.authority_id, t.owner_session_id),
      index('runs_launcher').on(t.authority_id, t.launcher_session_id),
    ],
  ),
  admissions: table(
    'admissions',
    {
      admission_id: sq.text().primaryKey(),
      authority_id: sq.text().notNull(),
      launcher_session_id: sq.text().notNull(),
      attempt_id: sq.text().notNull(),
      request_hash: sq.text().notNull(),
      run_id: sq.text(),
      rejection: sq.text(),
      intent: sq.text(),
      settlement: sq.text(),
      delivered_at: sq.integer(),
      created_at: sq.integer().notNull(),
    },
    (t) => [
      uniqueIndex('admissions_attempt').on(t.authority_id, t.launcher_session_id, t.attempt_id),
      index('admissions_run').on(t.run_id),
      index('admissions_undelivered')
        .on(t.authority_id)
        .where(sql`settlement IS NOT NULL AND delivered_at IS NULL`),
    ],
  ),
  owners: table(
    'owners',
    {
      authority_id: sq.text().notNull(),
      owner: sq.text().notNull(),
      token: sq.text().notNull(),
      fence: sq.integer().notNull(),
      activated_at: sq.integer().notNull(),
    },
    (t) => [sq.primaryKey({ name: constraintName('owners_pk'), columns: [t.authority_id, t.owner] })],
  ),
  claims: table(
    'claims',
    {
      authority_id: sq.text().notNull(),
      resource_key: sq.text().notNull(),
      purpose: sq.text().notNull(),
      acquisition_id: sq.text().notNull(),
      owner: sq.text().notNull(),
      fence: sq.integer().notNull(),
      state: sq.text().notNull(),
      expires_at: sq.integer().notNull(),
      run_id: sq.text(),
      expected_revision: sq.integer(),
      detail: sq.text(),
    },
    (t) => [sq.primaryKey({ name: constraintName('claims_pk'), columns: [t.authority_id, t.resource_key] })],
  ),
  attempts: table(
    'attempts',
    {
      attempt_id: sq.text().primaryKey(),
      identity_key: sq.text().notNull(),
      run_id: sq.text().notNull(),
      job: sq.text().notNull(),
      matrix_index: sq.integer(),
      step: sq.text().notNull(),
      retry: sq.integer().notNull(),
      child_invocation_id: sq.text(),
      state: sq.text().notNull(),
      session_id: sq.text(),
      outcome: sq.text(),
      allowed_restart_targets: sq.text().notNull(),
      execution_ref: sq.text(),
      wait: sq.text(),
      resume_epoch: sq.integer().notNull(),
      result: sq.text(),
      created_at: sq.integer().notNull(),
      updated_at: sq.integer().notNull(),
      nudges: sq.integer().notNull().default(0),
    },
    (t) => [
      uniqueIndex('attempts_identity').on(t.identity_key),
      index('attempts_run_state').on(t.run_id, t.state),
      index('attempts_session')
        .on(t.session_id)
        .where(sql`session_id IS NOT NULL`),
    ],
  ),
  events: table(
    'events',
    {
      run_id: sq.text().notNull(),
      sequence: sq.integer().notNull(),
      kind: sq.text().notNull(),
      payload: sq.text().notNull(),
      operation_key: sq.text(),
      actor: sq.text(),
      created_at: sq.integer().notNull(),
    },
    (t) => [
      sq.primaryKey({ name: constraintName('events_pk'), columns: [t.run_id, t.sequence] }),
      uniqueIndex('events_operation')
        .on(t.run_id, t.operation_key)
        .where(sql`operation_key IS NOT NULL`),
    ],
  ),
  leads: table(
    'leads',
    {
      lineage_id: sq.text().notNull(),
      lead_key: sq.text().notNull(),
      run_id: sq.text().notNull(),
      revision: sq.integer().notNull(),
      state: sq.text().notNull(),
      accepted_attempt_id: sq.text(),
      updated_at: sq.integer().notNull(),
    },
    (t) => [sq.primaryKey({ name: constraintName('leads_pk'), columns: [t.lineage_id, t.lead_key] })],
  ),
  invocations: table(
    'invocations',
    {
      invocation_id: sq.text().primaryKey(),
      lineage_id: sq.text().notNull(),
      lead_key: sq.text().notNull(),
      job: sq.text().notNull(),
      state: sq.text().notNull(),
      record: sq.text().notNull(),
      sequence: sq.integer().notNull(),
    },
    (t) => [index('invocations_lead').on(t.lineage_id, t.lead_key, t.sequence)],
  ),
  artifact_versions: table(
    'artifact_versions',
    {
      version_id: sq.text().primaryKey(),
      lineage_id: sq.text().notNull(),
      run_id: sq.text().notNull(),
      path: sq.text().notNull(),
      seq: sq.integer().notNull(),
      sha: sq.text().notNull(),
      size: sq.integer().notNull(),
      mtime_ms: sq.real(),
      object_key: sq.text(),
      writer: sq.text().notNull(),
      created_at: sq.integer().notNull(),
      swept_at: sq.integer(),
    },
    (t) => [
      uniqueIndex('artifact_versions_seq').on(t.lineage_id, t.path, t.seq),
      index('versions_object')
        .on(t.lineage_id, t.object_key)
        .where(sql`object_key IS NOT NULL`),
      index('versions_unswept')
        .on(t.lineage_id, t.path, t.seq)
        .where(sql`swept_at IS NULL AND object_key IS NOT NULL`),
    ],
  ),
  artifacts: table(
    'artifacts',
    {
      lineage_id: sq.text().notNull(),
      path: sq.text().notNull(),
      head_version_id: sq.text().notNull(),
      head_seq: sq.integer().notNull(),
      updated_at: sq.integer().notNull(),
    },
    (t) => [
      sq.primaryKey({ name: constraintName('artifacts_pk'), columns: [t.lineage_id, t.path] }),
      index('artifacts_head').on(t.head_version_id),
    ],
  ),
  artifact_refs: table(
    'artifact_refs',
    {
      version_id: sq.text().notNull(),
      kind: sq.text().notNull(),
      owner: sq.text().notNull(),
      created_at: sq.integer().notNull(),
    },
    (t) => [sq.primaryKey({ name: constraintName('artifact_refs_pk'), columns: [t.version_id, t.kind, t.owner] })],
  ),
  assignments: table(
    'assignments',
    {
      lineage_id: sq.text().notNull(),
      assignment_id: sq.text().notNull(),
      invocation_id: sq.text().notNull(),
      job: sq.text().notNull(),
      descriptor: sq.text().notNull(),
      descriptor_hash: sq.text().notNull(),
      created_at: sq.integer().notNull(),
    },
    (t) => [sq.primaryKey({ name: constraintName('assignments_pk'), columns: [t.lineage_id, t.assignment_id] })],
  ),
  dynamic_runs: table(
    'dynamic_runs',
    {
      record_id: sq.text().primaryKey(),
      authority_id: sq.text().notNull(),
      owner_session_id: sq.text().notNull(),
      source: sq.text().notNull(),
      source_hash: sq.text().notNull(),
      status: sq.text().notNull(),
      state: sq.text().notNull(),
      revision: sq.integer().notNull(),
      created_at: sq.integer().notNull(),
      updated_at: sq.integer().notNull(),
    },
    (t) => [
      index('dynamic_created').on(t.authority_id, t.created_at, t.record_id),
      index('dynamic_owner_created').on(t.authority_id, t.owner_session_id, t.created_at, t.record_id),
      index('dynamic_runs_owner').on(t.authority_id, t.owner_session_id, t.status),
    ],
  ),
  dynamic_steps: table(
    'dynamic_steps',
    {
      record_id: sq.text().notNull(),
      ordinal: sq.integer().notNull(),
      path: sq.text().notNull(),
      call_kind: sq.text().notNull(),
      call_index: sq.integer().notNull(),
      prompt_hash: sq.text(),
      result: sq.text(),
      state: sq.text().notNull(),
      created_at: sq.integer().notNull(),
      updated_at: sq.integer().notNull(),
    },
    (t) => [
      sq.primaryKey({
        name: constraintName('dynamic_steps_pk'),
        columns: [t.record_id, t.ordinal, t.path, t.call_kind, t.call_index],
      }),
    ],
  ),
}));
