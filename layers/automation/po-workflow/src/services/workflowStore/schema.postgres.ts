import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(
  ({ table, index, uniqueIndex, constraintName }) => ({
    runs: table(
      'runs',
      {
        run_id: pg.text().primaryKey(),
        authority_id: pg.text().notNull(),
        workspace_id: pg.text().notNull(),
        run_key: pg.text().notNull(),
        lineage_id: pg.text().notNull(),
        generation: pg.bigint({ mode: 'number' }).notNull(),
        owner_session_id: pg.text().notNull(),
        launcher_session_id: pg.text(),
        lifecycle: pg.text().notNull(),
        active: pg.bigint({ mode: 'number' }).notNull(),
        revision: pg.bigint({ mode: 'number' }).notNull(),
        configuration: pg.text().notNull(),
        context: pg.text().notNull(),
        state: pg.text().notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
        tombstoned_at: pg.bigint({ mode: 'number' }),
      },
      (t) => [
        index('runs_generation').on(t.authority_id, t.workspace_id, t.run_key, t.generation.desc()),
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
        admission_id: pg.text().primaryKey(),
        authority_id: pg.text().notNull(),
        launcher_session_id: pg.text().notNull(),
        attempt_id: pg.text().notNull(),
        request_hash: pg.text().notNull(),
        run_id: pg.text(),
        rejection: pg.text(),
        intent: pg.text(),
        settlement: pg.text(),
        delivered_at: pg.bigint({ mode: 'number' }),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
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
        authority_id: pg.text().notNull(),
        owner: pg.text().notNull(),
        token: pg.text().notNull(),
        fence: pg.bigint({ mode: 'number' }).notNull(),
        activated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('owners_pk'), columns: [t.authority_id, t.owner] })],
    ),
    claims: table(
      'claims',
      {
        authority_id: pg.text().notNull(),
        resource_key: pg.text().notNull(),
        purpose: pg.text().notNull(),
        acquisition_id: pg.text().notNull(),
        owner: pg.text().notNull(),
        fence: pg.bigint({ mode: 'number' }).notNull(),
        state: pg.text().notNull(),
        expires_at: pg.bigint({ mode: 'number' }).notNull(),
        run_id: pg.text(),
        expected_revision: pg.bigint({ mode: 'number' }),
        detail: pg.text(),
      },
      (t) => [pg.primaryKey({ name: constraintName('claims_pk'), columns: [t.authority_id, t.resource_key] })],
    ),
    attempts: table(
      'attempts',
      {
        attempt_id: pg.text().primaryKey(),
        identity_key: pg.text().notNull(),
        run_id: pg.text().notNull(),
        job: pg.text().notNull(),
        matrix_index: pg.bigint({ mode: 'number' }),
        step: pg.text().notNull(),
        retry: pg.bigint({ mode: 'number' }).notNull(),
        child_invocation_id: pg.text(),
        state: pg.text().notNull(),
        session_id: pg.text(),
        outcome: pg.text(),
        allowed_restart_targets: pg.text().notNull(),
        execution_ref: pg.text(),
        wait: pg.text(),
        resume_epoch: pg.bigint({ mode: 'number' }).notNull(),
        result: pg.text(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
        nudges: pg.bigint({ mode: 'number' }).notNull().default(0),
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
        run_id: pg.text().notNull(),
        sequence: pg.bigint({ mode: 'number' }).notNull(),
        kind: pg.text().notNull(),
        payload: pg.text().notNull(),
        operation_key: pg.text(),
        actor: pg.text(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        pg.primaryKey({ name: constraintName('events_pk'), columns: [t.run_id, t.sequence] }),
        uniqueIndex('events_operation')
          .on(t.run_id, t.operation_key)
          .where(sql`operation_key IS NOT NULL`),
      ],
    ),
    leads: table(
      'leads',
      {
        lineage_id: pg.text().notNull(),
        lead_key: pg.text().notNull(),
        run_id: pg.text().notNull(),
        revision: pg.bigint({ mode: 'number' }).notNull(),
        state: pg.text().notNull(),
        accepted_attempt_id: pg.text(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('leads_pk'), columns: [t.lineage_id, t.lead_key] })],
    ),
    invocations: table(
      'invocations',
      {
        invocation_id: pg.text().primaryKey(),
        lineage_id: pg.text().notNull(),
        lead_key: pg.text().notNull(),
        job: pg.text().notNull(),
        state: pg.text().notNull(),
        record: pg.text().notNull(),
        sequence: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [index('invocations_lead').on(t.lineage_id, t.lead_key, t.sequence)],
    ),
    artifact_versions: table(
      'artifact_versions',
      {
        rowid: pg.bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
        version_id: pg.text().primaryKey(),
        lineage_id: pg.text().notNull(),
        run_id: pg.text().notNull(),
        path: pg.text().notNull(),
        seq: pg.bigint({ mode: 'number' }).notNull(),
        sha: pg.text().notNull(),
        size: pg.bigint({ mode: 'number' }).notNull(),
        mtime_ms: pg.doublePrecision(),
        object_key: pg.text(),
        writer: pg.text().notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        swept_at: pg.bigint({ mode: 'number' }),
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
        lineage_id: pg.text().notNull(),
        path: pg.text().notNull(),
        head_version_id: pg.text().notNull(),
        head_seq: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        pg.primaryKey({ name: constraintName('artifacts_pk'), columns: [t.lineage_id, t.path] }),
        index('artifacts_head').on(t.head_version_id),
      ],
    ),
    artifact_refs: table(
      'artifact_refs',
      {
        version_id: pg.text().notNull(),
        kind: pg.text().notNull(),
        owner: pg.text().notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('artifact_refs_pk'), columns: [t.version_id, t.kind, t.owner] })],
    ),
    assignments: table(
      'assignments',
      {
        lineage_id: pg.text().notNull(),
        assignment_id: pg.text().notNull(),
        invocation_id: pg.text().notNull(),
        job: pg.text().notNull(),
        descriptor: pg.text().notNull(),
        descriptor_hash: pg.text().notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('assignments_pk'), columns: [t.lineage_id, t.assignment_id] })],
    ),
    dynamic_runs: table(
      'dynamic_runs',
      {
        record_id: pg.text().primaryKey(),
        authority_id: pg.text().notNull(),
        owner_session_id: pg.text().notNull(),
        source: pg.text().notNull(),
        source_hash: pg.text().notNull(),
        status: pg.text().notNull(),
        state: pg.text().notNull(),
        revision: pg.bigint({ mode: 'number' }).notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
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
        record_id: pg.text().notNull(),
        ordinal: pg.bigint({ mode: 'number' }).notNull(),
        path: pg.text().notNull(),
        call_kind: pg.text().notNull(),
        call_index: pg.bigint({ mode: 'number' }).notNull(),
        prompt_hash: pg.text(),
        result: pg.text(),
        state: pg.text().notNull(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        pg.primaryKey({
          name: constraintName('dynamic_steps_pk'),
          columns: [t.record_id, t.ordinal, t.path, t.call_kind, t.call_index],
        }),
      ],
    ),
  }),
  { postgresOnlyColumns: ['artifact_versions.rowid'] },
);
